import React, { useState, useEffect } from 'react';
import {
  SpellCheck,
  X,
  Check,
  CheckCheck,
  Loader2,
  Copy,
  ExternalLink,
  RefreshCw,
  Undo2,
  History,
} from 'lucide-react';
import { api } from '../utils/api';

export default function GrammarPanel({
  targetFile,
  loading,
  scanResult,
  autoAppliedInfo,
  handoffPrompt,
  onClose,
  onRescan,
  onJumpToLine,
  onApplyIssue,
  onApplyAllIssues,
  onRevertAutoScan,
  onOpenHistory,
  onLoadHandoffResult,
  onNotify,
}) {
  const [pasteBox, setPasteBox] = useState('');
  const [appliedIds, setAppliedIds] = useState(new Set());

  useEffect(() => {
    if (autoAppliedInfo?.appliedIds) {
      setAppliedIds(new Set(autoAppliedInfo.appliedIds));
    } else {
      setAppliedIds(new Set());
    }
  }, [autoAppliedInfo, scanResult]);

  const issues = scanResult?.issues || [];
  const remainingIssues = issues.filter((i) => !appliedIds.has(i.id));

  const handleParsePaste = async () => {
    try {
      const { parsed } = await api.parseHandoff(pasteBox);
      onLoadHandoffResult?.(parsed);
      setPasteBox('');
    } catch (err) {
      onNotify?.(`Could not parse JSON from Gemini reply: ${err.message}`, 'error');
    }
  };

  return (
    <aside className="grammar-panel">
      <div className="compile-toolbar" style={{ padding: '8px 10px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <SpellCheck size={15} style={{ color: 'var(--accent)' }} />
          <strong>Grammar Scan</strong>
          <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
            {targetFile}
          </span>
        </div>
        <div style={{ display: 'flex', gap: 4 }}>
          <button type="button" className="btn btn-sm btn-icon" title="Rescan & auto-apply to whole .tex file" onClick={onRescan}>
            <RefreshCw size={12} />
          </button>
          <button type="button" className="btn btn-sm btn-icon" title="Close panel" onClick={onClose}>
            <X size={13} />
          </button>
        </div>
      </div>

      <div style={{ flex: 1, overflowY: 'auto', padding: 10 }}>
        {loading && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: 16, color: 'var(--text-secondary)' }}>
            <Loader2 size={15} className="spin" /> Scanning full LaTeX document, applying fixes, and creating a new version...
          </div>
        )}

        {!loading && handoffPrompt && (
          <div className="info-banner" style={{ marginBottom: 10 }}>
            <div style={{ fontWeight: 600, marginBottom: 6 }}>Gemini Web Grammar Scan Prompt Ready</div>
            <button
              type="button"
              className="btn btn-sm btn-primary"
              style={{ width: '100%', marginBottom: 8 }}
              onClick={() => {
                navigator.clipboard.writeText(handoffPrompt);
                window.open('https://gemini.google.com/app', '_blank', 'noopener,noreferrer');
                onNotify?.('Grammar scan prompt copied & Gemini Web opened!', 'success');
              }}
            >
              <Copy size={11} /> Copy Prompt & Open Gemini Web <ExternalLink size={11} />
            </button>
            <textarea
              className="textarea"
              rows={5}
              placeholder="Paste Gemini Web's JSON grammar scan response here..."
              value={pasteBox}
              onChange={(e) => setPasteBox(e.target.value)}
            />
            <button
              type="button"
              className="btn btn-sm btn-primary"
              style={{ width: '100%', marginTop: 6 }}
              disabled={!pasteBox.trim()}
              onClick={handleParsePaste}
            >
              Load & Auto-Apply Grammar Report
            </button>
          </div>
        )}

        {!loading && scanResult && (
          <>
            {autoAppliedInfo && autoAppliedInfo.count > 0 && (
              <div className="info-banner" style={{ marginBottom: 10 }}>
                <div style={{ fontWeight: 700, fontSize: 12, marginBottom: 4 }}>
                  Auto-applied {autoAppliedInfo.count} fix(es) & saved new version in History
                </div>
                <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginBottom: 8 }}>
                  Version label: <code className="mono">{autoAppliedInfo.versionLabel}</code>
                </div>
                <div style={{ display: 'flex', gap: 6 }}>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => onRevertAutoScan?.()}
                  >
                    <Undo2 size={11} /> Revert to Pre-Scan
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-soft"
                    onClick={() => onOpenHistory?.()}
                  >
                    <History size={11} /> View Diff in History
                  </button>
                </div>
              </div>
            )}

            <div className="ref-card" style={{ marginBottom: 10 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 }}>
                <strong>Writing Quality Score</strong>
                <span className="badge badge-accent">{scanResult.score ?? '—'}/100</span>
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{scanResult.summary}</div>
            </div>

            {remainingIssues.length > 0 && (
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                <span style={{ fontSize: 11.5, fontWeight: 600 }}>
                  {remainingIssues.length} remaining suggestion(s)
                </span>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={() => {
                    onApplyAllIssues?.(remainingIssues);
                    setAppliedIds(new Set(issues.map((i) => i.id)));
                  }}
                >
                  <CheckCheck size={12} /> Apply Remaining
                </button>
              </div>
            )}

            {issues.length === 0 && (
              <div className="info-banner">No grammar or academic typography issues found!</div>
            )}

            {issues.map((issue) => {
              const applied = appliedIds.has(issue.id);
              return (
                <div key={issue.id} className="grammar-issue-card" style={{ opacity: applied ? 0.72 : 1 }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 5 }}>
                    <span
                      className={`badge ${
                        issue.severity === 'error'
                          ? 'badge-danger'
                          : issue.severity === 'warning'
                            ? 'badge-warning'
                            : 'badge-info'
                      }`}
                    >
                      {issue.category}
                    </span>
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost mono"
                      onClick={() => onJumpToLine?.(targetFile, issue.line)}
                    >
                      Line {issue.line}
                    </button>
                  </div>

                  <div className="diff-box" style={{ marginBottom: 6 }}>
                    <div className="diff-line del">- {issue.original}</div>
                    <div className="diff-line add">+ {issue.replacement}</div>
                  </div>

                  <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginBottom: 7 }}>
                    {issue.explanation}
                  </div>

                  <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                    {applied ? (
                      <span className="badge badge-success">Auto-Applied</span>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        onClick={() => {
                          const ok = onApplyIssue?.(issue);
                          if (ok) {
                            setAppliedIds((prev) => new Set([...prev, issue.id]));
                          }
                        }}
                      >
                        <Check size={11} /> Apply Fix
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </>
        )}
      </div>
    </aside>
  );
}
