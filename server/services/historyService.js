import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { createTwoFilesPatch } from 'diff';

const execFileAsync = promisify(execFile);

const GIT_IGNORE_CONTENT = `*.aux
*.log
*.out
*.toc
*.bbl
*.blg
*.fls
*.fdb_latexmk
*.synctex.gz
*.nav
*.snm
*.vrb
main.pdf
.texflow/tmp/
.texflow/git-sync.json
.texflow/history-meta.json
.texflow/prs.json
.texflow/outline-snapshots/
`;

function getMetaPath(projectDir) {
  const dir = path.join(projectDir, '.texflow');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, 'history-meta.json');
}

function loadMeta(projectDir) {
  const p = getMetaPath(projectDir);
  if (!fs.existsSync(p)) return { labels: {}, sources: {} };
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return { labels: {}, sources: {} };
  }
}

function saveMeta(projectDir, meta) {
  fs.writeFileSync(getMetaPath(projectDir), JSON.stringify(meta, null, 2), 'utf8');
}

async function runGit(projectDir, args) {
  return execFileAsync('git', args, {
    cwd: projectDir,
    maxBuffer: 25 * 1024 * 1024,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'TexFlow Local',
      GIT_AUTHOR_EMAIL: 'local@texflow.studio',
      GIT_COMMITTER_NAME: 'TexFlow Local',
      GIT_COMMITTER_EMAIL: 'local@texflow.studio',
    },
  });
}

export async function ensureHistoryInitialized(projectDir) {
  const gitDir = path.join(projectDir, '.git');
  const gitignorePath = path.join(projectDir, '.gitignore');
  if (!fs.existsSync(gitignorePath)) {
    fs.writeFileSync(gitignorePath, GIT_IGNORE_CONTENT, 'utf8');
  }
  if (!fs.existsSync(gitDir)) {
    await runGit(projectDir, ['init']);
    await runGit(projectDir, ['config', 'user.name', 'TexFlow Author']);
    await runGit(projectDir, ['config', 'user.email', 'author@texflow.local']);
    await runGit(projectDir, ['add', '-A']);
    try {
      await runGit(projectDir, ['commit', '-m', 'Initial project snapshot']);
    } catch {
      // empty dir
    }
  }
}

export async function recordSnapshot(projectDir, { message, author = 'Local Author', source = 'edit', label = null } = {}) {
  await ensureHistoryInitialized(projectDir);
  await runGit(projectDir, ['add', '-A']);

  const { stdout: statusOut } = await runGit(projectDir, ['status', '--porcelain']);
  if (!statusOut.trim() && !label) {
    return { created: false };
  }

  const commitMsg = message || `Edited project (${source})`;
  const safeAuthor = `${author.replace(/[<>]/g, '').trim() || 'Local Author'} <author@texflow.local>`;

  if (statusOut.trim()) {
    await runGit(projectDir, ['commit', `--author=${safeAuthor}`, '-m', commitMsg]);
  } else if (label) {
    await runGit(projectDir, ['commit', '--allow-empty', `--author=${safeAuthor}`, '-m', commitMsg]);
  }

  const { stdout: hashOut } = await runGit(projectDir, ['rev-parse', 'HEAD']);
  const hash = hashOut.trim();

  const meta = loadMeta(projectDir);
  meta.sources[hash] = source;
  if (label) {
    meta.labels[hash] = label;
  }
  saveMeta(projectDir, meta);

  return { created: true, hash, message: commitMsg, author, source, label };
}

export async function listHistory(projectDir, limit = 100) {
  await ensureHistoryInitialized(projectDir);
  const meta = loadMeta(projectDir);

  let logOut = '';
  try {
    const res = await runGit(projectDir, [
      'log',
      `-n`,
      String(limit),
      '--date=iso-strict',
      '--numstat',
      '--format=COMMIT_SEP%H|%an|%aI|%s',
    ]);
    logOut = res.stdout;
  } catch {
    return [];
  }

  const chunks = logOut.split('COMMIT_SEP').filter((c) => c.trim());
  const commits = [];

  for (const chunk of chunks) {
    const lines = chunk.trim().split('\n');
    const header = lines[0];
    const [hash, author, date, ...subjectParts] = header.split('|');
    const message = subjectParts.join('|');
    const files = [];
    let additions = 0;
    let deletions = 0;

    for (let i = 1; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      const parts = line.split('\t');
      if (parts.length >= 3) {
        const add = parts[0] === '-' ? 0 : parseInt(parts[0], 10) || 0;
        const del = parts[1] === '-' ? 0 : parseInt(parts[1], 10) || 0;
        const filePath = parts.slice(2).join('\t');
        if (filePath.startsWith('.texflow/') || filePath === '.gitignore') continue;
        additions += add;
        deletions += del;
        files.push({ path: filePath, additions: add, deletions: del });
      }
    }

    commits.push({
      hash,
      shortHash: hash.slice(0, 7),
      author,
      date,
      message,
      label: meta.labels[hash] || null,
      source: meta.sources[hash] || 'edit',
      additions,
      deletions,
      files,
    });
  }

  return commits;
}

export async function setVersionLabel(projectDir, hash, label) {
  await ensureHistoryInitialized(projectDir);
  const meta = loadMeta(projectDir);
  if (label && label.trim()) {
    meta.labels[hash] = label.trim();
  } else {
    delete meta.labels[hash];
  }
  saveMeta(projectDir, meta);
  return { hash, label: meta.labels[hash] || null };
}

