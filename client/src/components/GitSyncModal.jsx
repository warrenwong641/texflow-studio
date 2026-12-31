import React, { useEffect, useState } from 'react';
import {
  X,
  GitBranch,
  GitPullRequest,
  GitMerge,
  RefreshCw,
  ArrowDownToLine,
  ArrowUpFromLine,
  Settings2,
  ExternalLink,
  CheckCircle2,
  AlertTriangle,
  Loader2,
  Eye,
  Plus,
  XCircle,
} from 'lucide-react';
import { api } from '../utils/api';

function slugifyLocal(name) {
  const cleaned = String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  return `collab/${cleaned || 'author'}`;
}

function renderDiffLines(patch) {
  const lines = String(patch || '').split('\n');
  return lines.map((line, idx) => {
    let bg = 'transparent';
    let color = 'var(--text-primary)';
    if (line.startsWith('+') && !line.startsWith('+++')) {
      bg = 'rgba(16, 185, 129, 0.14)';
      color = 'var(--success, #059669)';
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      bg = 'rgba(239, 68, 68, 0.13)';
      color = 'var(--danger, #dc2626)';
    } else if (line.startsWith('@@')) {
      bg = 'rgba(59, 130, 246, 0.1)';
      color = 'var(--accent)';
    }
    return (
      <div
        key={idx}
        className="mono"
        style={{
          fontSize: 11,
          lineHeight: 1.45,
          padding: '0 8px',
          background: bg,
          color,
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-word',
        }}
      >
        {line || ' '}
      </div>
    );
  });
}

