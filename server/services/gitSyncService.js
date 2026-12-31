import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { createTwoFilesPatch } from 'diff';
import { ensureHistoryInitialized, recordSnapshot } from './historyService.js';

const execFileAsync = promisify(execFile);

function getTexflowDir(projectDir) {
  const dir = path.join(projectDir, '.texflow');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function getSyncConfigPath(projectDir) {
  return path.join(getTexflowDir(projectDir), 'git-sync.json');
}

function getLocalPrsPath(projectDir) {
  return path.join(getTexflowDir(projectDir), 'prs.json');
}

function ensureGitignoreProtectsSecrets(projectDir) {
  const gitignorePath = path.join(projectDir, '.gitignore');
  const required = [
    '.texflow/tmp/',
    '.texflow/git-sync.json',
    '.texflow/history-meta.json',
    '.texflow/prs.json',
    '.texflow/outline-snapshots/',
    'main.pdf',
  ];
  let content = fs.existsSync(gitignorePath) ? fs.readFileSync(gitignorePath, 'utf8') : '';
  let changed = false;
  for (const line of required) {
    if (!content.split(/\r?\n/).some((l) => l.trim() === line)) {
      content = `${content.trimEnd()}\n${line}\n`;
      changed = true;
    }
  }
  if (changed) {
    fs.writeFileSync(gitignorePath, content.replace(/^\n+/, ''), 'utf8');
  }
}

async function ensureInternalMetaUntracked(projectDir, author = 'TexFlow Author') {
  try {
    const { stdout } = await runGit(projectDir, [
      'ls-files',
      '.texflow/history-meta.json',
      '.texflow/prs.json',
      '.texflow/git-sync.json',
    ]);
    if (stdout.trim()) {
      await runGit(projectDir, [
        'rm',
        '--cached',
        '--ignore-unmatch',
        '.texflow/history-meta.json',
        '.texflow/prs.json',
        '.texflow/git-sync.json',
      ]);
      await runGit(projectDir, ['add', '.gitignore']).catch(() => {});
      await runGit(projectDir, ['commit', '-m', 'Untrack local .texflow metadata for clean branch sync'], { author }).catch(() => {});
    }
  } catch {
    // ignore
  }
}

function loadSyncConfig(projectDir) {
  const p = getSyncConfigPath(projectDir);
  try {
    if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    // ignore
  }
  return { baseBranch: 'main', githubToken: '', remoteUrl: '' };
}

function saveSyncConfig(projectDir, patch) {
  ensureGitignoreProtectsSecrets(projectDir);
  const current = loadSyncConfig(projectDir);
  const next = { ...current, ...patch, updatedAt: Date.now() };
  fs.writeFileSync(getSyncConfigPath(projectDir), JSON.stringify(next, null, 2), {
    encoding: 'utf8',
    mode: 0o600,
  });
  return next;
}

function loadLocalPrs(projectDir) {
  const p = getLocalPrsPath(projectDir);
  try {
    if (fs.existsSync(p)) {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (Array.isArray(parsed)) return parsed;
    }
  } catch {
    // ignore
  }
  return [];
}

function saveLocalPrs(projectDir, prs) {
  fs.writeFileSync(getLocalPrsPath(projectDir), JSON.stringify(prs, null, 2), 'utf8');
}

export function slugifyBranchName(rawName, prefix = 'collab/') {
  const raw = String(rawName || '').trim();
  if (!raw) return `${prefix}author`;
  // If user already supplied a slash-prefixed branch like collab/alice or alice/intro, sanitize gently
  const hasSlash = raw.includes('/');
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9/_-]+/g, '-')
    .replace(/\/+/g, '/')
    .replace(/-+/g, '-')
    .replace(/^[-/.]+|[-/.]+$/g, '');
  if (!cleaned || cleaned === 'head' || cleaned === 'main' || cleaned === 'master') {
    return `${prefix}author`;
  }
  return hasSlash ? cleaned : `${prefix}${cleaned}`;
}

export function parseGithubRepoFromUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return null;
  // Matches https://github.com/owner/repo(.git) or git@github.com:owner/repo(.git)
  const m = s.match(/github\.com[:/]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i);
  if (!m) return null;
  return {
    owner: m[1],
    repo: m[2],
    htmlUrl: `https://github.com/${m[1]}/${m[2]}`,
  };
}

async function getGhCliToken() {
  try {
    const { stdout } = await execFileAsync('gh', ['auth', 'token'], { timeout: 3000 });
    const tok = String(stdout || '').trim();
    return tok.length >= 10 ? tok : '';
  } catch {
    return '';
  }
}

