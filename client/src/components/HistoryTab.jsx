import React, { useEffect, useState } from 'react';
import {
  Tag,
  RotateCcw,
  Download,
  RefreshCw,
  Clock,
  FileDiff,
  Plus,
} from 'lucide-react';
import { api } from '../utils/api';

function formatRelTime(iso) {
  try {
    const d = new Date(iso);
    return d.toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

export default function HistoryTab({
  project,
  refreshTrigger = 0,
  authorName = 'Local Author',
  inOutlineMode = false,
  onOutlineRestore = null,
  onRestored,
  onNotify,
}) {
  const [commits, setCommits] = useState([]);
  const [selectedHash, setSelectedHash] = useState(null);
  const [diffData, setDiffData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [diffLoading, setDiffLoading] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [checkpointLabel, setCheckpointLabel] = useState('');
  const [editingLabelHash, setEditingLabelHash] = useState(null);
  const [labelDraft, setLabelDraft] = useState('');

  const loadCommits = async () => {
    setLoading(true);
    try {
      const res = await api.getHistory(project);
      const list = res.commits || [];
      setCommits(list);
      if (list.length > 0 && (!selectedHash || !list.some((c) => c.hash === selectedHash))) {
        setSelectedHash(list[0].hash);
      }
    } catch (err) {
      onNotify?.(err.message, 'error');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadCommits();
  }, [project, refreshTrigger]);

  useEffect(() => {
    if (!selectedHash) {
      setDiffData(null);
      return;
    }
    setDiffLoading(true);
    api
      .getCommitDiff(project, selectedHash)
      .then((d) => setDiffData(d))
      .catch((err) => onNotify?.(err.message, 'error'))
      .finally(() => setDiffLoading(false));
  }, [project, selectedHash]);

  const handleCreateCheckpoint = async () => {
    const label = checkpointLabel.trim();
    if (!label) return;
    try {
      await api.createCheckpoint(project, { label, message: `Milestone: ${label}`, author: authorName });
      setCheckpointLabel('');
      onNotify?.(`Saved labeled version "${label}".`, 'success');
      loadCommits();
    } catch (err) {
      onNotify?.(err.message, 'error');
    }
  };

  const handleSaveLabel = async (hash) => {
    try {
      await api.labelVersion(project, hash, labelDraft);
      setEditingLabelHash(null);
      setLabelDraft('');
      loadCommits();
    } catch (err) {
      onNotify?.(err.message, 'error');
    }
  };

  const handleRestore = async (hash, filePath = null) => {
    if (restoring) return;
    const targetText = filePath ? `file "${filePath}"` : 'entire project';

    if (inOutlineMode && onOutlineRestore) {
      const ok = window.confirm(
        `Warning — Restoring ${targetText} to version ${hash.slice(0, 7)} in Organize Mode:\n\n` +
          `1. Your current outline block order will be saved to History first (without AI rewrite).\n` +
          `2. Organize Mode will switch back to the parsed outline for version ${hash.slice(0, 7)}.\n\n` +
          `Continue restoring?`
      );
      if (!ok) return;
      setRestoring(true);
      try {
        await onOutlineRestore(hash, filePath);
        loadCommits();
      } catch (err) {
        onNotify?.(err.message, 'error');
      } finally {
        setRestoring(false);
      }
      return;
    }

    if (!window.confirm(`Restore ${targetText} to version ${hash.slice(0, 7)}? (Current state is preserved in history.)`)) {
      return;
    }
    setRestoring(true);
    try {
      await api.restoreVersion(project, hash, filePath, authorName);
      onNotify?.(`Restored ${targetText} to ${hash.slice(0, 7)}.`, 'success');
      onRestored?.();
      loadCommits();
    } catch (err) {
      onNotify?.(err.message, 'error');
    } finally {
      setRestoring(false);
    }
  };

  const selectedCommit = commits.find((c) => c.hash === selectedHash) || null;

  return (
    <div className="history-tab">
      <div className="history-timeline">
        <div style={{ padding: 10, borderBottom: '1px solid var(--border-subtle)', background: 'var(--bg-surface)' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
            <strong style={{ fontSize: 12.5, display: 'flex', alignItems: 'center', gap: 5 }}>
              <Clock size={13} style={{ color: 'var(--accent)' }} /> Overleaf-Style History
            </strong>
            <button type="button" className="btn btn-sm btn-icon" title="Refresh history" onClick={loadCommits}>
              <RefreshCw size={12} />
            </button>
          </div>

          {inOutlineMode && (
            <div className="warning-banner" style={{ fontSize: 10.5, padding: '6px 8px', marginBottom: 8, lineHeight: 1.35 }}>
              <strong>Organize Mode Restore:</strong> Restoring saves your current block order to History (no rewrite)
              and loads the parsed outline for that version.
              {restoring ? ' Restoring & syncing outline...' : ''}
            </div>
          )}

          <div style={{ display: 'flex', gap: 4, marginBottom: 8 }}>
            <input
              className="input"
              style={{ height: 27, fontSize: 11.5 }}
              placeholder="Label current version (e.g. Draft v2)..."
              value={checkpointLabel}
              onChange={(e) => setCheckpointLabel(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && handleCreateCheckpoint()}
            />
            <button
              type="button"
              className="btn btn-sm btn-primary"
              style={{ height: 27 }}
              disabled={!checkpointLabel.trim()}
              onClick={handleCreateCheckpoint}
              title="Save a named milestone version"
            >
              <Plus size={12} /> Label
            </button>
          </div>

          <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
            <a
              className="btn btn-sm"
              href={api.exportHistoryUrl(project, 'json')}
              download="edit-history.json"
              style={{ textDecoration: 'none', flex: 1 }}
              title="Export complete edit history & diffs as JSON"
            >
              <Download size={11} /> JSON
            </a>
            <a
              className="btn btn-sm"
              href={api.exportHistoryUrl(project, 'markdown')}
              download="edit-history.md"
              style={{ textDecoration: 'none', flex: 1 }}
              title="Export human-readable Markdown revision report"
            >
              <Download size={11} /> Markdown
            </a>
            <a
              className="btn btn-sm"
              href={api.exportHistoryUrl(project, 'bundle')}
              download="edit-history.bundle"
              style={{ textDecoration: 'none', flex: 1 }}
              title="Export portable Git history bundle"
            >
              <Download size={11} /> Git
            </a>
          </div>
        </div>

        <div className="history-list">
          {loading && <div style={{ padding: 12, color: 'var(--text-muted)' }}>Loading revisions...</div>}
          {!loading && commits.length === 0 && (
            <div style={{ padding: 12, color: 'var(--text-muted)' }}>No revisions recorded yet.</div>
          )}
          {commits.map((c) => (
            <div
              key={c.hash}
              className={`history-item ${selectedHash === c.hash ? 'active' : ''}`}
              onClick={() => setSelectedHash(c.hash)}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 4, marginBottom: 4 }}>
                <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>{formatRelTime(c.date)}</span>
                <span className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                  {c.shortHash}
                </span>
              </div>

              {c.label && (
                <div style={{ marginBottom: 4 }}>
                  <span className="badge badge-accent">
                    <Tag size={10} /> {c.label}
                  </span>
                </div>
              )}

              <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4, lineHeight: 1.35 }}>{c.message}</div>

              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 11 }}>
                <span style={{ color: 'var(--text-secondary)' }}>{c.author}</span>
                <span>
                  <span style={{ color: 'var(--success)', marginRight: 5 }}>+{c.additions}</span>
                  <span style={{ color: 'var(--danger)' }}>-{c.deletions}</span>
                </span>
              </div>
            </div>
          ))}
        </div>
      </div>

      <div className="history-diff-pane">
        {selectedCommit ? (
          <>
            <div className="compile-toolbar">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <FileDiff size={14} style={{ color: 'var(--accent)' }} />
                <strong>{selectedCommit.message}</strong>
                <span className="badge">{selectedCommit.author}</span>
                <span className="badge">{selectedCommit.source}</span>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                {editingLabelHash === selectedCommit.hash ? (
                  <div style={{ display: 'flex', gap: 4 }}>
                    <input
                      className="input"
                      style={{ height: 26, width: 150, fontSize: 11.5 }}
                      placeholder="Version label..."
                      value={labelDraft}
                      onChange={(e) => setLabelDraft(e.target.value)}
                      onKeyDown={(e) => e.key === 'Enter' && handleSaveLabel(selectedCommit.hash)}
                    />
                    <button type="button" className="btn btn-sm btn-primary" onClick={() => handleSaveLabel(selectedCommit.hash)}>
                      Save
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => {
                      setEditingLabelHash(selectedCommit.hash);
                      setLabelDraft(selectedCommit.label || '');
                    }}
                  >
                    <Tag size={11} /> {selectedCommit.label ? 'Edit Label' : 'Add Label'}
                  </button>
                )}

                <button
                  type="button"
                  className="btn btn-sm btn-warm"
                  onClick={() => handleRestore(selectedCommit.hash)}
                >
                  <RotateCcw size={11} /> Restore Project to Version
                </button>
              </div>
            </div>

            <div className="history-diff-scroll">
              {diffLoading && <div style={{ color: 'var(--text-muted)' }}>Computing diff...</div>}
              {!diffLoading && diffData?.files?.length === 0 && (
                <div style={{ color: 'var(--text-muted)' }}>No text file changes in this checkpoint.</div>
              )}
              {!diffLoading &&
                (diffData?.files || []).map((f) => (
                  <div key={f.path}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <span className="mono" style={{ fontWeight: 600, fontSize: 12 }}>
                          {f.path}
                        </span>
                        <span className="badge">{f.status}</span>
                      </div>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => handleRestore(selectedCommit.hash, f.path)}
                      >
                        <RotateCcw size={11} /> Restore This File
                      </button>
                    </div>

                    {f.binary ? (
                      <div className="info-banner">Binary file ({f.path}) updated in this revision.</div>
                    ) : (
                      <div className="diff-box">
                        {(f.patch || '')
                          .split('\n')
                          .slice(4)
                          .map((line, idx) => {
                            let cls = '';
                            if (line.startsWith('@@')) cls = 'meta';
                            else if (line.startsWith('+')) cls = 'add';
                            else if (line.startsWith('-')) cls = 'del';
                            return (
                              <div key={idx} className={`diff-line ${cls}`}>
                                {line}
                              </div>
                            );
                          })}
                      </div>
                    )}
                  </div>
                ))}
            </div>
          </>
        ) : (
          <div style={{ flex: 1, display: 'grid', placeItems: 'center', color: 'var(--text-muted)' }}>
            Select a version from the timeline to inspect diffs or restore.
          </div>
        )}
      </div>
    </div>
  );
}
