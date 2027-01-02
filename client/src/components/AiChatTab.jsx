import React, { useEffect, useRef, useState } from 'react';
import { Sparkles, Send, Loader2, Copy, ExternalLink, X, Image as ImageIcon } from 'lucide-react';
import { api } from '../utils/api';
import ChatMarkdownMath from './ChatMarkdownMath';

const WELCOME_MSG = {
  role: 'assistant',
  text: 'Gemini Multi-Tab Assistant ready. Every question automatically includes your open .tex/.bib tabs, open PDF tabs, and the Compile log.',
};

// Persists chat messages per project across tab close/reopen, project switches, and page refreshes
const chatMemoryCache = new Map(); // projectId -> { messages, handoffPrompt }

function chatStorageKey(projId) {
  return `texflow-chat-history-v1:${projId || 'default'}`;
}

function loadSavedChatForProject(projId) {
  const key = projId || 'default';
  if (chatMemoryCache.has(key)) {
    return chatMemoryCache.get(key);
  }
  try {
    const raw = localStorage.getItem(chatStorageKey(key));
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        const entry = { messages: parsed, handoffPrompt: '' };
        chatMemoryCache.set(key, entry);
        return entry;
      }
    }
  } catch {
    // ignore storage read errors
  }
  const initial = { messages: [WELCOME_MSG], handoffPrompt: '' };
  chatMemoryCache.set(key, initial);
  return initial;
}

function persistChatForProject(projId, messages, handoffPrompt = '') {
  const key = projId || 'default';
  const trimmed = Array.isArray(messages) && messages.length > 0 ? messages.slice(-80) : [WELCOME_MSG];
  chatMemoryCache.set(key, { messages: trimmed, handoffPrompt });
  try {
    // Strip large base64 image payloads for localStorage while keeping attachment labels & full text
    const serializable = trimmed.slice(-60).map((m) => ({
      role: m.role,
      text: m.text,
      ...(m.meta ? { meta: m.meta } : {}),
      ...(m.attachments?.length
        ? { attachmentLabels: m.attachments.map((a) => a.label).filter(Boolean) }
        : m.attachmentLabels?.length
          ? { attachmentLabels: m.attachmentLabels }
          : {}),
    }));
    localStorage.setItem(chatStorageKey(key), JSON.stringify(serializable));
  } catch {
    // ignore quota errors
  }
}

export default function AiChatTab({
  project,
  aiSettings,
  aiAttachments = [],
  onRemoveAttachment,
  onClearAttachments,
  onUpdateModelEffort,
  collectOpenTabs,
  onNotify,
}) {
  const initial = loadSavedChatForProject(project);
  const [messages, setMessages] = useState(initial.messages);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [handoffPrompt, setHandoffPrompt] = useState(initial.handoffPrompt);
  const activeProjectRef = useRef(project);
  const messagesEndRef = useRef(null);

  const isPi = aiSettings?.provider !== 'gemini-api';
  const currentModel = isPi
    ? (aiSettings?.piModel || 'gemini-app/gemini-neon').replace(/^gemini-app\//, '')
    : aiSettings?.apiModel || 'gemini-helium';
  const currentEffort = aiSettings?.reasoningEffort || 'medium';

  // Restore saved chat history whenever switching projects or reopening the tab
  useEffect(() => {
    activeProjectRef.current = project;
    const saved = loadSavedChatForProject(project);
    setMessages(saved.messages);
    setHandoffPrompt(saved.handoffPrompt || '');
  }, [project]);

  // Keep in-memory & localStorage history synchronized whenever messages change
  useEffect(() => {
    if (activeProjectRef.current !== project) return;
    persistChatForProject(project, messages, handoffPrompt);
    messagesEndRef.current?.scrollIntoView({ behavior: 'auto', block: 'end' });
  }, [project, messages, handoffPrompt]);

  const sendMessage = async () => {
    const text = input.trim();
    if ((!text && aiAttachments.length === 0) || loading) return;
    const targetProject = project;
    const effectiveText = text || 'Please analyze the attached PDF selection(s).';
    const sentAttachments = [...aiAttachments];
    const nextHistory = [
      ...messages,
      { role: 'user', text: effectiveText, attachments: sentAttachments },
    ];
    setMessages(nextHistory);
    persistChatForProject(targetProject, nextHistory, '');
    setInput('');
    setLoading(true);
    setHandoffPrompt('');

    try {
      const res = await api.chatWithContext(targetProject, {
        openTabs: collectOpenTabs(),
        message: effectiveText,
        history: nextHistory.map((m) => ({ role: m.role, text: m.text })),
        attachments: sentAttachments.map((a) => ({ label: a.label, dataUrl: a.dataUrl })),
        model: currentModel,
        effort: currentEffort,
      });

      if (sentAttachments.length > 0) onClearAttachments?.();

      const replyMsg = res.handoff
        ? {
            role: 'assistant',
            text: `Manual Web Handoff mode is active (${res.contextSummary?.length || 0} open tabs packed, ~${res.estimatedTokens} tokens). Click "Copy Prompt & Open Gemini Web" below, or switch to Gemini Web Direct in AI Settings.`,
          }
        : {
            role: 'assistant',
            text: res.reply || '(empty response)',
            meta: [res.model, res.effort ? `effort: ${res.effort}` : ''].filter(Boolean).join(' · '),
          };

      const updated = [...nextHistory, replyMsg];
      persistChatForProject(targetProject, updated, res.handoff ? res.readyPrompt : '');

      if (activeProjectRef.current === targetProject) {
        if (res.handoff) setHandoffPrompt(res.readyPrompt);
        setMessages(updated);
      }
    } catch (err) {
      const errMsg = { role: 'assistant', text: `Error: ${err.message}` };
      const updated = [...nextHistory, errMsg];
      persistChatForProject(targetProject, updated, '');
      if (activeProjectRef.current === targetProject) {
        setMessages(updated);
      }
      onNotify?.(err.message, 'error');
    } finally {
      if (activeProjectRef.current === targetProject) {
        setLoading(false);
      }
    }
  };

  return (
    <div className="compile-tab">
      <div className="compile-toolbar" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <Sparkles size={14} style={{ color: 'var(--accent)' }} />
          <strong>Gemini Chat</strong>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
          <select
            className="project-select mono"
            style={{ height: 24, fontSize: 11, padding: '0 6px' }}
            title="Select Gemini Model"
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
              whiteSpace: m.role === 'user' ? 'pre-wrap' : 'normal',
              fontSize: 12.5,
              lineHeight: 1.55,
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
            {!m.attachments?.length && m.attachmentLabels?.length > 0 && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginBottom: 5 }}>
                {m.attachmentLabels.map((lbl, idx) => (
                  <span
                    key={idx}
                    className="badge"
                    style={{ fontSize: 10, background: 'rgba(255,255,255,0.2)', color: 'inherit', border: '1px solid rgba(255,255,255,0.35)' }}
                  >
                    <ImageIcon size={10} /> {lbl}
                  </span>
                ))}
              </div>
            )}
            {m.role === 'assistant' ? <ChatMarkdownMath content={m.text} /> : m.text}
            {m.meta && (
              <div className="mono" style={{ fontSize: 10, color: 'var(--text-muted)', marginTop: 5 }}>
                {m.meta}
              </div>
            )}
          </div>
        ))}
        <div ref={messagesEndRef} />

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