async function resolveGithubAuth(projectDir) {
  const cfg = loadSyncConfig(projectDir);
  if (cfg.githubToken && cfg.githubToken.trim()) {
    return { token: cfg.githubToken.trim(), source: 'pat' };
  }
  if (process.env.GITHUB_TOKEN && process.env.GITHUB_TOKEN.trim()) {
    return { token: process.env.GITHUB_TOKEN.trim(), source: 'env' };
  }
  const ghTok = await getGhCliToken();
  if (ghTok) {
    return { token: ghTok, source: 'gh-cli' };
  }
  return { token: '', source: 'none' };
}

function buildAuthenticatedArgs(remoteUrl, token) {
  if (!token || !remoteUrl || !/^https:\/\/github\.com\//i.test(remoteUrl)) return [];
  const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
  return ['-c', `http.https://github.com/.extraheader=AUTHORIZATION: basic ${basic}`];
}

async function runGit(projectDir, args, { author = 'TexFlow Author', timeoutMs = 30000, authToken = '', remoteUrl = '' } = {}) {
  const safeAuthor = String(author || 'TexFlow Author').replace(/[<>]/g, '').trim() || 'TexFlow Author';
  const extraAuth = buildAuthenticatedArgs(remoteUrl, authToken);
  return execFileAsync('git', [...extraAuth, ...args], {
    cwd: projectDir,
    timeout: timeoutMs,
    maxBuffer: 25 * 1024 * 1024,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: safeAuthor,
      GIT_AUTHOR_EMAIL: `${safeAuthor.toLowerCase().replace(/[^a-z0-9]+/g, '.')}@texflow.local`,
      GIT_COMMITTER_NAME: safeAuthor,
      GIT_COMMITTER_EMAIL: `${safeAuthor.toLowerCase().replace(/[^a-z0-9]+/g, '.')}@texflow.local`,
    },
  });
}

async function getCurrentBranch(projectDir) {
  try {
    const { stdout } = await runGit(projectDir, ['rev-parse', '--abbrev-ref', 'HEAD']);
    return stdout.trim() || 'main';
  } catch {
    return 'main';
  }
}

async function getRemoteUrl(projectDir) {
  try {
    const { stdout } = await runGit(projectDir, ['remote', 'get-url', 'origin']);
    return stdout.trim();
  } catch {
    return '';
  }
}

async function ensureMainBaseBranch(projectDir) {
  await ensureHistoryInitialized(projectDir);
  ensureGitignoreProtectsSecrets(projectDir);

  const cur = await getCurrentBranch(projectDir);
  let hasMain = false;
  try {
    await runGit(projectDir, ['show-ref', '--verify', '--quiet', 'refs/heads/main']);
    hasMain = true;
  } catch {
    hasMain = false;
  }

  if (!hasMain) {
    if (cur === 'master') {
      await runGit(projectDir, ['branch', '-m', 'master', 'main']);
    } else if (cur && cur !== 'HEAD') {
      try {
        await runGit(projectDir, ['branch', 'main', cur]);
      } catch {
        // ignore
      }
    }
  }
}

async function getAheadBehind(projectDir, leftRef, rightRef) {
  try {
    const { stdout } = await runGit(projectDir, ['rev-list', '--left-right', '--count', `${leftRef}...${rightRef}`]);
    const parts = stdout.trim().split(/\s+/);
    return {
      behind: parseInt(parts[0], 10) || 0,
      ahead: parseInt(parts[1], 10) || 0,
    };
  } catch {
    return { behind: 0, ahead: 0 };
  }
}

async function checkMergeable(projectDir, baseRef, headRef) {
  try {
    await runGit(projectDir, ['merge-tree', '--write-tree', baseRef, headRef]);
    return { mergeable: true, conflicts: [] };
  } catch (err) {
    const out = `${err?.stdout || ''}\n${err?.stderr || ''}`;
    const conflictMatches = [...out.matchAll(/CONFLICT \([^)]+\): [^\n]* in ([^\n]+)/g)].map((m) => m[1].trim());
    const files = Array.from(new Set(conflictMatches));
    return { mergeable: false, conflicts: files };
  }
}