export default function GitSyncModal({
  open,
  onClose,
  project,
  userName,
  setUserName,
  onStatusUpdated,
  onFilesChanged,
  onNotify,
}) {
  const [tab, setTab] = useState('branches'); // 'branches' | 'prs' | 'remote'
  const [status, setStatus] = useState(null);
  const [loading, setLoading] = useState(false);
  const [busyAction, setBusyAction] = useState('');

  // Branch form
  const [customBranch, setCustomBranch] = useState('');

  // PR creation form
  const [prHead, setPrHead] = useState('');
  const [prTitle, setPrTitle] = useState('');
  const [prDesc, setPrDesc] = useState('');
  const [mergeMethod, setMergeMethod] = useState('merge');

  // PR Diff drawer state
  const [reviewingPrId, setReviewingPrId] = useState(null);
  const [reviewDiff, setReviewDiff] = useState(null);
  const [diffLoading, setDiffLoading] = useState(false);

  // Remote config form
  const [remoteUrl, setRemoteUrl] = useState('');
  const [baseBranch, setBaseBranch] = useState('main');
  const [githubToken, setGithubToken] = useState('');

  const applyStatus = (nextStatus) => {
    if (!nextStatus) return;
    setStatus(nextStatus);
    onStatusUpdated?.(nextStatus);
    setRemoteUrl(nextStatus.remoteUrl || '');
    setBaseBranch(nextStatus.baseBranch || 'main');
    if (nextStatus.currentBranch && nextStatus.currentBranch !== (nextStatus.baseBranch || 'main')) {
      setPrHead(nextStatus.currentBranch);
    } else {
      const candidate = (nextStatus.branches || []).find(
        (b) => !b.isMain && (b.aheadOfMain || 0) > 0
      );
      if (candidate) setPrHead(candidate.name);
    }
  };

  const loadStatus = async () => {
    if (!project) return;
    setLoading(true);
    try {
      const res = await api.getGitSyncStatus(project);
      applyStatus(res);
    } catch (err) {
      onNotify?.(err.message, 'error');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (open) {
      loadStatus();
      setReviewingPrId(null);
      setReviewDiff(null);
    }
  }, [open, project]);

  if (!open) return null;

  const myBranchName = slugifyLocal(userName);
  const curBranch = status?.currentBranch || 'main';
  const base = status?.baseBranch || 'main';
  const openPrs = (status?.pullRequests || []).filter((p) => p.state === 'open');
  const pastPrs = (status?.pullRequests || []).filter((p) => p.state !== 'open');
  const currentBranchInfo = (status?.branches || []).find((b) => b.name === curBranch);

  const handleSwitchBranch = async (branchName, createFromMain = false) => {
    if (!branchName || busyAction) return;
    setBusyAction(`switch:${branchName}`);
    try {
      const res = await api.switchGitBranch(project, {
        branchName,
        author: userName,
        createFromMain,
      });
      applyStatus(res.status);
      setCustomBranch('');
      onFilesChanged?.();
      onNotify?.(`Switched to branch ${res.branch}`, 'success');
    } catch (err) {
      onNotify?.(err.message, 'error');
    } finally {
      setBusyAction('');
    }
  };

  const handleSyncAction = async (action) => {
    if (busyAction) return;
    setBusyAction(`sync:${action}`);
    try {
      const res = await api.syncGit(project, { action, author: userName });
      applyStatus(res.status);
      if (res.filesChanged) onFilesChanged?.();
      onNotify?.((res.notes || []).join(' ') || `Sync (${action}) complete.`, 'success');
    } catch (err) {
      onNotify?.(err.message, 'error');
    } finally {
      setBusyAction('');
    }
  };

  const handleSaveRemote = async (clearToken = false) => {
    if (busyAction) return;
    setBusyAction('remote');
    try {
      const res = await api.configureGitRemote(project, {
        remoteUrl: remoteUrl.trim(),
        baseBranch: baseBranch.trim() || 'main',
        githubToken: clearToken ? '' : githubToken.trim(),
        clearToken,
      });
      applyStatus(res);
      setGithubToken('');
      if (res.fetchError) {
        onNotify?.(`Remote saved, but fetch failed: ${res.fetchError}`, 'info');
      } else {
        onNotify?.('GitHub remote saved & fetched!', 'success');
      }
    } catch (err) {
      onNotify?.(err.message, 'error');
    } finally {
      setBusyAction('');
    }
  };

  const handleCreatePr = async () => {
    const head = prHead || (curBranch !== base ? curBranch : '');
    if (!head || head === base) {
      onNotify?.(`Switch to or select a collaborator branch (not ${base}) to open a PR.`, 'info');
      return;
    }
    setBusyAction('create-pr');
    try {
      const res = await api.createGitPr(project, {
        headBranch: head,
        baseBranch: base,
        title: prTitle.trim() || `${userName}: Updates from ${head}`,
        description: prDesc.trim(),
        author: userName,
        pushFirst: Boolean(status?.hasRemote),
      });
      applyStatus(res.status);
      setPrTitle('');
      setPrDesc('');
      setTab('prs');
      onNotify?.(
        res.pr?.url
          ? `Opened GitHub PR #${res.pr.number}!`
          : `Opened PR #${res.pr?.number} (${head} → ${base}).`,
        'success'
      );
    } catch (err) {
      onNotify?.(err.message, 'error');
    } finally {
      setBusyAction('');
    }
  };

  const handleInspectDiff = async (pr) => {
    if (reviewingPrId === pr.id) {
      setReviewingPrId(null);
      setReviewDiff(null);
      return;
    }
    setReviewingPrId(pr.id);
    setReviewDiff(null);
    setDiffLoading(true);
    try {
      const res = await api.getGitPrDiff(project, pr.headBranch, pr.baseBranch || base);
      setReviewDiff(res);
    } catch (err) {
      onNotify?.(err.message, 'error');
    } finally {
      setDiffLoading(false);
    }
  };

  const handleMergePr = async (pr) => {
    if (busyAction) return;
    setBusyAction(`merge:${pr.id}`);
    try {
      const res = await api.mergeGitPr(project, {
        prId: pr.id,
        headBranch: pr.headBranch,
        baseBranch: pr.baseBranch || base,
        title: pr.title,
        method: mergeMethod,
        author: userName,
        isGithubPr: Boolean(pr.isGithubPr),
        githubPrNumber: pr.isGithubPr ? pr.number : null,
      });
      applyStatus(res.status);
      setReviewingPrId(null);
      setReviewDiff(null);
      onFilesChanged?.();
      onNotify?.(`Merged "${pr.headBranch}" into ${pr.baseBranch || base}!`, 'success');
    } catch (err) {
      onNotify?.(err.message, 'error');
    } finally {
      setBusyAction('');
    }
  };

  const handleClosePr = async (pr) => {
    if (busyAction) return;
    setBusyAction(`close:${pr.id}`);
    try {
      const res = await api.closeGitPr(project, {
        prId: pr.id,
        isGithubPr: Boolean(pr.isGithubPr),
        githubPrNumber: pr.isGithubPr ? pr.number : null,
      });
      applyStatus(res.status);
      onNotify?.(`Closed PR #${pr.number}.`, 'info');
    } catch (err) {
      onNotify?.(err.message, 'error');
    } finally {
      setBusyAction('');
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card"
        style={{ width: 760, maxWidth: '95vw', maxHeight: '88vh', display: 'flex', flexDirection: 'column' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <GitBranch size={17} style={{ color: 'var(--accent)' }} />
            <h2 style={{ margin: 0, fontSize: 15 }}>GitHub Branch &amp; PR Sync</h2>
            <span className="badge badge-accent mono">{curBranch}</span>
            {status?.githubRepo && (
              <a
                href={status.githubRepo.htmlUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="badge"
                style={{ textDecoration: 'none', display: 'inline-flex', alignItems: 'center', gap: 4 }}
              >
                {status.githubRepo.owner}/{status.githubRepo.repo} <ExternalLink size={10} />
              </a>
            )}
          </div>
          <button type="button" className="btn btn-ghost btn-icon" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        {/* Sub-navigation tabs */}
        <div
          style={{
            display: 'flex',
            gap: 4,
            padding: '8px 16px 0',
            borderBottom: '1px solid var(--border-subtle)',
            background: 'var(--bg-subtle)',
          }}
        >
          <button
            type="button"
            className={`btn btn-sm ${tab === 'branches' ? 'btn-primary' : 'btn-ghost'}`}
            style={{ borderBottomLeftRadius: 0, borderBottomRightRadius: 0 }}
            onClick={() => setTab('branches')}
          >
            <GitBranch size={12} /> Branches &amp; Sync ({status?.branches?.length || 1})
          </button>
          <button
            type="button"
            className={`btn btn-sm ${tab === 'prs' ? 'btn-primary' : 'btn-ghost'}`}
            style={{ borderBottomLeftRadius: 0, borderBottomRightRadius: 0 }}
            onClick={() => setTab('prs')}
          >
            <GitPullRequest size={12} /> Pull Requests ({openPrs.length} open)
          </button>
          <button
            type="button"
            className={`btn btn-sm ${tab === 'remote' ? 'btn-primary' : 'btn-ghost'}`}
            style={{ borderBottomLeftRadius: 0, borderBottomRightRadius: 0 }}
            onClick={() => setTab('remote')}
          >
            <Settings2 size={12} /> GitHub Remote {status?.hasRemote ? '✓' : ''}
          </button>
          <div style={{ flex: 1 }} />
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            disabled={loading}
            onClick={loadStatus}
            title="Refresh branch & PR status"
          >
            <RefreshCw size={12} className={loading ? 'spin' : ''} />
          </button>
        </div>

        <div className="modal-body" style={{ overflowY: 'auto', flex: 1 }}>
          {tab === 'branches' && (
            <>
              {/* Your Identity & Personal Branch */}
              <div className="ref-card">
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap', marginBottom: 8 }}>
                  <div style={{ fontWeight: 700, fontSize: 12.5 }}>
                    Your Collaborator Branch
                  </div>
                  {curBranch !== myBranchName ? (
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      disabled={Boolean(busyAction)}
                      onClick={() => handleSwitchBranch(myBranchName, true)}
                    >
                      {busyAction === `switch:${myBranchName}` ? (
                        <Loader2 size={12} className="spin" />
                      ) : (
                        <GitBranch size={12} />
                      )}
                      Switch to My Branch ({myBranchName})
                    </button>
                  ) : (
                    <span className="badge badge-success">On your personal branch</span>
                  )}
                </div>

                <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                  <div style={{ flex: '1 1 200px' }}>
                    <label className="field-label" style={{ marginBottom: 3 }}>
                      Your Name (commit author &amp; branch name)
                    </label>
                    <input
                      className="input"
                      style={{ height: 30 }}
                      value={userName}
                      onChange={(e) => setUserName(e.target.value)}
                      placeholder="e.g. Warren"
                    />
                  </div>
                  <div style={{ flex: '1 1 220px' }}>
                    <label className="field-label" style={{ marginBottom: 3 }}>
                      Or create / switch to custom branch
                    </label>
                    <div style={{ display: 'flex', gap: 5 }}>
                      <input
                        className="input mono"
                        style={{ height: 30, fontSize: 11.5 }}
                        value={customBranch}
                        onChange={(e) => setCustomBranch(e.target.value)}
                        placeholder="collab/alice or intro-edits"
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && customBranch.trim()) {
                            handleSwitchBranch(customBranch.trim(), true);
                          }
                        }}
                      />
                      <button
                        type="button"
                        className="btn btn-sm"
                        style={{ height: 30 }}
                        disabled={!customBranch.trim() || Boolean(busyAction)}
                        onClick={() => handleSwitchBranch(customBranch.trim(), true)}
                      >
                        <Plus size={12} /> Switch
                      </button>
                    </div>
                  </div>
                </div>
              </div>

              {/* Sync Action Bar */}
              <div
                className="ref-card"
                style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}
              >
                <div style={{ fontSize: 12 }}>
                  Active: <strong className="mono">{curBranch}</strong>
                  {status?.dirtyFiles?.length > 0 && (
                    <span className="badge badge-warning" style={{ marginLeft: 6 }}>
                      {status.dirtyFiles.length} unsaved change(s)
                    </span>
                  )}
                  {currentBranchInfo && !currentBranchInfo.isMain && (
                    <span className="badge" style={{ marginLeft: 6 }}>
                      ↑{currentBranchInfo.aheadOfMain} / ↓{currentBranchInfo.behindMain} vs {base}
                    </span>
                  )}
                </div>

                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    disabled={Boolean(busyAction) || !status?.hasRemote}
                    title={status?.hasRemote ? 'Commit, pull & push current branch to GitHub' : 'Connect a GitHub remote first'}
                    onClick={() => handleSyncAction('sync')}
                  >
                    {busyAction === 'sync:sync' ? <Loader2 size={12} className="spin" /> : <ArrowUpFromLine size={12} />}
                    Sync Branch
                  </button>

                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={Boolean(busyAction)}
                    title={`Merge latest ${base} into ${curBranch}`}
                    onClick={() => handleSyncAction('pull-main')}
                  >
                    {busyAction === 'sync:pull-main' ? <Loader2 size={12} className="spin" /> : <ArrowDownToLine size={12} />}
                    Update from {base}
                  </button>

                  {status?.hasRemote && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={Boolean(busyAction)}
                      onClick={() => handleSyncAction('fetch')}
                    >
                      {busyAction === 'sync:fetch' ? <Loader2 size={12} className="spin" /> : <RefreshCw size={12} />}
                      Fetch All
                    </button>
                  )}

                  {curBranch !== base && (
                    <button
                      type="button"
                      className="btn btn-sm btn-warm"
                      onClick={() => {
                        setPrHead(curBranch);
                        setTab('prs');
                      }}
                    >
                      <GitPullRequest size={12} /> Open PR → {base}
                    </button>
                  )}
                </div>
              </div>

              {!status?.hasRemote && (
                <div className="info-banner" style={{ fontSize: 11.5, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <span>
                    Local multi-branch PR mode is active. Connect a GitHub repo to sync collaborator branches across machines &amp; open real GitHub PRs.
                  </span>
                  <button type="button" className="btn btn-sm btn-primary" onClick={() => setTab('remote')}>
                    Connect GitHub
                  </button>
                </div>
              )}

              {/* All Branches List */}
              <div>
                <div className="sidebar-section-header">
                  <span>All Collaborator Branches ({status?.branches?.length || 0})</span>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {(status?.branches || []).map((b) => (
                    <div
                      key={b.name}
                      style={{
                        border: `1px solid ${b.isCurrent ? 'var(--accent)' : 'var(--border-subtle)'}`,
                        borderRadius: 7,
                        padding: '8px 10px',
                        background: b.isCurrent ? 'var(--accent-subtle, rgba(16,185,129,0.06))' : 'var(--bg-surface)',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 10,
                      }}
                    >
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          <span className="mono" style={{ fontWeight: 700, fontSize: 12 }}>
                            {b.name}
                          </span>
                          {b.isCurrent && <span className="badge badge-accent">current</span>}
                          {b.isMain && <span className="badge">protected base</span>}
                          {b.isRemoteOnly && <span className="badge badge-warning">remote</span>}
                          {!b.isMain && (b.aheadOfMain > 0 || b.behindMain > 0) && (
                            <span className="badge mono" style={{ fontSize: 10.5 }}>
                              ↑{b.aheadOfMain} ↓{b.behindMain}
                            </span>
                          )}
                        </div>
                        <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          <span className="mono">{b.lastCommitHash}</span> · {b.lastCommitAuthor}: {b.lastCommitMessage}
                        </div>
                      </div>

                      <div style={{ display: 'flex', gap: 5, flexShrink: 0 }}>
                        {!b.isCurrent && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={Boolean(busyAction)}
                            onClick={() => handleSwitchBranch(b.name, false)}
                          >
                            {busyAction === `switch:${b.name}` ? <Loader2 size={11} className="spin" /> : 'Switch'}
                          </button>
                        )}
                        {!b.isMain && b.aheadOfMain > 0 && (
                          <button
                            type="button"
                            className="btn btn-sm btn-soft"
                            onClick={() => {
                              setPrHead(b.name);
                              setTab('prs');
                            }}
                          >
                            PR → {base}
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </>
          )}

          {tab === 'prs' && (
            <>
              {/* Create PR to main */}
              <div className="ref-card">
                <div style={{ fontWeight: 700, fontSize: 12.5, marginBottom: 8, display: 'flex', alignItems: 'center', gap: 6 }}>
                  <GitPullRequest size={14} style={{ color: 'var(--accent)' }} />
                  Open Pull Request to <code className="mono">{base}</code>
                </div>

                <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 8 }}>
                  <span style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>From branch:</span>
                  <select
                    className="project-select mono"
                    style={{ height: 28, fontSize: 11.5 }}
                    value={prHead}
                    onChange={(e) => setPrHead(e.target.value)}
                  >
                    <option value="">-- pick collaborator branch --</option>
                    {(status?.branches || [])
                      .filter((b) => !b.isMain)
                      .map((b) => (
                        <option key={b.name} value={b.name}>
                          {b.name} (↑{b.aheadOfMain} commits)
                        </option>
                      ))}
                  </select>
                  <span className="mono" style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                    → <strong>{base}</strong>
                  </span>
                </div>

                <input
                  className="input"
                  style={{ marginBottom: 6 }}
                  placeholder={`PR Title (e.g. ${userName}: Revise Section III proofs)`}
                  value={prTitle}
                  onChange={(e) => setPrTitle(e.target.value)}
                />
                <textarea
                  className="input"
                  rows={2}
                  style={{ marginBottom: 8, resize: 'vertical' }}
                  placeholder="Optional summary of changes for reviewers..."
                  value={prDesc}
                  onChange={(e) => setPrDesc(e.target.value)}
                />
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                  <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                    {status?.githubRepo && status?.hasGithubAuth
                      ? `Will push branch & create a real GitHub PR on ${status.githubRepo.owner}/${status.githubRepo.repo}.`
                      : 'Will open an in-app PR with full diff preview & 1-click merge into main.'}
                  </span>
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    disabled={!prHead || prHead === base || Boolean(busyAction)}
                    onClick={handleCreatePr}
                  >
                    {busyAction === 'create-pr' ? <Loader2 size={12} className="spin" /> : <GitPullRequest size={12} />}
                    Create Pull Request
                  </button>
                </div>
              </div>

              {/* Open PRs */}
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
                <div className="sidebar-section-header" style={{ margin: 0 }}>
                  Open Pull Requests ({openPrs.length})
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11 }}>
                  <span style={{ color: 'var(--text-muted)' }}>Merge style:</span>
                  <select
                    className="project-select"
                    style={{ height: 24, fontSize: 11 }}
                    value={mergeMethod}
                    onChange={(e) => setMergeMethod(e.target.value)}
                  >
                    <option value="merge">Merge commit</option>
                    <option value="squash">Squash &amp; merge</option>
                  </select>
                </div>
              </div>

              {openPrs.length === 0 ? (
                <div style={{ fontSize: 12, color: 'var(--text-muted)', padding: '10px 4px' }}>
                  No open pull requests yet. Switch to your personal branch, edit your `.tex` files, and open a PR into <code>{base}</code>.
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {openPrs.map((pr) => (
                    <div
                      key={pr.id}
                      style={{
                        border: '1px solid var(--border-subtle)',
                        borderRadius: 8,
                        padding: 10,
                        background: 'var(--bg-surface)',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                        <div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                            <strong style={{ fontSize: 13 }}>
                              #{pr.number} {pr.title}
                            </strong>
                            {pr.isGithubPr && <span className="badge badge-accent">GitHub PR</span>}
                            {pr.mergeable === true && (
                              <span className="badge badge-success" style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                                <CheckCircle2 size={10} /> Clean merge
                              </span>
                            )}
                            {pr.mergeable === false && (
                              <span className="badge badge-warning" style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                                <AlertTriangle size={10} /> Conflicts ({(pr.conflicts || []).length})
                              </span>
                            )}
                          </div>
                          <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginTop: 3 }}>
                            <code className="mono">{pr.headBranch}</code> → <code className="mono">{pr.baseBranch}</code> · by{' '}
                            <strong>{pr.author}</strong>
                            {typeof pr.commitsAhead === 'number' ? ` · ${pr.commitsAhead} commit(s)` : ''}
                          </div>
                          {pr.description && (
                            <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 4 }}>
                              {pr.description}
                            </div>
                          )}
                        </div>

                        <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => handleInspectDiff(pr)}
                          >
                            <Eye size={11} /> {reviewingPrId === pr.id ? 'Hide Diff' : 'Review Diff'}
                          </button>

                          {pr.url && (
                            <a
                              href={pr.url}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="btn btn-sm"
                              style={{ textDecoration: 'none' }}
                            >
                              <ExternalLink size={11} /> GitHub
                            </a>
                          )}

                          <button
                            type="button"
                            className="btn btn-sm btn-primary"
                            disabled={Boolean(busyAction) || pr.mergeable === false}
                            onClick={() => handleMergePr(pr)}
                          >
                            {busyAction === `merge:${pr.id}` ? (
                              <Loader2 size={11} className="spin" />
                            ) : (
                              <GitMerge size={11} />
                            )}
                            Merge to {pr.baseBranch}
                          </button>

                          <button
                            type="button"
                            className="btn btn-sm btn-ghost"
                            disabled={Boolean(busyAction)}
                            title="Close PR without merging"
                            onClick={() => handleClosePr(pr)}
                          >
                            <XCircle size={12} />
                          </button>
                        </div>
                      </div>

                      {/* Inline PR Diff Review */}
                      {reviewingPrId === pr.id && (
                        <div
                          style={{
                            marginTop: 10,
                            paddingTop: 10,
                            borderTop: '1px solid var(--border-subtle)',
                          }}
                        >
                          {diffLoading ? (
                            <div style={{ fontSize: 11.5, color: 'var(--text-muted)', display: 'flex', alignItems: 'center', gap: 6 }}>
                              <Loader2 size={12} className="spin" /> Loading PR diff...
                            </div>
                          ) : reviewDiff ? (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                              {reviewDiff.conflicts?.length > 0 && (
                                <div className="warning-banner" style={{ fontSize: 11.5 }}>
                                  Conflicting files: {reviewDiff.conflicts.join(', ')}. Switch to <code>{pr.headBranch}</code> and click <strong>Update from {base}</strong>.
                                </div>
                              )}
                              {reviewDiff.commits?.length > 0 && (
                                <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                                  <strong>Commits ({reviewDiff.commits.length}):</strong>
                                  {reviewDiff.commits.slice(0, 8).map((c) => (
                                    <div key={c.hash} style={{ marginTop: 2 }}>
                                      <code className="mono">{c.shortHash}</code> {c.message}{' '}
                                      <span style={{ color: 'var(--text-muted)' }}>({c.author})</span>
                                    </div>
                                  ))}
                                </div>
                              )}
                              {(reviewDiff.files || []).length === 0 ? (
                                <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>No file diffs to display.</div>
                              ) : (
                                reviewDiff.files.map((f) => (
                                  <div
                                    key={f.path}
                                    style={{
                                      border: '1px solid var(--border-subtle)',
                                      borderRadius: 6,
                                      overflow: 'hidden',
                                    }}
                                  >
                                    <div
                                      className="mono"
                                      style={{
                                        padding: '4px 8px',
                                        fontSize: 11,
                                        fontWeight: 700,
                                        background: 'var(--bg-subtle)',
                                        display: 'flex',
                                        justifyContent: 'space-between',
                                      }}
                                    >
                                      <span>{f.path}</span>
                                      <span>
                                        <span style={{ color: 'var(--success, #059669)' }}>+{f.additions}</span>{' '}
                                        <span style={{ color: 'var(--danger, #dc2626)' }}>-{f.deletions}</span>
                                      </span>
                                    </div>
                                    {f.binary ? (
                                      <div style={{ padding: 8, fontSize: 11, color: 'var(--text-muted)' }}>Binary file changed.</div>
                                    ) : (
                                      <div style={{ maxHeight: 240, overflowY: 'auto', padding: '4px 0' }}>
                                        {renderDiffLines(f.patch)}
                                      </div>
                                    )}
                                  </div>
                                ))
                              )}
                            </div>
                          ) : null}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}

              {pastPrs.length > 0 && (
                <div style={{ marginTop: 12 }}>
                  <div className="sidebar-section-header">Merged &amp; Closed PRs ({pastPrs.length})</div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                    {pastPrs.slice(0, 10).map((pr) => (
                      <div
                        key={pr.id}
                        style={{
                          padding: '6px 9px',
                          borderRadius: 6,
                          border: '1px solid var(--border-subtle)',
                          fontSize: 11.5,
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          opacity: 0.82,
                        }}
                      >
                        <span>
                          <strong>#{pr.number}</strong> {pr.title} (<code className="mono">{pr.headBranch}</code> → <code className="mono">{pr.baseBranch}</code>)
                        </span>
                        <span className={`badge ${pr.state === 'merged' ? 'badge-success' : ''}`}>
                          {pr.state}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}

          {tab === 'remote' && (
            <>
              <div className="ref-card">
                <div style={{ fontWeight: 700, fontSize: 12.5, marginBottom: 8 }}>
                  Connect GitHub Repository for This Project
                </div>

                <label className="field-label">GitHub Repository URL (HTTPS or SSH)</label>
                <input
                  className="input mono"
                  style={{ marginBottom: 8, fontSize: 12 }}
                  value={remoteUrl}
                  onChange={(e) => setRemoteUrl(e.target.value)}
                  placeholder="https://github.com/your-org/your-paper.git"
                />

                <div style={{ display: 'flex', gap: 8, marginBottom: 8 }}>
                  <div style={{ flex: '0 0 140px' }}>
                    <label className="field-label">Base Branch</label>
                    <input
                      className="input mono"
                      value={baseBranch}
                      onChange={(e) => setBaseBranch(e.target.value)}
                      placeholder="main"
                    />
                  </div>
                  <div style={{ flex: 1 }}>
                    <label className="field-label">
                      GitHub Token (Optional — auto-uses <code>gh</code> CLI if signed in)
                    </label>
                    <input
                      type="password"
                      className="input mono"
                      value={githubToken}
                      onChange={(e) => setGithubToken(e.target.value)}
                      placeholder={
                        status?.githubAuthSource === 'gh-cli'
                          ? 'Detected active gh CLI auth (no token needed)'
                          : status?.githubAuthSource === 'pat'
                            ? 'Saved token active (paste new token to replace)'
                            : 'ghp_... (needed only for private HTTPS push & GitHub PR API)'
                      }
                    />
                  </div>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                  <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                    Auth status:{' '}
                    <strong>
                      {status?.githubAuthSource === 'gh-cli'
                        ? 'GitHub CLI (gh) active'
                        : status?.githubAuthSource === 'pat'
                          ? 'Personal Access Token saved (gitignored)'
                          : status?.githubAuthSource === 'env'
                            ? 'GITHUB_TOKEN env active'
                            : 'Local git credentials / none'}
                    </strong>
                  </div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    {status?.githubAuthSource === 'pat' && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={Boolean(busyAction)}
                        onClick={() => handleSaveRemote(true)}
                      >
                        Clear Token
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      disabled={Boolean(busyAction)}
                      onClick={() => handleSaveRemote(false)}
                    >
                      {busyAction === 'remote' ? <Loader2 size={12} className="spin" /> : null}
                      Save &amp; Fetch Remote
                    </button>
                  </div>
                </div>
              </div>

              <div className="info-banner" style={{ fontSize: 11.5, lineHeight: 1.55 }}>
                <strong>Collaborator Workflow (Each Person = Own Branch → PR to {base}):</strong>
                <ol style={{ margin: '6px 0 0 18px', padding: 0 }}>
                  <li>Connect a shared private GitHub repo above (tokens &amp; reference PDFs are automatically excluded).</li>
                  <li>Each co-author clicks <strong>Switch to My Branch</strong> (e.g. <code>collab/alice</code>, <code>collab/bob</code>) and edits freely without overwriting anyone.</li>
                  <li>Click <strong>Sync Branch</strong> to push, then <strong>Open PR → {base}</strong> so teammates can inspect the exact LaTeX diff and click <strong>Merge to {base}</strong>.</li>
                </ol>
              </div>
            </>
          )}
        </div>

        <div className="modal-footer">
          <button type="button" className="btn btn-primary" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
