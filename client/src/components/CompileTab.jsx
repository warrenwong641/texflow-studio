import React, { useState } from 'react';
import {
  Play,
  Sparkles,
  AlertTriangle,
  XCircle,
  CheckCircle2,
  Package,
  Loader2,
  Copy,
  ExternalLink,
  Check,
  Wand2,
} from 'lucide-react';
import { api } from '../utils/api';

export default function CompileTab({
  project,
  toolchain,
  compileState,
  compiling,
  liveLog,
  engine,
  setEngine,
  autoInstallPackages,
  setAutoInstallPackages,
  onCompile,
  onJumpToError,
  collectOpenTabs,
  onApplyAiPatches,
  onNotify,
}) {
  const [aiMode, setAiMode] = useState('options'); // 'options' | 'direct'
  const [aiLoading, setAiLoading] = useState(false);
  const [optionsResult, setOptionsResult] = useState(null);
  const [selectedOptionId, setSelectedOptionId] = useState(null);
  const [userNote, setUserNote] = useState('');
  const [fixResult, setFixResult] = useState(null);
  const [handoffState, setHandoffState] = useState(null); // { step: 'options' | 'fix', prompt }
  const [handoffPaste, setHandoffPaste] = useState('');

  const errors = compileState?.errors || [];
  const warnings = compileState?.warnings || [];
  const missingFiles = compileState?.missingFiles || [];
  const installedPackages = compileState?.installedPackages || [];
  const logText = liveLog || compileState?.log || '';

  const runAiFix = async (modeOverride = null, chosenOption = null) => {
    const modeToRun = modeOverride || aiMode;
    setAiLoading(true);
    setHandoffState(null);
    setHandoffPaste('');
    if (modeToRun === 'options') {
      setOptionsResult(null);
      setFixResult(null);
    } else {
      setFixResult(null);
    }

    try {
      const openTabs = collectOpenTabs();
      const res = await api.fixCompileError(project, {
        openTabs,
        compileState,
        mode: modeToRun,
        selectedOption: chosenOption,
        userNote,
      });

      if (res.handoff) {
        setHandoffState({ step: modeToRun, prompt: res.readyPrompt });
        onNotify?.('Prompt ready for Gemini Web! Copy, send, and paste reply below.', 'info');
      } else if (modeToRun === 'options') {
        setOptionsResult(res.parsed);
        setSelectedOptionId(res.parsed?.options?.[0]?.id || null);
      } else {
        setFixResult({ ...res.parsed, provider: res.provider, model: res.model });
      }
    } catch (err) {
      onNotify?.(err.message, 'error');
    } finally {
      setAiLoading(false);
    }
  };

  const handleParseHandoff = async () => {
    if (!handoffPaste.trim() || !handoffState) return;
    try {
      const { parsed } = await api.parseHandoff(handoffPaste);
      if (handoffState.step === 'options') {
        setOptionsResult(parsed);
        setSelectedOptionId(parsed?.options?.[0]?.id || null);
      } else {
        setFixResult({ ...parsed, provider: 'web-handoff', model: 'gemini.google.com/app' });
      }
      setHandoffState(null);
      setHandoffPaste('');
    } catch (err) {
      onNotify?.(`Could not parse JSON from Gemini reply: ${err.message}`, 'error');
    }
  };

  const handleManualPkgInstall = async (pkgFile) => {
    try {
      onNotify?.(`Installing missing package for ${pkgFile}...`, 'info');
      const res = await api.installPackage(pkgFile);
      if (res.installed) {
        onNotify?.(`Installed ${res.packageName} via ${res.manager}! Recompiling...`, 'success');
        onCompile();
      } else {
        onNotify?.(`Auto-install could not complete: check Compile log for instructions.`, 'error');
      }
    } catch (err) {
      onNotify?.(err.message, 'error');
    }
  };

  const selectedOption = optionsResult?.options?.find((o) => o.id === selectedOptionId) || null;

  return (
    <div className="compile-tab">
      <div className="compile-toolbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <button
            type="button"
            className="btn btn-primary"
            disabled={compiling}
            onClick={onCompile}
          >
            {compiling ? <Loader2 size={13} className="spin" /> : <Play size={13} />}
            {compiling ? 'Compiling...' : 'Compile (1-Click)'}
          </button>

          <select
            className="project-select"
            value={engine}
            onChange={(e) => setEngine(e.target.value)}
            title="LaTeX compiler engine"
          >
            {['pdflatex', 'xelatex', 'lualatex', 'latexmk', 'tectonic'].map((eng) => (
              <option key={eng} value={eng}>
                {eng}
                {toolchain?.tools?.[eng] ? '' : ' (not on PATH)'}
              </option>
            ))}
          </select>

          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={autoInstallPackages}
              onChange={(e) => setAutoInstallPackages(e.target.checked)}
            />
            <Package size={12} /> Auto-download missing packages
          </label>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          {compileState && (
            <span className={`badge ${compileState.success ? 'badge-success' : 'badge-danger'}`}>
              {compileState.success ? <CheckCircle2 size={11} /> : <XCircle size={11} />}
              {compileState.success
                ? `Compiled in ${(compileState.durationMs / 1000).toFixed(2)}s`
                : `${errors.length} Error(s)`}
            </span>
          )}
          {warnings.length > 0 && (
            <span className="badge badge-warning">
              <AlertTriangle size={11} /> {warnings.length} Warning(s)
            </span>
          )}
        </div>
      </div>

      <div className="compile-content">
        {/* One-Click AI Compilation Error Fixer */}
        <div className="ai-fix-card">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
              <Wand2 size={15} style={{ color: 'var(--warm)' }} />
              <strong>One-Click AI Compilation Error Fix</strong>
              <span className="badge badge-accent">Uses all open tabs</span>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <select
                className="project-select"
                value={aiMode}
                onChange={(e) => setAiMode(e.target.value)}
                title="Choose whether AI asks you for correction options first or fixes directly"
              >
                <option value="options">Mode: Ask User Options First</option>
                <option value="direct">Mode: Direct Auto-Fix & Explain</option>
              </select>

              <button
                type="button"
                className="btn btn-warm"
                disabled={aiLoading || (!compileState && !logText)}
                onClick={() => runAiFix()}
              >
                {aiLoading ? <Loader2 size={13} className="spin" /> : <Sparkles size={13} />}
                {aiMode === 'options' ? '1-Click AI Diagnose & Options' : '1-Click AI Fix Error'}
              </button>
            </div>
          </div>

          <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 6 }}>
            In <strong>Ask User Options First</strong> mode, Gemini diagnoses the error using all open tabs, presents selectable fix strategies, and prints a step-by-step report of how it corrected the code.
          </div>

          {/* Handoff box if provider === 'web-handoff' */}
          {handoffState && (
            <div className="info-banner" style={{ marginTop: 10 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
                <strong>Gemini Web Handoff ({handoffState.step === 'options' ? 'Step 1: Get Fix Options' : 'Generate Fix & Explanation'})</strong>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={() => {
                    navigator.clipboard.writeText(handoffState.prompt);
                    window.open('https://gemini.google.com/app', '_blank', 'noopener,noreferrer');
                    onNotify?.('Compile-fix prompt copied! Paste into Gemini Web and paste JSON reply below.', 'success');
                  }}
                >
                  <Copy size={11} /> Copy Prompt & Open Gemini Web <ExternalLink size={11} />
                </button>
              </div>
              <textarea
                className="textarea"
                rows={4}
                placeholder="Paste Gemini Web's JSON response here..."
                value={handoffPaste}
                onChange={(e) => setHandoffPaste(e.target.value)}
              />
              <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 6 }}>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  disabled={!handoffPaste.trim()}
                  onClick={handleParseHandoff}
                >
                  Load Gemini Response
                </button>
              </div>
            </div>
          )}

          {/* Step 1 Output: Selectable Correction Options */}
          {optionsResult && (
            <div style={{ marginTop: 12 }}>
              <div style={{ fontSize: 12.5, marginBottom: 6 }}>
                <strong>AI Diagnosis:</strong> {optionsResult.diagnosis}
              </div>
              <div className="option-grid">
                {(optionsResult.options || []).map((opt) => (
                  <div
                    key={opt.id}
                    className={`option-card ${selectedOptionId === opt.id ? 'selected' : ''}`}
                    onClick={() => setSelectedOptionId(opt.id)}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 }}>
                      <strong style={{ fontSize: 12.5 }}>{opt.title}</strong>
                      <span
                        className={`badge ${
                          opt.risk === 'low' ? 'badge-success' : opt.risk === 'high' ? 'badge-danger' : 'badge-warning'
                        }`}
                      >
                        {opt.risk} risk
                      </span>
                    </div>
                    <div style={{ fontSize: 12, marginBottom: 6 }}>{opt.summary}</div>
                    <div style={{ fontSize: 11, color: 'var(--success)' }}>+ {opt.pros}</div>
                    <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>- {opt.cons}</div>
                    <div className="mono" style={{ fontSize: 10.5, marginTop: 5, color: 'var(--accent)' }}>
                      Target: {opt.targetFile}
                    </div>
                  </div>
                ))}
              </div>

              <div style={{ display: 'flex', gap: 6, marginTop: 10 }}>
                <input
                  className="input"
                  placeholder="Optional note for Gemini before applying chosen option..."
                  value={userNote}
                  onChange={(e) => setUserNote(e.target.value)}
                />
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={!selectedOption || aiLoading}
                  onClick={() => runAiFix('apply-option', selectedOption)}
                >
                  {aiLoading ? <Loader2 size={13} className="spin" /> : <Check size={13} />}
                  Apply Selected Option & Print Explanation
                </button>
              </div>
            </div>
          )}

          {/* Final Fix Output: Prints out HOW AI Corrected the Error + Diff + 1-Click Apply */}
          {fixResult && (
            <div style={{ marginTop: 12, paddingTop: 10, borderTop: '1px solid var(--border-subtle)' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
                <strong style={{ color: 'var(--accent)' }}>How AI Corrected This Error</strong>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => onApplyAiPatches?.(fixResult.patches || [], fixResult.diagnosis)}
                >
                  <Check size={12} /> Apply Patch & Recompile
                </button>
              </div>

              <div style={{ fontSize: 12.5, marginBottom: 6 }}>
                <strong>Root Cause:</strong> {fixResult.diagnosis}
              </div>

              <ol className="how-fixed-list">
                {(fixResult.howAICorrected || []).map((step, idx) => (
                  <li key={idx} style={{ fontSize: 12.5 }}>
                    {step}
                  </li>
                ))}
              </ol>

              {(fixResult.patches || []).map((p, idx) => (
                <div key={idx} style={{ marginTop: 8 }}>
                  <div className="mono" style={{ fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>
                    Patch #{idx + 1}: {p.file} — <span style={{ fontWeight: 400 }}>{p.explanation}</span>
                  </div>
                  <div className="diff-box">
                    {(p.originalSnippet || '').split('\n').map((l, i) => (
                      <div key={`o-${i}`} className="diff-line del">
                        - {l}
                      </div>
                    ))}
                    {(p.replacementSnippet || '').split('\n').map((l, i) => (
                      <div key={`n-${i}`} className="diff-line add">
                        + {l}
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Auto-Installed Packages Summary */}
        {installedPackages.length > 0 && (
          <div className="info-banner">
            <strong>Auto-Downloaded Packages:</strong>{' '}
            {installedPackages.map((p) => `${p.packageName} (${p.file} via ${p.manager})`).join(', ')}
          </div>
        )}

        {/* Missing Package Quick-Install Actions */}
        {missingFiles.length > 0 && (
          <div className="warning-banner" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
            <div>
              <strong>Missing LaTeX Packages Detected:</strong> {missingFiles.join(', ')}
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              {missingFiles.map((mf) => (
                <button key={mf} type="button" className="btn btn-sm btn-primary" onClick={() => handleManualPkgInstall(mf)}>
                  <Package size={11} /> Install {mf}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Parsed Errors List */}
        {errors.length > 0 && (
          <div>
            <div className="sidebar-section-header">Compilation Errors (click to jump)</div>
            {errors.map((err) => (
              <div
                key={err.id}
                className="ref-card"
                style={{ cursor: 'pointer', borderColor: 'var(--danger-soft)' }}
                onClick={() => onJumpToError?.(err.file, err.line)}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, color: 'var(--danger)', fontWeight: 600, fontSize: 12 }}>
                  <XCircle size={13} />
                  <span className="mono">
                    {err.file}:{err.line}
                  </span>
                  <span>— {err.message}</span>
                </div>
                {err.context && (
                  <pre className="mono" style={{ margin: '5px 0 0', fontSize: 11, color: 'var(--text-secondary)', whiteSpace: 'pre-wrap' }}>
                    {err.context}
                  </pre>
                )}
              </div>
            ))}
          </div>
        )}

        {/* Raw Live Compiler Output */}
        <div>
          <div className="sidebar-section-header">Compiler Output Log</div>
          <pre className="compile-log-pre">{logText || 'Press "Compile (1-Click)" or Ctrl+Enter to build your PDF.'}</pre>
        </div>
      </div>
    </div>
  );
}