async function githubApiRequest(token, method, apiPath, body = null) {
  if (!token) throw new Error('GitHub authentication required.');
  const res = await fetch(`https://api.github.com${apiPath}`, {
    method,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'User-Agent': 'TexFlowStudio/1.0',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { message: text };
  }
  if (!res.ok) {
    throw new Error(data?.message || `GitHub API HTTP ${res.status}`);
  }
  return data;
}

/**
 * Inspect full GitHub-style branch & PR sync status for a project.
 */
export async function getGitSyncStatus(projectDir) {
  await ensureMainBaseBranch(projectDir);
  const cfg = loadSyncConfig(projectDir);
  const baseBranch = cfg.baseBranch || 'main';
  const currentBranch = await getCurrentBranch(projectDir);
  const remoteUrl = await getRemoteUrl(projectDir);
  const githubRepo = parseGithubRepoFromUrl(remoteUrl);
  const ghAuth = await resolveGithubAuth(projectDir);

  // Working tree status (excluding .texflow internal files)
  let dirtyFiles = [];
  try {
    const { stdout } = await runGit(projectDir, ['status', '--porcelain']);
    dirtyFiles = stdout
      .split(/\r?\n/)
      .map((l) => l.trimEnd())
      .filter((l) => l.length >= 4)
      .map((l) => ({ code: l.slice(0, 2).trim(), path: l.slice(3).trim() }))
      .filter((f) => !f.path.startsWith('.texflow/') && f.path !== '.gitignore');
  } catch {
    dirtyFiles = [];
  }

  // Enumerate all local + remote collaborator branches
  const branchMap = new Map();
  try {
    const { stdout } = await runGit(projectDir, [
      'for-each-ref',
      '--sort=-committerdate',
      '--format=%(refname:short)|%(refname)|%(objectname:short)|%(authorname)|%(committerdate:iso-strict)|%(subject)',
      'refs/heads',
      'refs/remotes/origin',
    ]);
    for (const line of stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const [shortName, fullRef, hash, author, date, ...subj] = line.split('|');
      if (shortName === 'origin' || shortName === 'origin/HEAD') continue;
      const isRemote = fullRef.startsWith('refs/remotes/origin/');
      const cleanName = isRemote ? shortName.replace(/^origin\//, '') : shortName;
      if (isRemote && branchMap.has(cleanName)) {
        branchMap.get(cleanName).hasRemote = true;
        continue;
      }
      branchMap.set(cleanName, {
        name: cleanName,
        ref: isRemote ? `origin/${cleanName}` : cleanName,
        isCurrent: !isRemote && cleanName === currentBranch,
        isMain: cleanName === baseBranch,
        isRemoteOnly: isRemote,
        hasRemote: isRemote,
        lastCommitHash: hash,
        lastCommitAuthor: author,
        lastCommitDate: date,
        lastCommitMessage: subj.join('|'),
      });
    }
  } catch {
    // ignore
  }

  // Compute ahead/behind relative to baseBranch for each branch
  const baseRefExists = branchMap.has(baseBranch);
  const branches = [];
  for (const b of branchMap.values()) {
    let aheadOfMain = 0;
    let behindMain = 0;
    if (baseRefExists && b.name !== baseBranch) {
      const ab = await getAheadBehind(projectDir, baseBranch, b.ref);
      aheadOfMain = ab.ahead;
      behindMain = ab.behind;
    }
    branches.push({ ...b, aheadOfMain, behindMain });
  }

  // Ahead/behind of currentBranch vs origin/<currentBranch>
  let aheadOfOrigin = 0;
  let behindOrigin = 0;
  if (remoteUrl) {
    const ab = await getAheadBehind(projectDir, `origin/${currentBranch}`, currentBranch);
    aheadOfOrigin = ab.ahead;
    behindOrigin = ab.behind;
  }

  // Load Pull Requests (GitHub API when available + local PRs)
  const localPrs = loadLocalPrs(projectDir);
  let githubPrs = [];
  let githubError = null;
  if (githubRepo && ghAuth.token) {
    try {
      const rawPrs = await githubApiRequest(
        ghAuth.token,
        'GET',
        `/repos/${githubRepo.owner}/${githubRepo.repo}/pulls?state=all&per_page=30`
      );
      githubPrs = (Array.isArray(rawPrs) ? rawPrs : []).map((pr) => ({
        id: `gh-${pr.number}`,
        number: pr.number,
        isGithubPr: true,
        title: pr.title,
        description: pr.body || '',
        headBranch: pr.head?.ref || '',
        baseBranch: pr.base?.ref || baseBranch,
        author: pr.user?.login || 'Collaborator',
        state: pr.merged_at ? 'merged' : pr.state,
        url: pr.html_url,
        createdAt: pr.created_at,
        updatedAt: pr.updated_at,
      }));
    } catch (err) {
      githubError = err.message;
    }
  }

  // Merge PR lists (prefer GitHub PR when same headBranch is open on GitHub)
  const ghOpenHeads = new Set(githubPrs.filter((p) => p.state === 'open').map((p) => p.headBranch));
  const combinedPrs = [
    ...githubPrs,
    ...localPrs
      .filter((p) => !(p.state === 'open' && ghOpenHeads.has(p.headBranch)))
      .map((p) => ({ ...p, isGithubPr: false })),
  ];

  // Enrich open PRs with live local ahead count & mergeability check
  const pullRequests = [];
  for (const pr of combinedPrs) {
    if (pr.state === 'open' && pr.headBranch && branchMap.has(pr.headBranch)) {
      const bInfo = branchMap.get(pr.headBranch);
      const ab = await getAheadBehind(projectDir, pr.baseBranch || baseBranch, bInfo.ref);
      const mCheck = await checkMergeable(projectDir, pr.baseBranch || baseBranch, bInfo.ref);
      pullRequests.push({
        ...pr,
        commitsAhead: ab.ahead,
        commitsBehind: ab.behind,
        mergeable: mCheck.mergeable,
        conflicts: mCheck.conflicts,
      });
    } else {
      pullRequests.push(pr);
    }
  }

  return {
    currentBranch,
    baseBranch,
    hasRemote: Boolean(remoteUrl),
    remoteUrl,
    githubRepo,
    githubAuthSource: ghAuth.source,
    hasGithubAuth: Boolean(ghAuth.token),
    githubError,
    dirtyFiles,
    aheadOfOrigin,
    behindOrigin,
    branches,
    pullRequests,
  };
}

/**
 * Connect or update a project's GitHub/Git remote URL and optional PAT (stored gitignored).
 */
export async function configureGitSyncRemote(
  projectDir,
  { remoteUrl = '', baseBranch = 'main', githubToken = '', clearToken = false } = {}
) {
  await ensureMainBaseBranch(projectDir);
  const cleanUrl = String(remoteUrl || '').trim();
  const cleanBase = String(baseBranch || 'main').trim() || 'main';

  const existingRemote = await getRemoteUrl(projectDir);
  if (cleanUrl) {
    if (existingRemote) {
      await runGit(projectDir, ['remote', 'set-url', 'origin', cleanUrl]);
    } else {
      await runGit(projectDir, ['remote', 'add', 'origin', cleanUrl]);
    }
  } else if (existingRemote && remoteUrl === '') {
    // Keep existing remote unless explicitly cleared via null; if user emptied field, remove origin
    await runGit(projectDir, ['remote', 'remove', 'origin']).catch(() => {});
  }

  const patch = { baseBranch: cleanBase, remoteUrl: cleanUrl };
  if (clearToken) patch.githubToken = '';
  else if (githubToken && githubToken.trim()) patch.githubToken = githubToken.trim();
  saveSyncConfig(projectDir, patch);

  // Best-effort fetch immediately if remote was set
  let fetchError = null;
  if (cleanUrl) {
    const ghAuth = await resolveGithubAuth(projectDir);
    try {
      await runGit(projectDir, ['fetch', 'origin', '--prune'], {
        authToken: ghAuth.token,
        remoteUrl: cleanUrl,
      });
    } catch (err) {
      fetchError = err?.stderr?.trim() || err.message;
    }
  }

  const status = await getGitSyncStatus(projectDir);
  return { ...status, fetchError };
}

/**
 * Switch to (or create) a collaborator's personal branch safely without ever losing unsaved edits.
 */
export async function switchOrCreateCollaboratorBranch(
  projectDir,
  { branchName, author = 'Local Author', createFromMain = false } = {}
) {
  await ensureMainBaseBranch(projectDir);
  const cfg = loadSyncConfig(projectDir);
  const baseBranch = cfg.baseBranch || 'main';

  const rawTarget = String(branchName || '').trim();
  const target =
    rawTarget === baseBranch || rawTarget === 'main'
      ? baseBranch
      : slugifyBranchName(rawTarget, 'collab/');

  const current = await getCurrentBranch(projectDir);
  if (current === target) {
    return { switched: false, branch: current, status: await getGitSyncStatus(projectDir) };
  }

  // Auto-save any uncommitted edits onto the current branch before switching so nothing is lost
  await ensureInternalMetaUntracked(projectDir, author);
  await recordSnapshot(projectDir, {
    message: `Auto-save on ${current} before switching to ${target}`,
    author,
    source: 'branch-switch',
  });

  // Check if local branch already exists
  let localExists = false;
  try {
    await runGit(projectDir, ['show-ref', '--verify', '--quiet', `refs/heads/${target}`]);
    localExists = true;
  } catch {
    localExists = false;
  }

  if (localExists) {
    await runGit(projectDir, ['checkout', target], { author });
  } else {
    // Check if origin/<target> exists remotely
    let remoteExists = false;
    try {
      await runGit(projectDir, ['show-ref', '--verify', '--quiet', `refs/remotes/origin/${target}`]);
      remoteExists = true;
    } catch {
      remoteExists = false;
    }

    if (remoteExists) {
      await runGit(projectDir, ['checkout', '-b', target, '--track', `origin/${target}`], { author });
    } else if (createFromMain) {
      await runGit(projectDir, ['checkout', '-b', target, baseBranch], { author });
    } else {
      await runGit(projectDir, ['checkout', '-b', target], { author });
    }
  }

  return {
    switched: true,
    previousBranch: current,
    branch: target,
    status: await getGitSyncStatus(projectDir),
  };
}

/**
 * Sync operations:
 * - 'fetch': fetch all collaborator branches & main from origin
 * - 'push': commit pending edits + push current branch to origin
 * - 'pull-main': bring latest main (and origin/main) into current branch safely
 * - 'sync': commit pending edits + fetch + pull current branch + push current branch
 */
export async function syncProjectGit(
  projectDir,
  { action = 'sync', author = 'Local Author', commitMessage = '' } = {}
) {
  await ensureMainBaseBranch(projectDir);
  const cfg = loadSyncConfig(projectDir);
  const baseBranch = cfg.baseBranch || 'main';
  const currentBranch = await getCurrentBranch(projectDir);
  const remoteUrl = await getRemoteUrl(projectDir);
  const ghAuth = await resolveGithubAuth(projectDir);
  const gitOpts = { author, authToken: ghAuth.token, remoteUrl, timeoutMs: 45000 };

  const notes = [];

  if (action === 'fetch') {
    if (!remoteUrl) throw new Error('Connect a GitHub remote repository URL first to fetch collaborator branches.');
    await runGit(projectDir, ['fetch', 'origin', '--prune'], gitOpts);
    notes.push('Fetched latest branches from origin.');
    return { ok: true, action, notes, status: await getGitSyncStatus(projectDir) };
  }

  // Auto-commit pending working edits first
  const snap = await recordSnapshot(projectDir, {
    message: commitMessage || `Sync edits on ${currentBranch} (${author})`,
    author,
    source: 'sync',
  });
  if (snap?.created) {
    notes.push(`Committed local changes (${snap.hash.slice(0, 7)}).`);
  }

  if (action === 'pull-main') {
    if (remoteUrl) {
      await runGit(projectDir, ['fetch', 'origin', '--prune'], gitOpts);
      notes.push('Fetched latest origin.');
    }

    // Determine latest main ref (prefer origin/main if available)
    let mainRef = baseBranch;
    if (remoteUrl) {
      try {
        await runGit(projectDir, ['show-ref', '--verify', '--quiet', `refs/remotes/origin/${baseBranch}`]);
        mainRef = `origin/${baseBranch}`;
      } catch {
        mainRef = baseBranch;
      }
    }

    if (currentBranch === baseBranch) {
      if (mainRef !== baseBranch) {
        try {
          await runGit(projectDir, ['merge', '--no-edit', mainRef], gitOpts);
          notes.push(`Updated ${baseBranch} from ${mainRef}.`);
        } catch (err) {
          await runGit(projectDir, ['merge', '--abort']).catch(() => {});
          throw new Error(`Merge conflict while pulling ${mainRef}. Aborted cleanly so no files were broken.`);
        }
      }
    } else {
      // Fast-forward local main if possible, then merge mainRef into collaborator branch
      if (mainRef === `origin/${baseBranch}`) {
        await runGit(projectDir, ['fetch', 'origin', `${baseBranch}:${baseBranch}`], gitOpts).catch(() => {});
      }
      try {
        await runGit(projectDir, ['merge', '--no-edit', mainRef], gitOpts);
        notes.push(`Merged latest ${mainRef} into ${currentBranch}.`);
      } catch {
        await runGit(projectDir, ['merge', '--abort']).catch(() => {});
        throw new Error(
          `Merge conflict between ${currentBranch} and ${mainRef}. Aborted cleanly — review the diff or resolve overlapping lines before merging.`
        );
      }
    }

    return { ok: true, action, notes, filesChanged: true, status: await getGitSyncStatus(projectDir) };
  }

  if (action === 'push' || action === 'sync') {
    if (!remoteUrl) {
      throw new Error('No GitHub remote URL configured yet. Paste your GitHub repo URL in Sync Settings to push & share branches.');
    }

    await runGit(projectDir, ['fetch', 'origin', '--prune'], gitOpts).catch(() => {});

    // If origin/<currentBranch> exists and action === 'sync', merge remote changes first
    if (action === 'sync') {
      let remoteBranchExists = false;
      try {
        await runGit(projectDir, ['show-ref', '--verify', '--quiet', `refs/remotes/origin/${currentBranch}`]);
        remoteBranchExists = true;
      } catch {
        remoteBranchExists = false;
      }
      if (remoteBranchExists) {
        try {
          await runGit(projectDir, ['merge', '--no-edit', `origin/${currentBranch}`], gitOpts);
          notes.push(`Pulled latest origin/${currentBranch}.`);
        } catch {
          await runGit(projectDir, ['merge', '--abort']).catch(() => {});
          throw new Error(`Conflict pulling origin/${currentBranch}. Aborted cleanly.`);
        }
      }
    }

    // Ensure base branch exists on origin on first push so PRs to main work immediately on GitHub!
    if (currentBranch !== baseBranch) {
      let remoteBaseExists = false;
      try {
        await runGit(projectDir, ['show-ref', '--verify', '--quiet', `refs/remotes/origin/${baseBranch}`]);
        remoteBaseExists = true;
      } catch {
        remoteBaseExists = false;
      }
      if (!remoteBaseExists) {
        await runGit(projectDir, ['push', '-u', 'origin', baseBranch], gitOpts).catch(() => {});
      }
    }

    await runGit(projectDir, ['push', '-u', 'origin', currentBranch], gitOpts);
    notes.push(`Pushed ${currentBranch} to origin.`);

    return { ok: true, action, notes, filesChanged: action === 'sync', status: await getGitSyncStatus(projectDir) };
  }

  throw new Error(`Unsupported sync action: ${action}`);
}

/**
 * Inspect commits, changed files, unified diffs, and conflict status for a PR (`baseBranch...headBranch`).
 */
export async function getPullRequestDiff(projectDir, { headBranch, baseBranch = 'main' } = {}) {
  await ensureMainBaseBranch(projectDir);
  if (!headBranch) throw new Error('Missing headBranch.');

  // Resolve headRef (local branch or origin/<branch>)
  let headRef = headBranch;
  try {
    await runGit(projectDir, ['show-ref', '--verify', '--quiet', `refs/heads/${headBranch}`]);
  } catch {
    headRef = `origin/${headBranch}`;
  }

  let baseRef = baseBranch;
  try {
    await runGit(projectDir, ['show-ref', '--verify', '--quiet', `refs/heads/${baseBranch}`]);
  } catch {
    baseRef = `origin/${baseBranch}`;
  }

  // Commits in headRef not in baseRef
  let commits = [];
  try {
    const { stdout } = await runGit(projectDir, [
      'log',
      `${baseRef}..${headRef}`,
      '--date=iso-strict',
      '--format=%H|%an|%aI|%s',
    ]);
    commits = stdout
      .split(/\r?\n/)
      .filter((l) => l.trim())
      .map((line) => {
        const [hash, author, date, ...subj] = line.split('|');
        return { hash, shortHash: hash.slice(0, 7), author, date, message: subj.join('|') };
      });
  } catch {
    commits = [];
  }

  // Changed files using triple-dot (changes introduced by headRef since diverging from baseRef)
  let changedFiles = [];
  try {
    const { stdout } = await runGit(projectDir, ['diff', '--name-status', `${baseRef}...${headRef}`]);
    changedFiles = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .map((line) => {
        const [status, ...parts] = line.split('\t');
        return { status, path: parts[parts.length - 1] };
      })
      .filter((f) => !f.path.startsWith('.texflow/') && f.path !== '.gitignore');
  } catch {
    changedFiles = [];
  }

  // Compute merge-base for accurate file diffs
  let mergeBase = baseRef;
  try {
    const { stdout } = await runGit(projectDir, ['merge-base', baseRef, headRef]);
    if (stdout.trim()) mergeBase = stdout.trim();
  } catch {
    mergeBase = baseRef;
  }

  const files = [];
  for (const f of changedFiles) {
    const isBinary = /\.(pdf|png|jpg|jpeg|gif|zip|eps)$/i.test(f.path);
    if (isBinary) {
      files.push({ path: f.path, status: f.status, binary: true, patch: '', additions: 0, deletions: 0 });
      continue;
    }
    let oldContent = '';
    let newContent = '';
    try {
      oldContent = (await runGit(projectDir, ['show', `${mergeBase}:${f.path}`])).stdout;
    } catch {
      oldContent = '';
    }
    try {
      newContent = (await runGit(projectDir, ['show', `${headRef}:${f.path}`])).stdout;
    } catch {
      newContent = '';
    }
    const patch = createTwoFilesPatch(
      `${f.path} (${baseBranch})`,
      `${f.path} (${headBranch})`,
      oldContent,
      newContent,
      '',
      '',
      { context: 3 }
    );
    let additions = 0;
    let deletions = 0;
    for (const ln of patch.split('\n')) {
      if (ln.startsWith('+') && !ln.startsWith('+++')) additions++;
      else if (ln.startsWith('-') && !ln.startsWith('---')) deletions++;
    }
    files.push({ path: f.path, status: f.status, binary: false, patch, additions, deletions });
  }

  const mergeCheck = await checkMergeable(projectDir, baseRef, headRef);
  return {
    headBranch,
    baseBranch,
    commits,
    files,
    mergeable: mergeCheck.mergeable,
    conflicts: mergeCheck.conflicts,
  };
}

/**
 * Open a Pull Request from a collaborator branch into `main` (creates a REAL GitHub PR if connected
 * to a GitHub remote with auth, AND works seamlessly locally / offline too!).
 */
export async function createPullRequest(
  projectDir,
  { headBranch = '', baseBranch = 'main', title = '', description = '', author = 'Local Author', pushFirst = true } = {}
) {
  await ensureMainBaseBranch(projectDir);
  const current = await getCurrentBranch(projectDir);
  const head = String(headBranch || current).trim();
  const base = String(baseBranch || 'main').trim() || 'main';

  if (!head || head === base) {
    throw new Error(`Switch to your personal collaborator branch first — you cannot open a PR from "${base}" to "${base}".`);
  }

  // Auto-commit pending changes if creating PR from current branch
  if (head === current) {
    await recordSnapshot(projectDir, {
      message: title ? `PR prep: ${title}` : `Updates on ${head} by ${author}`,
      author,
      source: 'pr',
    });
  }

  const ab = await getAheadBehind(projectDir, base, head);
  if (ab.ahead === 0) {
    throw new Error(`Branch "${head}" has no new commits ahead of "${base}" yet. Make an edit and save first.`);
  }

  const finalTitle = String(title || '').trim() || `${author}: Merge ${head} into ${base}`;
  const finalDesc = String(description || '').trim();

  const remoteUrl = await getRemoteUrl(projectDir);
  const githubRepo = parseGithubRepoFromUrl(remoteUrl);
  const ghAuth = await resolveGithubAuth(projectDir);

  if (remoteUrl && pushFirst) {
    const gitOpts = { author, authToken: ghAuth.token, remoteUrl, timeoutMs: 45000 };
    // Ensure base branch exists on origin first
    await runGit(projectDir, ['push', '-u', 'origin', base], gitOpts).catch(() => {});
    await runGit(projectDir, ['push', '-u', 'origin', head], gitOpts);
  }

  // Create real GitHub Pull Request when GitHub remote + auth are available
  if (githubRepo && ghAuth.token) {
    try {
      const ghPr = await githubApiRequest(
        ghAuth.token,
        'POST',
        `/repos/${githubRepo.owner}/${githubRepo.repo}/pulls`,
        {
          title: finalTitle,
          head,
          base,
          body: finalDesc || `Opened from TexFlow Studio by ${author}.`,
        }
      );
      return {
        ok: true,
        pr: {
          id: `gh-${ghPr.number}`,
          number: ghPr.number,
          isGithubPr: true,
          title: ghPr.title,
          description: ghPr.body || '',
          headBranch: head,
          baseBranch: base,
          author: ghPr.user?.login || author,
          state: 'open',
          url: ghPr.html_url,
          createdAt: ghPr.created_at,
        },
        status: await getGitSyncStatus(projectDir),
      };
    } catch (err) {
      // If a PR already exists on GitHub for this branch, surface the live list cleanly
      if (/A pull request already exists/i.test(err.message)) {
        const status = await getGitSyncStatus(projectDir);
        const existing = status.pullRequests.find((p) => p.isGithubPr && p.state === 'open' && p.headBranch === head);
        if (existing) return { ok: true, alreadyExists: true, pr: existing, status };
      }
      throw new Error(`GitHub PR error: ${err.message}`);
    }
  }

  // Local / generic Git remote PR record
  const localPrs = loadLocalPrs(projectDir);
  const existingOpen = localPrs.find((p) => p.state === 'open' && p.headBranch === head && p.baseBranch === base);
  if (existingOpen) {
    existingOpen.title = finalTitle;
    existingOpen.description = finalDesc;
    existingOpen.updatedAt = new Date().toISOString();
    saveLocalPrs(projectDir, localPrs);
    return { ok: true, alreadyExists: true, pr: existingOpen, status: await getGitSyncStatus(projectDir) };
  }

  const nextNum = localPrs.reduce((max, p) => Math.max(max, p.number || 0), 0) + 1;
  const newPr = {
    id: `local-${nextNum}`,
    number: nextNum,
    isGithubPr: false,
    title: finalTitle,
    description: finalDesc,
    headBranch: head,
    baseBranch: base,
    author,
    state: 'open',
    url: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  localPrs.unshift(newPr);
  saveLocalPrs(projectDir, localPrs);

  return { ok: true, pr: newPr, status: await getGitSyncStatus(projectDir) };
}

/**
 * Merge a Pull Request into `main` (via GitHub API when it's a GitHub PR, or locally via `git merge --no-ff`).
 */
export async function mergePullRequest(
  projectDir,
  {
    prId = '',
    headBranch,
    baseBranch = 'main',
    title = '',
    method = 'merge', // 'merge' | 'squash'
    author = 'Local Author',
    isGithubPr = false,
    githubPrNumber = null,
    deleteBranchAfter = false,
  } = {}
) {
  await ensureMainBaseBranch(projectDir);
  const remoteUrl = await getRemoteUrl(projectDir);
  const githubRepo = parseGithubRepoFromUrl(remoteUrl);
  const ghAuth = await resolveGithubAuth(projectDir);
  const gitOpts = { author, authToken: ghAuth.token, remoteUrl, timeoutMs: 45000 };

  const prevBranch = await getCurrentBranch(projectDir);
  await ensureInternalMetaUntracked(projectDir, author);
  await recordSnapshot(projectDir, {
    message: `Auto-save on ${prevBranch} before merging PR`,
    author,
    source: 'pr-merge',
  });

  // Path A: Merge real GitHub PR via GitHub API, then pull updated `main` locally
  if (isGithubPr && githubPrNumber && githubRepo && ghAuth.token) {
    await githubApiRequest(
      ghAuth.token,
      'PUT',
      `/repos/${githubRepo.owner}/${githubRepo.repo}/pulls/${githubPrNumber}/merge`,
      {
        commit_title: title || `Merge PR #${githubPrNumber} (${headBranch}) into ${baseBranch}`,
        merge_method: method === 'squash' ? 'squash' : 'merge',
      }
    );

    await runGit(projectDir, ['fetch', 'origin', '--prune'], gitOpts);
    await runGit(projectDir, ['checkout', baseBranch], gitOpts);
    await runGit(projectDir, ['merge', '--ff-only', `origin/${baseBranch}`], gitOpts).catch(async () => {
      await runGit(projectDir, ['merge', '--no-edit', `origin/${baseBranch}`], gitOpts);
    });

    if (deleteBranchAfter && headBranch && headBranch !== baseBranch) {
      await runGit(projectDir, ['branch', '-d', headBranch], gitOpts).catch(() => {});
      await runGit(projectDir, ['push', 'origin', '--delete', headBranch], gitOpts).catch(() => {});
    }

    return {
      ok: true,
      mergedVia: 'github',
      branch: baseBranch,
      status: await getGitSyncStatus(projectDir),
    };
  }

  // Path B: Local / generic Git merge into `main`
  if (!headBranch || headBranch === baseBranch) {
    throw new Error('Invalid headBranch for merge.');
  }

  let headRef = headBranch;
  try {
    await runGit(projectDir, ['show-ref', '--verify', '--quiet', `refs/heads/${headBranch}`]);
  } catch {
    headRef = `origin/${headBranch}`;
  }

  await runGit(projectDir, ['checkout', baseBranch], gitOpts);

  try {
    if (method === 'squash') {
      await runGit(projectDir, ['merge', '--squash', headRef], gitOpts);
      await runGit(
        projectDir,
        ['commit', '-m', title || `Merge PR: ${headBranch} into ${baseBranch}`],
        gitOpts
      );
    } else {
      await runGit(
        projectDir,
        ['merge', '--no-ff', headRef, '-m', title || `Merge PR: ${headBranch} into ${baseBranch}`],
        gitOpts
      );
    }
  } catch (err) {
    await runGit(projectDir, ['merge', '--abort']).catch(() => {});
    await runGit(projectDir, ['reset', '--merge']).catch(() => {});
    if (prevBranch && prevBranch !== baseBranch) {
      await runGit(projectDir, ['checkout', prevBranch]).catch(() => {});
    }
    throw new Error(
      `Merge conflict merging "${headBranch}" into "${baseBranch}". Aborted cleanly — switch to "${headBranch}" and click "Update from main" first.`
    );
  }

  // Mark local PR as merged
  const localPrs = loadLocalPrs(projectDir);
  for (const p of localPrs) {
    if ((prId && p.id === prId) || (p.state === 'open' && p.headBranch === headBranch && p.baseBranch === baseBranch)) {
      p.state = 'merged';
      p.mergedAt = new Date().toISOString();
      p.mergedBy = author;
      p.updatedAt = new Date().toISOString();
    }
  }
  saveLocalPrs(projectDir, localPrs);

  if (remoteUrl) {
    await runGit(projectDir, ['push', '-u', 'origin', baseBranch], gitOpts).catch(() => {});
  }

  if (deleteBranchAfter && headBranch !== baseBranch) {
    await runGit(projectDir, ['branch', '-d', headBranch], gitOpts).catch(() => {});
    if (remoteUrl) {
      await runGit(projectDir, ['push', 'origin', '--delete', headBranch], gitOpts).catch(() => {});
    }
  }

  return {
    ok: true,
    mergedVia: 'git',
    branch: baseBranch,
    status: await getGitSyncStatus(projectDir),
  };
}

export async function closePullRequest(projectDir, { prId = '', isGithubPr = false, githubPrNumber = null } = {}) {
  const remoteUrl = await getRemoteUrl(projectDir);
  const githubRepo = parseGithubRepoFromUrl(remoteUrl);
  const ghAuth = await resolveGithubAuth(projectDir);

  if (isGithubPr && githubPrNumber && githubRepo && ghAuth.token) {
    await githubApiRequest(
      ghAuth.token,
      'PATCH',
      `/repos/${githubRepo.owner}/${githubRepo.repo}/pulls/${githubPrNumber}`,
      { state: 'closed' }
    );
    return { ok: true, status: await getGitSyncStatus(projectDir) };
  }

  const localPrs = loadLocalPrs(projectDir);
  for (const p of localPrs) {
    if (p.id === prId) {
      p.state = 'closed';
      p.updatedAt = new Date().toISOString();
    }
  }
  saveLocalPrs(projectDir, localPrs);
  return { ok: true, status: await getGitSyncStatus(projectDir) };
}