export async function getCommitDiff(projectDir, hash, compareToHash = null) {
  await ensureHistoryInitialized(projectDir);

  let parentRef = compareToHash;
  if (!parentRef) {
    try {
      const { stdout } = await runGit(projectDir, ['rev-parse', `${hash}^`]);
      parentRef = stdout.trim();
    } catch {
      // Root commit: compare against empty tree
      parentRef = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
    }
  }

  const { stdout: nameStatus } = await runGit(projectDir, ['diff', '--name-status', parentRef, hash]);
  const changedFiles = nameStatus
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => {
      const [status, ...pathParts] = line.split('\t');
      return { status, path: pathParts[pathParts.length - 1] };
    })
    .filter((f) => !f.path.startsWith('.texflow/') && f.path !== '.gitignore');

  const fileDiffs = [];
  for (const f of changedFiles) {
    const isBinary = /\.(pdf|png|jpg|jpeg|gif|zip|eps)$/i.test(f.path);
    if (isBinary) {
      fileDiffs.push({
        path: f.path,
        status: f.status,
        binary: true,
        patch: '',
        hunks: [],
      });
      continue;
    }

    let oldContent = '';
    let newContent = '';
    try {
      const res = await runGit(projectDir, ['show', `${parentRef}:${f.path}`]);
      oldContent = res.stdout;
    } catch {
      oldContent = '';
    }
    try {
      const res = await runGit(projectDir, ['show', `${hash}:${f.path}`]);
      newContent = res.stdout;
    } catch {
      newContent = '';
    }

    const patch = createTwoFilesPatch(
      `${f.path} (${parentRef.slice(0, 7)})`,
      `${f.path} (${hash.slice(0, 7)})`,
      oldContent,
      newContent,
      '',
      '',
      { context: 4 }
    );

    fileDiffs.push({
      path: f.path,
      status: f.status,
      binary: false,
      oldContent,
      newContent,
      patch,
    });
  }

  return {
    hash,
    compareTo: parentRef,
    files: fileDiffs,
  };
}

export async function restoreVersion(projectDir, hash, filePath = null, author = 'Local Author') {
  await ensureHistoryInitialized(projectDir);
  if (filePath) {
    await runGit(projectDir, ['checkout', hash, '--', filePath]);
    return recordSnapshot(projectDir, {
      message: `Restored ${filePath} from ${hash.slice(0, 7)}`,
      author,
      source: 'restore',
    });
  }

  // Restore all tracked project files from commit `hash` without rewinding HEAD
  const { stdout } = await runGit(projectDir, ['ls-tree', '-r', '--name-only', hash]);
  const files = stdout
    .split('\n')
    .map((f) => f.trim())
    .filter((f) => f && !f.startsWith('.texflow/'));
  if (files.length > 0) {
    await runGit(projectDir, ['checkout', hash, '--', ...files]);
  }
  return recordSnapshot(projectDir, {
    message: `Restored project snapshot ${hash.slice(0, 7)}`,
    author,
    source: 'restore',
  });
}

/**
 * Export full edit history in JSON, Markdown changelog, or portable Git Bundle format.
 */
export async function exportHistory(projectDir, format = 'json') {
  await ensureHistoryInitialized(projectDir);
  const commits = await listHistory(projectDir, 500);

  if (format === 'bundle') {
    const tmpDir = path.join(projectDir, '.texflow', 'tmp');
    fs.mkdirSync(tmpDir, { recursive: true });
    const bundlePath = path.join(tmpDir, `history-${Date.now()}.bundle`);
    await runGit(projectDir, ['bundle', 'create', bundlePath, '--all']);
    const buffer = fs.readFileSync(bundlePath);
    fs.unlinkSync(bundlePath);
    return {
      contentType: 'application/octet-stream',
      filename: 'edit-history.bundle',
      data: buffer,
    };
  }

  const enriched = [];
  for (const c of commits) {
    const diff = await getCommitDiff(projectDir, c.hash);
    enriched.push({
      ...c,
      diffs: diff.files.map((f) => ({
        path: f.path,
        status: f.status,
        binary: f.binary,
        patch: f.patch,
      })),
    });
  }

  if (format === 'markdown') {
    const md = [
      '# TexFlow Studio — Exported Edit History',
      `Generated: ${new Date().toISOString()}`,
      `Total Revisions: ${enriched.length}`,
      '',
    ];
    for (const c of enriched) {
      md.push(`## ${c.label ? `[${c.label}] ` : ''}${c.message} (\`${c.shortHash}\`)`);
      md.push(`- **Author:** ${c.author}`);
      md.push(`- **Date:** ${c.date}`);
      md.push(`- **Source:** ${c.source} | **Changes:** +${c.additions} / -${c.deletions}`);
      md.push('');
      for (const d of c.diffs) {
        md.push(`### File: \`${d.path}\` (${d.status})`);
        if (d.binary) {
          md.push('_Binary file changed._\n');
        } else {
          md.push('```diff');
          md.push(d.patch.trim());
          md.push('```\n');
        }
      }
      md.push('---\n');
    }
    return {
      contentType: 'text/markdown; charset=utf-8',
      filename: 'edit-history.md',
      data: md.join('\n'),
    };
  }

  return {
    contentType: 'application/json; charset=utf-8',
    filename: 'edit-history.json',
    data: JSON.stringify(
      {
        exportedAt: new Date().toISOString(),
        totalRevisions: enriched.length,
        revisions: enriched,
      },
      null,
      2
    ),
  };
}
