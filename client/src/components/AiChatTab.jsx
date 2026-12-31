import React, { useEffect, useState } from 'react';
import { Sparkles, Send, Loader2, Copy, ExternalLink, X, Image as ImageIcon, RotateCcw, Link2 } from 'lucide-react';
import { api } from '../utils/api';

function formatSavedBytes(charsSaved = 0, pdfBytesSaved = 0) {
  const totalBytes = (charsSaved || 0) + (pdfBytesSaved || 0);
  if (totalBytes >= 1024 * 1024) return `${(totalBytes / (1024 * 1024)).toFixed(1)} MB`;
  if (totalBytes >= 1024) return `${Math.round(totalBytes / 1024)} KB`;
  if (totalBytes > 0) return `${totalBytes} B`;
  return '';
}

const WELCOME_MSG = {
  role: 'assistant',
  text: 'Gemini Multi-Tab Assistant ready. Same project reuses one persistent Gemini chat window across tools & model switches, automatically skipping unchanged open tabs and already-uploaded PDFs.',
};

export default function AiChatTab({
  project,
  openTabsSummary,
  aiSettings,
  aiAttachments = [],
  onRemoveAttachment,
  onClearAttachments,
  onUpdateModelEffort,
  collectOpenTabs,
  onNotify,
}) {
  const [messages, setMessages] = useState([WELCOME_MSG]);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [handoffPrompt, setHandoffPrompt] = useState('');
  const [sessionState, setSessionState] = useState(null);

  const isPi = aiSettings?.provider !== 'gemini-api';
  const currentModel = isPi
    ? (aiSettings?.piModel || 'gemini-app/gemini-neon').replace(/^gemini-app\//, '')
    : aiSettings?.apiModel || 'gemini-helium';
  const currentEffort = aiSettings?.reasoningEffort || 'medium';

  const refreshSession = async (proj = project) => {
    if (!proj) return;
    try {
      const res = await api.getAiSession(proj);
      setSessionState(res?.sessions?.main || null);
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    setMessages([WELCOME_MSG]);
    setHandoffPrompt('');
    refreshSession(project);
  }, [project]);

  const handleResetChatWindow = async () => {
    if (resetting || loading) return;
    setResetting(true);
    try {
      const res = await api.resetAiSession(project, 'main');
      setSessionState(res?.sessions?.main || null);
      setMessages([WELCOME_MSG]);
      setHandoffPrompt('');
      onNotify?.('Started a fresh Gemini chat window for this project.', 'info');
    } catch (err) {
      onNotify?.(err.message, 'error');
    } finally {
      setResetting(false);
    }
  };

  const sendMessage = async () => {
    const text = input.trim();
    if ((!text && aiAttachments.length === 0) || loading) return;
    const effectiveText = text || 'Please analyze the attached PDF selection(s).';
    const sentAttachments = [...aiAttachments];
    const nextHistory = [
      ...messages,
      { role: 'user', text: effectiveText, attachments: sentAttachments },
    ];
    setMessages(nextHistory);
    setInput('');
    setLoading(true);
    setHandoffPrompt('');

    try {
      const res = await api.chatWithContext(project, {
        openTabs: collectOpenTabs(),
        message: effectiveText,
        history: nextHistory.map((m) => ({ role: m.role, text: m.text })),
        attachments: sentAttachments.map((a) => ({ label: a.label, dataUrl: a.dataUrl })),
        model: currentModel,
        effort: currentEffort,
      });

      if (sentAttachments.length > 0) onClearAttachments?.();
      refreshSession(project);

      if (res.handoff) {
        setHandoffPrompt(res.readyPrompt);
        setMessages((prev) => [
          ...prev,
          {
            role: 'assistant',
            text: `Manual Web Handoff mode is active (${res.contextSummary?.length || 0} open tabs packed, ~${res.estimatedTokens} tokens). Click "Copy Prompt & Open Gemini Web" below, or switch to Gemini Web Direct in AI Settings.`,
          },
        ]);
      } else {
        const si = res.sessionInfo;
        const savedStr = si ? formatSavedBytes(si.charsSaved, si.pdfBytesSaved) : '';
        const reuseParts = [];
        if (si?.reusedChatWindow) {
          reuseParts.push(`Same chat #${si.turnCount}`);
          if (si.modelSwitched) reuseParts.push('model switched in-window');
          if (savedStr) {
            const pdfNote = si.unchangedPdfsSkipped > 0 ? `, ${si.unchangedPdfsSkipped} PDF skipped` : '';
            reuseParts.push(`saved ${savedStr}${pdfNote}`);
          }
        } else if (si?.conversationIdShort) {
          reuseParts.push(`Chat #1 (${si.conversationIdShort})`);
        }
        setMessages((prev) => [
          ...prev,
          {
            role: 'assistant',
            text: res.reply || '(empty response)',
            meta: [
              res.model,
              res.effort ? `effort: ${res.effort}` : '',
              ...reuseParts,
            ]
              .filter(Boolean)
              .join(' · '),
          },
        ]);
      }
    } catch (err) {
      setMessages((prev) => [...prev, { role: 'assistant', text: `Error: ${err.message}` }]);
      onNotify?.(err.message, 'error');
    } finally {
      setLoading(false);
    }
  };

  const totalSavedLabel = sessionState
    ? formatSavedBytes(sessionState.totalCharsSaved, sessionState.totalPdfBytesSaved)
    : '';
  const sessionTooltip = sessionState?.active
    ? `Active Gemini chat window: ${sessionState.conversationId}\nTurns: ${sessionState.turnCount}\nModels used in this window: ${(sessionState.modelsUsed || []).join(', ')}\nCached in window: ${sessionState.cachedTabsCount} text tab(s), ${sessionState.cachedPdfsCount} native PDF(s)${
        totalSavedLabel ? `\nTotal repeat context skipped: ${totalSavedLabel}` : ''
      }`
    : 'Will open one persistent Gemini chat window for this project on the next AI call.';

  return (
    <div className="compile-tab">
      <div className="compile-toolbar" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <Sparkles size={14} style={{ color: 'var(--accent)' }} />
          <strong>Gemini Chat</strong>
          <span className="badge badge-accent">{openTabsSummary.length} tabs</span>
          {sessionState?.active && (
            <span
              className="badge"
              title={sessionTooltip}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                background: 'var(--accent-subtle, rgba(16,185,129,0.12))',
                color: 'var(--accent)',
                border: '1px solid var(--accent-border, rgba(16,185,129,0.28))',
                cursor: 'help',
              }}
            >
              <Link2 size={10} />
              Same Chat · #{sessionState.turnCount}
              {totalSavedLabel ? ` · -${totalSavedLabel}` : ''}
            </span>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
          <select
            className="project-select mono"
            style={{ height: 24, fontSize: 11, padding: '0 6px' }}
            title="Select Gemini Model (switches model inside the SAME chat window)"
            value={currentModel}
            onChange={(e) => onUpdateModelEffort?.({ model: e.target.value })}
          >
            {isPi ? (
              <>
                <option value="gemini-neon">Neon</option>
                <option value="gemini-helium">Helium (Fast)</option>
                <option value="gemini-carbon">Carbon (Ultra)</option>
                <option value="gemini-auto">Auto</option>
              </>
            ) : (
              <>
                <option value="gemini-helium">Helium</option>
                <option value="gemini-4-neon">4-Neon</option>
                <option value="gemini-4-carbon">4-Carbon</option>
              </>
            )}
          </select>

          <select
            className="project-select mono"
            style={{ height: 24, fontSize: 11, padding: '0 6px' }}
            title="Select Thinking Effort"
            value={currentEffort}
            disabled={isPi && currentModel === 'gemini-auto'}
            onChange={(e) => onUpdateModelEffort?.({ effort: e.target.value })}
          >
            <option value="none">Effort: Off</option>
            <option value="minimal">Effort: Min</option>
            <option value="low">Effort: Low</option>
            <option value="medium">Effort: Med</option>
            <option value="high">Effort: High</option>
          </select>

          <button
            type="button"
            className="btn btn-sm"
            style={{ height: 24, padding: '0 7px', fontSize: 11 }}
            title="Start a fresh Gemini chat window for this project (clears cached tab memory)"
            disabled={resetting || loading}
            onClick={handleResetChatWindow}
          >
            {resetting ? <Loader2 size={11} className="spin" /> : <RotateCcw size={11} />} New Chat
          </button>
        </div>
      </div>

      <div style={{ flex: 1, overflowY: 'auto', padding: 12, display: 'flex', flexDirection: 'column', gap: 10 }}>
        {messages.map((m, i) => (
          <div
            key={i}
            style={{
              alignSelf: m.role === 'user' ? 'flex-end' : 'flex-start',
              maxWidth: '90%',
              padding: '9px 12px',
              borderRadius: 'var(--radius-md)',
              background: m.role === 'user' ? 'var(--accent)' : 'var(--bg-subtle)',
              color: m.role === 'user' ? 'var(--accent-text)' : 'var(--text-primary)',
              border: m.role === 'user' ? 'none' : '1px solid var(--border-subtle)',
              whiteSpace: 'pre-wrap',
              fontSize: 12.5,
              lineHeight: 1.5,
            }}
          >
            {m.attachments?.length > 0 && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 6 }}>
                {m.attachments.map((att) => (
                  <div
                    key={att.id}
                    style={{
                      border: '1px solid rgba(255,255,255,0.35)',
                      borderRadius: 5,
                      overflow: 'hidden',
                      background: '#fff',
                      maxWidth: 220,
                    }}
                  >
                    <img
                      src={att.dataUrl}
                      alt={att.label}
                      style={{ display: 'block', maxWidth: 220, maxHeight: 110, objectFit: 'contain' }}
                    />
                    <div style={{ fontSize: 9.5, padding: '2px 5px', color: '#334155', background: '#f8fafc' }}>
                      {att.label}
                    </div>
                  </div>
                ))}
              </div>
            )}
            {m.text}
            {m.meta && (
              <div className="mono" style={{ fontSize: 10, color: 'var(--text-muted)', marginTop: 5 }}>
                {m.meta}
              </div>
            )}
          </div>
        ))}

        {loading && (
          <div style={{ alignSelf: 'flex-start', fontSize: 12, color: 'var(--text-muted)', display: 'flex', alignItems: 'center', gap: 6 }}>
            <Loader2 size={13} className="spin" /> Thinking with {currentModel} ({currentEffort})...
          </div>
        )}

        {handoffPrompt && (
          <div className="info-banner" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <span>Multi-tab prompt copied cleanly with all open tabs + PDFs.</span>
            <button
              type="button"
              className="btn btn-sm btn-primary"
              onClick={() => {
                navigator.clipboard.writeText(handoffPrompt);
                window.open('https://gemini.google.com/app', '_blank', 'noopener,noreferrer');
                onNotify?.('Prompt copied & Gemini Web opened!', 'success');
              }}
            >
              <Copy size={11} /> Copy Prompt & Open Gemini Web <ExternalLink size={11} />
            </button>
          </div>
        )}
      </div>

      {aiAttachments.length > 0 && (
        <div
          style={{
            padding: '7px 10px',
            borderTop: '1px solid var(--border-subtle)',
            background: 'var(--bg-subtle)',
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            flexWrap: 'wrap',
          }}
        >
          <span style={{ fontSize: 11, fontWeight: 600, color: 'var(--accent)', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <ImageIcon size={12} /> PDF Snips ({aiAttachments.length}):
          </span>
          {aiAttachments.map((att) => (
            <div
              key={att.id}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                padding: '3px 6px',
                borderRadius: 6,
                border: '1px solid var(--border-subtle)',
                background: 'var(--bg-surface)',
              }}
            >
              <img
                src={att.dataUrl}
                alt={att.label}
                style={{ width: 38, height: 26, objectFit: 'cover', borderRadius: 3, border: '1px solid var(--border-subtle)' }}
              />
              <span className="mono" style={{ fontSize: 10.5 }}>
                {att.label}
              </span>
              <button
                type="button"
                className="tab-close-btn"
                title="Remove PDF snip"
                onClick={() => onRemoveAttachment?.(att.id)}
              >
                <X size={11} />
              </button>
            </div>
          ))}
        </div>
      )}

      <div style={{ padding: 10, borderTop: '1px solid var(--border-subtle)', display: 'flex', gap: 6 }}>
        <input
          className="input"
          placeholder={
            aiAttachments.length > 0
              ? 'Ask Gemini about your attached PDF snip(s) and open tabs...'
              : 'Ask Gemini anything across your open .tex files, Reference PDFs, and compile log...'
          }
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && sendMessage()}
        />
        <button
          type="button"
          className="btn btn-primary"
          disabled={loading || (!input.trim() && aiAttachments.length === 0)}
          onClick={sendMessage}
        >
          {loading ? <Loader2 size={13} className="spin" /> : <Send size={13} />}
        </button>
      </div>
    </div>
  );
}
