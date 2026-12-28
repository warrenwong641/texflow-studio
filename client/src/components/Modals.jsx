import React, { useEffect, useState, useRef } from 'react';
import {
  X,
  Copy,
  Check,
  Users,
  Globe,
  Wifi,
  Trash2,
  Sparkles,
  Wrench,
  ExternalLink,
  AlertTriangle,
  Loader2,
  LogIn,
  CheckCircle2,
} from 'lucide-react';
import { api } from '../utils/api';

export function InviteModal({ open, onClose, userName, setUserName, onNotify }) {
  const [info, setInfo] = useState(null);
  const [role, setRole] = useState('editor');
  const [label, setLabel] = useState('Co-Author Invite');
  const [tunnelBusy, setTunnelBusy] = useState(false);

  const loadInfo = async () => {
    try {
      const data = await api.getCollabInfo();
      setInfo(data);
    } catch (err) {
      onNotify?.(err.message, 'error');
    }
  };

  useEffect(() => {
    if (open) loadInfo();
  }, [open]);

  const handleCheckQuota = async () => {
    setQuotaBusy(true);
    try {
      const res = await api.getGeminiWebQuota();
      setQuotaText(res.quota?.text || 'Quota retrieved.');
    } catch (err) {
      setQuotaText('');
      onNotify?.(err.message, 'error');
    } finally {
      setQuotaBusy(false);
    }
  };

  if (!open) return null;

  const baseLanUrl = info?.lanAddresses?.[0]
    ? `http://${info.lanAddresses[0].address}:${info.port}`
    : window.location.origin;
  const publicBaseUrl = info?.tunnel?.status === 'running' && info?.tunnel?.url ? info.tunnel.url : null;

  const handleCreateInvite = async () => {
    try {
      await api.createInvite({ role, label });
      await loadInfo();
      onNotify?.('Invite link created!', 'success');
    } catch (err) {
      onNotify?.(err.message, 'error');
    }
  };

  const handleRevoke = async (token) => {
    await api.revokeInvite(token);
    loadInfo();
  };

  const handleStartTunnel = async () => {
    setTunnelBusy(true);
    try {
      const res = await api.startTunnel();
      setInfo((prev) => ({ ...prev, tunnel: res.tunnel }));
      if (res.tunnel?.url) onNotify?.(`Public tunnel active: ${res.tunnel.url}`, 'success');
      else if (res.tunnel?.error) onNotify?.(res.tunnel.error, 'info');
    } catch (err) {
      onNotify?.(err.message, 'error');
    } finally {
      setTunnelBusy(false);
    }
  };

  const handleStopTunnel = async () => {
    await api.stopTunnel();
    loadInfo();
  };

  const copyLink = (url) => {
    navigator.clipboard.writeText(url);
    onNotify?.('Invite link copied to clipboard!', 'success');
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Users size={17} style={{ color: 'var(--accent)' }} /> Invite Collaborators to Edit Locally
          </h2>
          <button type="button" className="btn btn-ghost btn-icon" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="modal-body">
          <div>
            <label className="field-label">Your Display Name (recorded in Overleaf-style Edit History)</label>
            <input
              className="input"
              value={userName}
              onChange={(e) => setUserName(e.target.value)}
              placeholder="e.g. Warren Wong"
            />
          </div>

          {/* Method 1: Same Network (LAN) + Invite Tokens */}
          <div className="ref-card">
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 700, marginBottom: 6 }}>
              <Wifi size={14} style={{ color: 'var(--accent)' }} /> 1. Live Real-Time Co-Editing (LAN / Local Network)
            </div>
            <p style={{ margin: '0 0 8px', fontSize: 12, color: 'var(--text-secondary)' }}>
              Anyone on your office/lab Wi-Fi can open an invite link below in their browser to edit <code>.tex</code> files live with you via WebSockets — zero install needed.
            </p>
            <div style={{ display: 'flex', gap: 6, marginBottom: 10 }}>
              <input
                className="input"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder="Invite label (e.g. Advisor Review)"
              />
              <select className="project-select" style={{ height: 34 }} value={role} onChange={(e) => setRole(e.target.value)}>
                <option value="editor">Can Edit</option>
                <option value="viewer">Read-Only</option>
              </select>
              <button type="button" className="btn btn-primary" style={{ height: 34 }} onClick={handleCreateInvite}>
                Generate Link
              </button>
            </div>

            {(info?.invites || []).length === 0 ? (
              <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                No active invite links yet. Click <strong>Generate Link</strong> to create one.
              </div>
            ) : (
              info.invites.map((inv) => {
                const lanUrl = `${baseLanUrl}?invite=${inv.token}`;
                const pubUrl = publicBaseUrl ? `${publicBaseUrl}?invite=${inv.token}` : null;
                return (
                  <div
                    key={inv.token}
                    style={{
                      border: '1px solid var(--border-subtle)',
                      borderRadius: 6,
                      padding: 8,
                      marginBottom: 6,
                      background: 'var(--bg-surface)',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <strong>{inv.label}</strong>
                        <span className="badge badge-accent">{inv.role}</span>
                      </div>
                      <button type="button" className="btn btn-sm btn-ghost" onClick={() => handleRevoke(inv.token)}>
                        <Trash2 size={12} /> Revoke
                      </button>
                    </div>

                    <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginBottom: pubUrl ? 5 : 0 }}>
                      <span className="badge">LAN</span>
                      <input className="input mono" style={{ fontSize: 11 }} readOnly value={lanUrl} />
                      <button type="button" className="btn btn-sm" onClick={() => copyLink(lanUrl)}>
                        <Copy size={11} /> Copy
                      </button>
                    </div>

                    {pubUrl && (
                      <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                        <span className="badge badge-success">Public</span>
                        <input className="input mono" style={{ fontSize: 11 }} readOnly value={pubUrl} />
                        <button type="button" className="btn btn-sm btn-primary" onClick={() => copyLink(pubUrl)}>
                          <Copy size={11} /> Copy
                        </button>
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>

          {/* Method 2: Internet Public Tunnel */}
          <div className="ref-card">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 700 }}>
                <Globe size={14} style={{ color: 'var(--warm)' }} /> 2. Remote Collaborators via Public Tunnel
              </div>
              {info?.tunnel?.status === 'running' ? (
                <button type="button" className="btn btn-sm btn-danger-soft" onClick={handleStopTunnel}>
                  Stop Tunnel
                </button>
              ) : (
                <button type="button" className="btn btn-sm btn-warm" disabled={tunnelBusy} onClick={handleStartTunnel}>
                  {tunnelBusy ? <Loader2 size={12} className="spin" /> : <Globe size={12} />}
                  Launch Cloudflare Tunnel
                </button>
              )}
            </div>
            <p style={{ margin: '0 0 6px', fontSize: 12, color: 'var(--text-secondary)' }}>
              Share with remote co-authors outside your local Wi-Fi using a temporary HTTPS tunnel (<code>cloudflared</code>, <code>ngrok</code>, or <code>npx localtunnel --port {info?.port || 3456}</code>).
            </p>
            {info?.tunnel?.url && (
              <div className="info-banner mono" style={{ fontSize: 11.5 }}>
                Active Public URL: <strong>{info.tunnel.url}</strong>
              </div>
            )}
            {info?.tunnel?.error && (
              <div className="warning-banner" style={{ fontSize: 11.5 }}>
                {info.tunnel.error}
              </div>
            )}
          </div>

          {/* Active Collaborators */}
          <div>
            <div className="sidebar-section-header">Connected Collaborators ({info?.collaborators?.length || 0})</div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {(info?.collaborators || []).map((c) => (
                <span key={c.id} className="badge" style={{ padding: '4px 9px' }}>
                  <span style={{ width: 8, height: 8, borderRadius: '50%', background: c.color }} />
                  {c.name} ({c.role}) — {c.activeFile}:L{c.cursorLine}
                </span>
              ))}
            </div>
          </div>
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

const FALLBACK_AI_SETTINGS = {
  provider: 'pi-gemini-app',
  hasApiKey: false,
  apiKeyPreview: '',
  apiModel: 'gemini-helium',
  piCommand: 'pi',
  piModel: 'gemini-app/gemini-neon',
  reasoningEffort: 'medium',
  piProxy: '',
  piExtraArgs: '',
};

export function AiSettingsModal({ open, onClose, onSaved, onNotify }) {
  const [settings, setSettings] = useState(FALLBACK_AI_SETTINGS);
  const [piStatus, setPiStatus] = useState(null);
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [saving, setSaving] = useState(false);
  const [loginState, setLoginState] = useState(null);
  const [loginBusy, setLoginBusy] = useState(false);
  const [manualCallbackUrl, setManualCallbackUrl] = useState('');
  const [quotaText, setQuotaText] = useState('');
  const [quotaBusy, setQuotaBusy] = useState(false);
  const pollRef = useRef(null);

  const stopPolling = () => {
    if (pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
  };

  const load = async () => {
    try {
      const res = await api.getAiSettings();
      if (res?.settings) setSettings(res.settings);
      if (res?.piStatus) {
        setPiStatus(res.piStatus);
        if (res.piStatus.oauthLoginState?.status === 'pending') {
          setLoginState(res.piStatus.oauthLoginState);
        }
      }
    } catch {
      // keep fallback defaults so modal remains usable
    }
  };

  useEffect(() => {
    if (open) load();
    else stopPolling();
    return () => stopPolling();
  }, [open]);

  const startStatusPoll = () => {
    stopPolling();
    pollRef.current = setInterval(async () => {
      try {
        const res = await api.getGeminiWebLoginStatus();
        if (res?.login) setLoginState(res.login);
        if (res?.piStatus) setPiStatus(res.piStatus);
        if (res?.settings) {
          setSettings(res.settings);
          onSaved?.(res.settings, res.piStatus);
        }
        if (res?.login?.status === 'success' || res?.piStatus?.authenticated) {
          stopPolling();
          setLoginBusy(false);
          onNotify?.('Signed in to Gemini Web! Responses will now stream directly into TexFlow Studio.', 'success');
        } else if (res?.login?.status === 'error' || res?.login?.status === 'cancelled') {
          stopPolling();
          setLoginBusy(false);
        }
      } catch {
        // continue polling
      }
    }, 1500);
  };

  const handleStartGoogleLogin = async () => {
    setLoginBusy(true);
    try {
      const res = await api.startGeminiWebLogin();
      setLoginState(res.login);
      if (res.login?.authUrl) {
        window.open(res.login.authUrl, '_blank', 'noopener,noreferrer');
      }
      startStatusPoll();
    } catch (err) {
      setLoginBusy(false);
      onNotify?.(err.message, 'error');
    }
  };

  const handleSubmitManualCallback = async () => {
    if (!manualCallbackUrl.trim()) return;
    try {
      const res = await api.submitGeminiWebLoginCallback(manualCallbackUrl.trim());
      setLoginState(res.login);
      setManualCallbackUrl('');
      onNotify?.('Submitted redirect URL — completing sign-in...', 'info');
    } catch (err) {
      onNotify?.(err.message, 'error');
    }
  };

  const handleCheckQuota = async () => {
    setQuotaBusy(true);
    try {
      const res = await api.getGeminiWebQuota();
      setQuotaText(res.quota?.text || 'Quota retrieved.');
    } catch (err) {
      setQuotaText('');
      onNotify?.(err.message, 'error');
    } finally {
      setQuotaBusy(false);
    }
  };

  if (!open) return null;

  const handleSave = async () => {
    setSaving(true);
    try {
      const payload = {
        provider: settings.provider,
        apiModel: settings.apiModel,
        piCommand: settings.piCommand,
        piModel: settings.piModel,
        reasoningEffort: settings.reasoningEffort || 'medium',
        piProxy: settings.piProxy,
        piExtraArgs: settings.piExtraArgs,
      };
      if (apiKeyInput.trim()) payload.apiKey = apiKeyInput.trim();
      const res = await api.saveAiSettings(payload);
      setSettings(res.settings);
      setPiStatus(res.piStatus);
      setApiKeyInput('');
      onSaved?.(res.settings, res.piStatus);
      onNotify?.('Gemini AI connection settings saved.', 'success');
      onClose();
    } catch (err) {
      onNotify?.(err.message, 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleAutoConfigurePi = async () => {
    try {
      const res = await api.configurePiBridge({
        httpProxy: settings.piProxy,
        defaultModel: (settings.piModel || 'gemini-app/gemini-neon').replace(/^gemini-app\//, ''),
      });
      setPiStatus(res.piStatus);
      onNotify?.('Wrote xhigh=null fix to ~/.pi/agent/models.json and pi-gemini-app config to settings.json!', 'success');
    } catch (err) {
      onNotify?.(err.message, 'error');
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Sparkles size={17} style={{ color: 'var(--accent)' }} /> Connect Gemini Web / API to TexFlow Studio
          </h2>
          <button type="button" className="btn btn-ghost btn-icon" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="modal-body">
          <div>
            <label className="field-label">Active Gemini Connection Mode</label>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 8 }}>
              {[
                {
                  id: 'pi-gemini-app',
                  title: 'Gemini Web Direct',
                  sub: 'Responses go straight into app via Pi + pi-gemini-app',
                },
                {
                  id: 'gemini-api',
                  title: 'Official Gemini API',
                  sub: '@google/genai SDK (uses $40 GCP credits)',
                },
                {
                  id: 'web-handoff',
                  title: 'Manual Web Handoff',
                  sub: 'Copy/paste prompt to gemini.google.com',
                },
              ].map((opt) => (
                <div
                  key={opt.id}
                  className={`option-card ${settings.provider === opt.id ? 'selected' : ''}`}
                  onClick={() => setSettings({ ...settings, provider: opt.id })}
                >
                  <strong style={{ fontSize: 12.5, display: 'block', marginBottom: 3 }}>{opt.title}</strong>
                  <span style={{ fontSize: 11, color: 'var(--text-secondary)' }}>{opt.sub}</span>
                </div>
              ))}
            </div>
          </div>

          {settings.provider === 'pi-gemini-app' && (
            <div className="ref-card">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
                <strong>Direct Gemini Web Bridge (Pi + pi-gemini-app)</strong>
                <a
                  href="https://getboloop.com/zh-Hans/articles/google-ai-ultra-5x-full-benefits-guide"
                  target="_blank"
                  rel="noreferrer"
                  style={{ fontSize: 11.5, color: 'var(--accent)', display: 'inline-flex', alignItems: 'center', gap: 3 }}
                >
                  Boloop Guide <ExternalLink size={11} />
                </a>
              </div>

              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 10 }}>
                <span className={`badge ${piStatus?.piInstalled ? 'badge-success' : 'badge-danger'}`}>
                  pi CLI: {piStatus?.piInstalled ? 'Installed' : 'Missing'}
                </span>
                <span className={`badge ${piStatus?.piGeminiAppInstalled ? 'badge-success' : 'badge-warning'}`}>
                  pi-gemini-app: {piStatus?.piGeminiAppInstalled ? 'Installed' : 'Missing'}
                </span>
                <span className={`badge ${piStatus?.authenticated ? 'badge-success' : 'badge-warning'}`}>
                  Google Sign-In:{' '}
                  {piStatus?.authenticated
                    ? `Connected${piStatus.subscriptionTier && piStatus.subscriptionTier !== 'unknown' ? ` (${piStatus.subscriptionTier})` : ''}`
                    : 'Not signed in yet'}
                </span>
                <span className={`badge ${piStatus?.xhighFixApplied ? 'badge-success' : 'badge-warning'}`}>
                  xhigh→high fix: {piStatus?.xhighFixApplied ? 'Applied' : 'Not applied'}
                </span>
              </div>

              {/* 1-Click Direct Google OAuth Sign-In */}
              <div
                style={{
                  border: '1px solid var(--border-subtle)',
                  borderRadius: 6,
                  padding: 10,
                  marginBottom: 10,
                  background: 'var(--bg-surface)',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                  <div>
                    <div style={{ fontWeight: 700, fontSize: 12.5, display: 'flex', alignItems: 'center', gap: 5 }}>
                      {piStatus?.authenticated ? (
                        <>
                          <CheckCircle2 size={14} style={{ color: 'var(--success)' }} /> Gemini Web Connected Directly
                        </>
                      ) : (
                        <>
                          <LogIn size={14} style={{ color: 'var(--accent)' }} /> Sign In to Gemini Web (1-Click)
                        </>
                      )}
                    </div>
                    <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginTop: 2 }}>
                      {piStatus?.authenticated
                        ? 'Highlight edits, compile fixes, grammar scans, and chat send directly to Gemini Web and load straight back into the editor.'
                        : 'Click Sign In to authorize your Google Gemini account once — responses will flow directly into TexFlow Studio with zero copy-paste.'}
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    {piStatus?.authenticated && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={quotaBusy}
                        onClick={handleCheckQuota}
                      >
                        {quotaBusy ? <Loader2 size={12} className="spin" /> : null}
                        Check Quota
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={loginBusy || !piStatus?.piGeminiAppInstalled}
                      onClick={handleStartGoogleLogin}
                    >
                      {loginBusy ? <Loader2 size={13} className="spin" /> : <LogIn size={13} />}
                      {piStatus?.authenticated ? 'Reconnect Account' : 'Sign In with Google'}
                    </button>
                  </div>
                </div>

                {quotaText && (
                  <pre className="info-banner mono" style={{ marginTop: 8, marginBottom: 0, fontSize: 11, whiteSpace: 'pre-wrap' }}>
                    {quotaText}
                  </pre>
                )}

                {loginState?.status === 'pending' && loginState?.authUrl && (
                  <div className="info-banner" style={{ marginTop: 8 }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 6 }}>
                      <span>Waiting for Google sign-in in your browser...</span>
                      <a
                        className="btn btn-sm btn-primary"
                        href={loginState.authUrl}
                        target="_blank"
                        rel="noreferrer"
                        style={{ textDecoration: 'none' }}
                      >
                        Open Google Sign-In <ExternalLink size={11} />
                      </a>
                    </div>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <input
                        className="input mono"
                        style={{ fontSize: 11 }}
                        placeholder="Optional: paste localhost redirect URL only if browser didn't auto-complete"
                        value={manualCallbackUrl}
                        onChange={(e) => setManualCallbackUrl(e.target.value)}
                      />
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={!manualCallbackUrl.trim()}
                        onClick={handleSubmitManualCallback}
                      >
                        Complete
                      </button>
                    </div>
                  </div>
                )}

                {loginState?.status === 'error' && (
                  <div className="warning-banner" style={{ marginTop: 8 }}>
                    Sign-in failed: {loginState.error}
                  </div>
                )}
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, marginBottom: 8 }}>
                <div>
                  <label className="field-label">Gemini Web Model</label>
                  <select
                    className="select mono"
                    value={settings.piModel}
                    onChange={(e) => setSettings({ ...settings, piModel: e.target.value })}
                  >
                    <option value="gemini-app/gemini-neon">gemini-neon (Pro / Ultra — Balanced)</option>
                    <option value="gemini-app/gemini-helium">gemini-helium (Fast)</option>
                    <option value="gemini-app/gemini-carbon">gemini-carbon (Ultra Deep Reasoning)</option>
                    <option value="gemini-app/gemini-auto">gemini-auto (Auto Routing)</option>
                  </select>
                </div>
                <div>
                  <label className="field-label">Thinking Effort</label>
                  <select
                    className="select mono"
                    value={settings.reasoningEffort || 'medium'}
                    disabled={settings.piModel === 'gemini-app/gemini-auto'}
                    onChange={(e) => setSettings({ ...settings, reasoningEffort: e.target.value })}
                  >
                    <option value="none">Off (Fastest, no thinking)</option>
                    <option value="minimal">Minimal</option>
                    <option value="low">Low</option>
                    <option value="medium">Medium (Recommended)</option>
                    <option value="high">High (Deepest thinking)</option>
                  </select>
                </div>
              </div>

              <div style={{ marginBottom: 8 }}>
                <label className="field-label">HTTP/HTTPS Proxy (optional — only needed if Google is blocked on your network)</label>
                <input
                  className="input mono"
                  value={settings.piProxy}
                  onChange={(e) => setSettings({ ...settings, piProxy: e.target.value })}
                  placeholder="Leave blank for direct connection (or e.g. http://127.0.0.1:7897)"
                />
              </div>

              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginTop: 8 }}>
                <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                  <AlertTriangle size={11} style={{ verticalAlign: 'middle', marginRight: 4 }} />
                  Third-party adapter (<code>pi-gemini-app</code>); use your own eligible account.
                </span>
                <button type="button" className="btn btn-sm btn-soft" onClick={handleAutoConfigurePi}>
                  <Wrench size={12} /> Auto-Apply Guide Config Fixes
                </button>
              </div>
            </div>
          )}

          {settings.provider === 'gemini-api' && (
            <div className="ref-card">
              <div style={{ fontWeight: 700, marginBottom: 8 }}>Official Gemini API (@google/genai Interactions API)</div>
              <div style={{ marginBottom: 8 }}>
                <label className="field-label">
                  Gemini API Key {settings.hasApiKey ? `(Saved: ${settings.apiKeyPreview})` : '(or set GEMINI_API_KEY env var)'}
                </label>
                <input
                  type="password"
                  className="input mono"
                  placeholder={settings.hasApiKey ? 'Leave blank to keep existing key' : 'AIza...'}
                  value={apiKeyInput}
                  onChange={(e) => setApiKeyInput(e.target.value)}
                />
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                <div>
                  <label className="field-label">Model</label>
                  <select
                    className="select mono"
                    value={settings.apiModel}
                    onChange={(e) => setSettings({ ...settings, apiModel: e.target.value })}
                  >
                    <option value="gemini-helium">gemini-helium (Fast, 1M context)</option>
                    <option value="gemini-4-neon">gemini-4-neon (Frontier, fast)</option>
                    <option value="gemini-4-carbon">gemini-4-carbon (Deepest reasoning)</option>
                  </select>
                </div>
                <div>
                  <label className="field-label">Thinking Effort</label>
                  <select
                    className="select mono"
                    value={settings.reasoningEffort || 'medium'}
                    onChange={(e) => setSettings({ ...settings, reasoningEffort: e.target.value })}
                  >
                    <option value="none">Off</option>
                    <option value="minimal">Minimal</option>
                    <option value="low">Low</option>
                    <option value="medium">Medium</option>
                    <option value="high">High</option>
                  </select>
                </div>
              </div>
              <p style={{ margin: '8px 0 0', fontSize: 11.5, color: 'var(--text-muted)' }}>
                Tip from the Ultra 5x guide: If using your $40/mo Google Cloud Developer credits in AI Studio, make sure your API project is linked to the billing account holding the credits with Prepay enabled (≥$5).
              </p>
            </div>
          )}

          {settings.provider === 'web-handoff' && (
            <div className="info-banner">
              <strong>Zero-Setup Gemini Web Handoff:</strong> Works immediately with any <code>gemini.google.com/app</code> account (Free, Pro, or Ultra 5x) without third-party plugins or API keys. Whenever you highlight text, run Grammar Scan, or fix a compile error, TexFlow packs ALL open tabs (including Reference PDF text) into a clean prompt, opens Gemini Web, and applies the returned diff directly to your file!
            </div>
          )}
        </div>

        <div className="modal-footer">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn btn-primary" disabled={saving} onClick={handleSave}>
            <Check size={13} /> Save AI Settings
          </button>
        </div>
      </div>
    </div>
  );
}
