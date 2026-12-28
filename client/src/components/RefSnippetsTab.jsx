import React, { useEffect, useRef, useState, useCallback } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import {
  BookOpen,
  Maximize2,
  Sparkles,
  Loader2,
  Tags,
  Plus,
  Layers,
  Filter,
  Activity,
  RotateCcw,
} from 'lucide-react';
import { api } from '../utils/api';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

// Cache loaded pdfjs documents in memory so rendering multiple snippets from local PDFs is instant
const pdfDocPromiseCache = new Map();

function getCachedPdfDoc(project, pdfPath) {
  const key = `${project}::${pdfPath}`;
  if (!pdfDocPromiseCache.has(key)) {
    const p = (async () => {
      const url = api.pdfUrl(project, pdfPath);
      const res = await fetch(url);
      if (!res.ok) throw new Error(`Could not load ${pdfPath}`);
      const buf = await res.arrayBuffer();
      return pdfjsLib.getDocument({ data: new Uint8Array(buf) }).promise;
    })().catch((err) => {
      pdfDocPromiseCache.delete(key);
      throw err;
    });
    pdfDocPromiseCache.set(key, p);
  }
  return pdfDocPromiseCache.get(key);
}

function normalizeWords(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3);
}

/**
 * Find the exact vertical band [yTop, yBottom] in viewport CSS pixels for a paragraph anchor on a PDF page.
 */
async function locateParagraphBand(page, viewport, anchorText, sectionText) {
  const queryWords = normalizeWords(anchorText);
  const sectionWords = normalizeWords(sectionText);
  const targetWords = queryWords.length >= 3 ? queryWords : sectionWords;

  try {
    const textContent = await page.getTextContent();
    const items = (textContent?.items || []).filter((it) => it && typeof it.str === 'string' && it.str.trim());
    if (!items.length || !targetWords.length) {
      return { yTop: 0, yBottom: Math.min(viewport.height, 260), matchY: null, matchH: 0 };
    }

    const lines = [];
    for (const it of items) {
      const tx = pdfjsLib.Util.transform(viewport.transform, it.transform);
      const fontHeight = Math.max(8, Math.hypot(tx[2], tx[3]) || Math.abs(it.height * viewport.scale) || 11);
      const y = tx[5] - fontHeight;
      const x = tx[4];
      const w = Math.max(4, (it.width || 0) * viewport.scale);
      let line = lines.find((l) => Math.abs(l.y - y) < Math.max(6, fontHeight * 0.65));
      if (!line) {
        line = { y, h: fontHeight * 1.2, xMin: x, xMax: x + w, parts: [] };
        lines.push(line);
      } else {
        line.xMin = Math.min(line.xMin, x);
        line.xMax = Math.max(line.xMax, x + w);
        line.h = Math.max(line.h, fontHeight * 1.2);
      }
      line.parts.push(it.str);
    }
    lines.sort((a, b) => a.y - b.y);

    const targetSet = new Set(targetWords);
    let bestScore = 0;
    let bestIdx = -1;
    let bestWin = 1;

    for (let i = 0; i < lines.length; i++) {
      for (const win of [1, 2, 3]) {
        if (i + win > lines.length) break;
        const txt = lines
          .slice(i, i + win)
          .map((l) => l.parts.join(' '))
          .join(' ');
        const words = new Set(normalizeWords(txt));
        let hits = 0;
        for (const w of targetSet) {
          if (words.has(w)) hits++;
        }
        const score = hits + (hits / Math.max(1, targetSet.size)) * 2.5 - win * 0.15;
        if (hits >= Math.min(2, targetSet.size) && score > bestScore) {
          bestScore = score;
          bestIdx = i;
          bestWin = win;
        }
      }
    }

    if (bestIdx === -1) {
      return { yTop: 0, yBottom: Math.min(viewport.height, 260), matchY: null, matchH: 0 };
    }

    const firstLine = lines[bestIdx];
    const lastLine = lines[Math.min(lines.length - 1, bestIdx + bestWin - 1)];
    const matchY = firstLine.y;
    const matchH = Math.max(20, lastLine.y + lastLine.h - firstLine.y);

    // Crop a generous readable snippet window (~28px above match, ~205px total height)
    const yTop = Math.max(0, matchY - 28);
    const yBottom = Math.min(viewport.height, Math.max(yTop + 210, matchY + matchH + 95));
    return { yTop, yBottom, matchY, matchH };
  } catch {
    return { yTop: 0, yBottom: Math.min(viewport.height, 250), matchY: null, matchH: 0 };
  }
}

/**
 * Renders an exact visual page snippet from the user's original local Reference PDF
 * directly inside the snippet card, with crisp typography and equations intact.
 */
function PdfChunkSnippetCanvas({ project, match, onExpand, onCaptureDataUrl }) {
  const canvasRef = useRef(null);
  const [status, setStatus] = useState('loading'); // 'loading' | 'ready' | 'error'
  const [highlightBand, setHighlightBand] = useState(null); // { topPct, heightPct }

  useEffect(() => {
    let cancelled = false;
    setStatus('loading');
    setHighlightBand(null);

    (async () => {
      try {
        const doc = await getCachedPdfDoc(project, match.pdfPath);
        if (cancelled) return;
        const pageNum = Math.max(1, Math.min(match.pageNumber || 1, doc.numPages));
        const page = await doc.getPage(pageNum);
        if (cancelled) return;

        // Render at high crisp scale (~1.35x) to offscreen canvas, then slice exact paragraph band
        const renderScale = 1.35;
        const viewport = page.getViewport({ scale: renderScale });
        const band = await locateParagraphBand(page, viewport, match.anchorText, match.section);
        if (cancelled) return;

        const off = document.createElement('canvas');
        off.width = Math.floor(viewport.width);
        off.height = Math.floor(viewport.height);
        const octx = off.getContext('2d');
        octx.fillStyle = '#ffffff';
        octx.fillRect(0, 0, off.width, off.height);
        await page.render({ canvasContext: octx, viewport }).promise;
        if (cancelled) return;

        const sy = Math.max(0, Math.floor(band.yTop));
        const sh = Math.max(80, Math.min(off.height - sy, Math.floor(band.yBottom - band.yTop)));
        const sw = off.width;

        const canvas = canvasRef.current;
        if (!canvas) return;
        canvas.width = sw;
        canvas.height = sh;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, sw, sh);
        ctx.drawImage(off, 0, sy, sw, sh, 0, 0, sw, sh);

        if (band.matchY !== null) {
          const relY = Math.max(0, band.matchY - sy);
          setHighlightBand({
            topPct: (relY / sh) * 100,
            heightPct: Math.min(100 - (relY / sh) * 100, (Math.max(18, band.matchH) / sh) * 100),
          });
        }

        if (onCaptureDataUrl) {
          onCaptureDataUrl(match.chunkId, () => canvas.toDataURL('image/png'));
        }
        setStatus('ready');
      } catch {
        if (!cancelled) setStatus('error');
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [project, match.chunkId, match.pdfPath, match.pageNumber, match.anchorText, match.section]);

  return (
    <div
      style={{
        position: 'relative',
        border: '1px solid var(--border-subtle)',
        borderRadius: 6,
        overflow: 'hidden',
        background: '#fff',
        cursor: 'pointer',
        minHeight: status === 'loading' ? 96 : 0,
      }}
      title="Click to expand whole Reference PDF at this exact page & highlight"
      onClick={onExpand}
    >
      {status === 'loading' && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 6,
            padding: 24,
            color: 'var(--text-muted)',
            fontSize: 11.5,
          }}
        >
          <Loader2 size={13} className="spin" /> Rendering PDF page {match.pageNumber} snippet...
        </div>
      )}

      {status === 'error' && (
        <div style={{ padding: 14, color: 'var(--text-muted)', fontSize: 11.5 }}>
          Could not render preview — click <strong>Expand Whole PDF</strong> to view p.{match.pageNumber}.
        </div>
      )}

      <canvas
        ref={canvasRef}
        style={{
          display: status === 'ready' ? 'block' : 'none',
          width: '100%',
          height: 'auto',
        }}
      />

      {/* Subtle amber marker along the matched paragraph lines */}
      {status === 'ready' && highlightBand && (
        <div
          style={{
            position: 'absolute',
            left: 0,
            top: `${highlightBand.topPct}%`,
            width: 4,
            height: `${highlightBand.heightPct}%`,
            background: '#eab308',
            pointerEvents: 'none',
          }}
        />
      )}
    </div>
  );
}

export default function RefSnippetsTab({
  project,
  activeParagraph,
  references,
  labelProgress,
  adaptationSummary,
  onOpenRefPdf,
  onAddAiSnip,
  onPassiveSignals,
  onResetAdaptation,
  onNotify,
}) {
  const [matches, setMatches] = useState([]);
  const [mode, setMode] = useState('local-instant');
  const [chunkStats, setChunkStats] = useState({ pdfCount: 0, chunkCount: 0, labeledChunkCount: 0 });
  const [loading, setLoading] = useState(false);
  const [aiMatching, setAiMatching] = useState(false);
  const [labeling, setLabeling] = useState(false);
  const [citedOnly, setCitedOnly] = useState(false);
  const [showAdaptStats, setShowAdaptStats] = useState(false);
  const canvasExportersRef = useRef(new Map());
  const impressionRef = useRef(null); // { paraKey, shownAt, sectionTitle, matches, interacted: Set<string> }
  const onPassiveSignalsRef = useRef(onPassiveSignals);
  onPassiveSignalsRef.current = onPassiveSignals;

  const flushIgnoredImpressions = useCallback(() => {
    const sess = impressionRef.current;
    if (!sess) return;
    impressionRef.current = null;
    const dwellMs = Date.now() - sess.shownAt;
    if (dwellMs < 4000 || !Array.isArray(sess.matches) || sess.matches.length === 0) return;

    const ignoredEvents = [];
    for (const m of sess.matches.slice(0, 4)) {
      if (sess.interacted.has(m.chunkId)) continue;
      ignoredEvents.push({
        type: 'impression_ignored',
        pdfName: m.pdfName,
        role: sess.sectionTitle || '',
        chunkId: m.chunkId,
        features: m.features || null,
      });
      if (ignoredEvents.length >= 2) break;
    }
    if (ignoredEvents.length > 0) {
      onPassiveSignalsRef.current?.(ignoredEvents);
    }
  }, []);

  useEffect(() => {
    return () => flushIgnoredImpressions();
  }, [flushIgnoredImpressions]);

  const registerExporter = useCallback((chunkId, fn) => {
    canvasExportersRef.current.set(chunkId, fn);
  }, []);

  const fetchMatches = useCallback(
    async ({ useAi = false } = {}) => {
      const paraText = activeParagraph?.text || '';
      if (!paraText || paraText.length < 20) return;
      if ((references?.pdfs?.length || 0) === 0) {
        setMatches([]);
        return;
      }

      if (useAi) setAiMatching(true);
      else setLoading(true);

      try {
        const res = await api.matchParagraphRefs(project, {
          paragraphText: paraText,
          sectionTitle: activeParagraph?.sectionTitle || '',
          limit: 6,
          useAi,
          citedOnly,
        });
        if (res?.ok) {
          const nextMatches = res.matches || [];
          const nextParaKey = `${activeParagraph?.file || ''}:${activeParagraph?.startLine || 0}-${activeParagraph?.endLine || 0}`;
          if (impressionRef.current && impressionRef.current.paraKey !== nextParaKey) {
            flushIgnoredImpressions();
          }
          if (!impressionRef.current || impressionRef.current.paraKey !== nextParaKey) {
            impressionRef.current = {
              paraKey: nextParaKey,
              shownAt: Date.now(),
              sectionTitle: activeParagraph?.sectionTitle || '',
              matches: nextMatches,
              interacted: new Set(),
            };
          } else {
            impressionRef.current.matches = nextMatches;
          }
          setMatches(nextMatches);
          setMode(res.mode || 'local-instant');
          setChunkStats({
            pdfCount: res.pdfCount || 0,
            chunkCount: res.chunkCount || 0,
            labeledChunkCount: res.labeledChunkCount || 0,
          });
        }
      } catch (err) {
        if (useAi) onNotify?.(err.message, 'error');
      } finally {
        setLoading(false);
        setAiMatching(false);
      }
    },
    [project, activeParagraph, references?.pdfs?.length, citedOnly, onNotify]
  );

  // Automatically update matched reference paragraph snippets as the user moves between paragraphs
  useEffect(() => {
    const timer = setTimeout(() => {
      fetchMatches({ useAi: false });
    }, 380);
    return () => clearTimeout(timer);
  }, [fetchMatches]);

  // Refresh matches when background AI chunk labeling completes
  useEffect(() => {
    if (labelProgress && !labelProgress.running && labelProgress.summary) {
      setLabeling(false);
      fetchMatches({ useAi: false });
    }
  }, [labelProgress]);

  const handleLabelRefChunks = async () => {
    setLabeling(true);
    try {
      // Extract any \cite keys in the active paragraph to label cited papers first
      const priKeys = [];
      const rx = /\\cite[a-zA-Z]*\{([^}]+)\}/g;
      let m;
      while ((m = rx.exec(activeParagraph?.text || '')) !== null) {
        m[1]
          .split(',')
          .map((k) => k.trim())
          .filter(Boolean)
          .forEach((k) => priKeys.push(k));
      }

      const res = await api.labelRefChunks(project, { priorityKeys: priKeys, maxChunks: 220 });
      const s = res.summary;
      onNotify?.(
        `AI labeled ${s.newlyLabeled} new paragraph chunk(s) (${s.labeledChunks}/${s.totalChunks} total) for hybrid matching!`,
        'success'
      );
      await fetchMatches({ useAi: false });
    } catch (err) {
      onNotify?.(err.message, 'error');
    } finally {
      setLabeling(false);
    }
  };

  // Refresh matches when passive adaptation completes a 15-signal weight update
  useEffect(() => {
    if (adaptationSummary?.updateCount > 0) {
      fetchMatches({ useAi: false });
    }
  }, [adaptationSummary?.updateCount]);

  const handleAddCardSnipToAi = (match) => {
    const exporter = canvasExportersRef.current.get(match.chunkId);
    if (!exporter) {
      onNotify?.('Wait a moment for the PDF snippet to finish rendering.', 'info');
      return;
    }
    if (impressionRef.current) impressionRef.current.interacted.add(match.chunkId);
    const dataUrl = exporter();
    onAddAiSnip?.({
      id: `refchunk-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      pdfName: match.pdfName,
      pdfPath: match.pdfPath,
      chunkId: match.chunkId,
      features: match.features || null,
      pageNumber: match.pageNumber,
      label: `${match.citationKey} p.${match.pageNumber}${match.section ? ` (${match.section.slice(0, 20)})` : ''}`,
      dataUrl,
    });
  };

  const handleExpandMatch = (match) => {
    if (impressionRef.current) impressionRef.current.interacted.add(match.chunkId);
    onOpenRefPdf?.(match.pdfPath, match.paperTitle, {
      pageNumber: match.pageNumber,
      highlightText: match.anchorText,
      section: match.section,
      chunkId: match.chunkId,
      citationKey: match.citationKey,
      features: match.features || null,
    });
  };

  const isLabelBusy = labeling || Boolean(labelProgress?.running);

  return (
    <div className="compile-tab">
      <div className="compile-toolbar" style={{ flexWrap: 'wrap', gap: 6 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <Layers size={14} style={{ color: 'var(--accent)' }} />
          <strong>Ref Paragraph Snippets</strong>
          {activeParagraph?.startLine ? (
            <span className="badge badge-accent mono">
              {activeParagraph.file} L{activeParagraph.startLine}–{activeParagraph.endLine}
              {activeParagraph.sectionTitle ? ` · ${activeParagraph.sectionTitle}` : ''}
            </span>
          ) : (
            <span className="badge">Click a .tex paragraph</span>
          )}
          <span
            className={`badge ${mode === 'hybrid-local' || mode === 'gemini-grounded' ? 'badge-success' : ''}`}
            title="Combines 1-sentence AI semantic chunk labels with word-level BM25 matching across your local PDFs"
          >
            {mode === 'gemini-grounded'
              ? 'Grounded AI Match'
              : mode === 'hybrid-local'
                ? `Hybrid AI+Words (${chunkStats.labeledChunkCount}/${chunkStats.chunkCount})`
                : `Word Match (${chunkStats.labeledChunkCount}/${chunkStats.chunkCount} AI-labeled)`}
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
          <button
            type="button"
            className={`btn btn-sm ${citedOnly ? 'btn-soft' : ''}`}
            title="Toggle between searching all local reference PDFs vs only papers cited in this paragraph"
            onClick={() => setCitedOnly((v) => !v)}
          >
            <Filter size={11} /> {citedOnly ? 'Cited Only' : 'All Refs'}
          </button>

          <button
            type="button"
            className="btn btn-sm btn-soft"
            disabled={isLabelBusy || (references?.pdfs?.length || 0) === 0}
            title="Pass actual Reference PDF files natively to Gemini (Neon Med) to generate 1-sentence semantic labels (cached locally)"
            onClick={handleLabelRefChunks}
          >
            {isLabelBusy ? <Loader2 size={11} className="spin" /> : <Tags size={11} />}
            {isLabelBusy
              ? `Labeling ${labelProgress?.labeled ?? chunkStats.labeledChunkCount}/${labelProgress?.total ?? chunkStats.chunkCount}...`
              : chunkStats.labeledChunkCount >= chunkStats.chunkCount && chunkStats.chunkCount > 0
                ? 'All AI-Labeled'
                : 'AI Label Chunks'}
          </button>

          <button
            type="button"
            className={`btn btn-sm ${showAdaptStats ? 'btn-soft' : ''}`}
            title="Passive adaptation tracker: automatically learns PDF & ranking weights every 15 passive signals (expand, dwell, snip, post-view edit, skipped impressions)"
            onClick={() => setShowAdaptStats((v) => !v)}
          >
            <Activity size={11} />
            {adaptationSummary?.updateCount > 0
              ? `Adapted v${adaptationSummary.updateCount} (${adaptationSummary.pendingCount || 0}/${adaptationSummary.batchThreshold || 15})`
              : `Passive ${adaptationSummary?.pendingCount || 0}/${adaptationSummary?.batchThreshold || 15}`}
          </button>

          <button
            type="button"
            className="btn btn-sm btn-primary"
            disabled={aiMatching || !activeParagraph?.text}
            title="Pass actual candidate Reference PDF files natively to Gemini (Neon Med) to rerank the best reference paragraphs"
            onClick={() => fetchMatches({ useAi: true })}
          >
            {aiMatching ? <Loader2 size={11} className="spin" /> : <Sparkles size={11} />}
            AI Match
          </button>
        </div>
      </div>

      <div style={{ flex: 1, overflowY: 'auto', padding: 10, display: 'flex', flexDirection: 'column', gap: 10 }}>
        {showAdaptStats && adaptationSummary && (
          <div className="ref-card" style={{ padding: 9, background: 'var(--bg-surface)', fontSize: 11 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, marginBottom: 6 }}>
              <strong>
                Passive Adaptation Weights (updates every {adaptationSummary.batchThreshold || 15} passive signals)
              </strong>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                style={{ height: 20, padding: '0 6px', fontSize: 10 }}
                onClick={() => onResetAdaptation?.()}
              >
                <RotateCcw size={10} /> Reset
              </button>
            </div>
            <div style={{ color: 'var(--text-secondary)', marginBottom: 6 }}>
              Pending batch: <strong>{adaptationSummary.pendingCount || 0}/{adaptationSummary.batchThreshold || 15}</strong> ·
              Applied updates: <strong>{adaptationSummary.updateCount || 0}</strong> ({adaptationSummary.totalSignalsApplied || 0} total passive signals)
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 6 }}>
              {Object.entries(adaptationSummary.weights || {}).map(([k, val]) => {
                const def = adaptationSummary.defaultWeights?.[k];
                const changed = def !== undefined && Math.abs(val - def) >= 0.01;
                return (
                  <span key={k} className={`badge mono ${changed ? 'badge-accent' : ''}`} style={{ fontSize: 10 }}>
                    {k}: {val}{changed ? ` (def ${def})` : ''}
                  </span>
                );
              })}
            </div>
            {Object.entries(adaptationSummary.pdfSummaries || {}).filter(([, ps]) => ps.positiveUses > 0).length > 0 ? (
              <div style={{ fontSize: 10.5, color: 'var(--text-secondary)', lineHeight: 1.5 }}>
                <strong>Top passively adapted PDFs:</strong>{' '}
                {Object.entries(adaptationSummary.pdfSummaries)
                  .filter(([, ps]) => ps.positiveUses > 0)
                  .sort((a, b) => b[1].globalScore - a[1].globalScore)
                  .slice(0, 6)
                  .map(([name, ps]) => `${name} (${ps.positiveUses}×${ps.topRoles?.length ? ` · ${ps.topRoles.join(', ')}` : ''})`)
                  .join(' | ')}
              </div>
            ) : (
              <div style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                Reading, expanding, snipping, and editing after viewing reference PDFs automatically builds weights after 15 passive signals.
              </div>
            )}
          </div>
        )}

        {isLabelBusy && labelProgress?.currentPdf && (
          <div className="info-banner" style={{ fontSize: 11.5 }}>
            <Loader2 size={12} className="spin" style={{ verticalAlign: 'middle', marginRight: 6 }} />
            Generating 1-sentence AI labels for <code className="mono">{labelProgress.currentPdf}</code> (
            {labelProgress.labeled}/{labelProgress.total} chunks cached locally)...
          </div>
        )}

        {(references?.pdfs?.length || 0) === 0 ? (
          <div className="info-banner">
            No local reference PDFs found yet. Use <strong>Ref PDFs → Auto-Fetch All</strong> or{' '}
            <strong>Add Paper to .bib + PDF</strong> to populate your separate reference library.
          </div>
        ) : !activeParagraph?.text ? (
          <div className="info-banner">
            Click inside any paragraph in <code>main.tex</code> (or press <strong>¶ ›</strong> in the editor) to
            automatically see the matching visual page snippets from your reference PDFs here.
          </div>
        ) : loading && matches.length === 0 ? (
          <div style={{ padding: 24, color: 'var(--text-muted)', display: 'flex', alignItems: 'center', gap: 8 }}>
            <Loader2 size={14} className="spin" /> Matching reference PDF paragraphs...
          </div>
        ) : matches.length === 0 ? (
          <div className="info-banner">
            No close matches for this paragraph yet. Try turning off <strong>Cited Only</strong> or clicking{' '}
            <strong>AI Label Chunks</strong>.
          </div>
        ) : (
          matches.map((match) => (
            <div
              key={match.chunkId}
              className="ref-card"
              style={{
                padding: 10,
                background: 'var(--bg-surface)',
                borderColor: match.isCited ? 'var(--accent)' : 'var(--border-subtle)',
              }}
            >
              {/* Card Header */}
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 6,
                  flexWrap: 'wrap',
                  marginBottom: 6,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
                  <BookOpen size={13} style={{ color: 'var(--warm)', flexShrink: 0 }} />
                  <span className="mono" style={{ fontWeight: 700, fontSize: 12 }}>
                    {match.citationKey}
                  </span>
                  <span className="badge badge-warning mono">p.{match.pageNumber}</span>
                  {match.section && (
                    <span className="badge" style={{ maxWidth: 210, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                      {match.section}
                    </span>
                  )}
                  {match.directPinpoint && (
                    <span className="badge badge-warning" title="Directly referenced by this paragraph">
                      Direct: {match.directPinpoint}
                    </span>
                  )}
                  {match.isCited && <span className="badge badge-accent">Cited</span>}
                  {match.viaInternalRef && (
                    <span className="badge badge-accent mono" title={`Found by following \\ref{${match.viaInternalRef}} in this paragraph`}>
                      via \ref{'{' + match.viaInternalRef + '}'}
                    </span>
                  )}
                  {match.hybridUsed && (
                    <span className="badge badge-success" title="Ranked using both 1-sentence AI label + word BM25">
                      AI+Words
                    </span>
                  )}
                  {match.adaptScore >= 0.6 && (
                    <span
                      className="badge badge-accent mono"
                      title="Passively boosted from your reading, snipping, and post-view editing history in this section"
                    >
                      ↑ +{match.adaptScore} adapted
                    </span>
                  )}
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                  <button
                    type="button"
                    className="btn btn-sm"
                    style={{ height: 22, padding: '0 7px', fontSize: 10.5 }}
                    title="Attach this rendered PDF paragraph snippet to Gemini Chat & Highlight Editor"
                    onClick={() => handleAddCardSnipToAi(match)}
                  >
                    <Plus size={11} /> AI Snip
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    style={{ height: 22, padding: '0 8px', fontSize: 10.5 }}
                    title={`Open whole ${match.pdfName} scrolled to page ${match.pageNumber} with yellow highlight`}
                    onClick={() => handleExpandMatch(match)}
                  >
                    <Maximize2 size={10} /> Expand Whole PDF
                  </button>
                </div>
              </div>

              {/* 1-Sentence AI Semantic Label (or match reason) */}
              {match.aiLabel ? (
                <div
                  style={{
                    fontSize: 11.5,
                    color: 'var(--text-primary)',
                    background: 'var(--bg-subtle)',
                    borderLeft: '3px solid var(--accent)',
                    padding: '5px 8px',
                    borderRadius: '0 4px 4px 0',
                    marginBottom: 7,
                    lineHeight: 1.4,
                  }}
                >
                  <strong style={{ color: 'var(--accent)', fontSize: 10.5, marginRight: 5 }}>AI Summary:</strong>
                  {match.aiLabel}
                </div>
              ) : (
                <div style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 6 }}>
                  {match.paperTitle} — {match.reason}
                </div>
              )}

              {match.writingTip && (
                <div style={{ fontSize: 11, color: 'var(--accent)', marginBottom: 6 }}>
                  <strong>Writing tip:</strong> {match.writingTip}
                </div>
              )}

              {/* Direct Rendered Visual Page Snippet of Original Local Ref PDF */}
              <PdfChunkSnippetCanvas
                project={project}
                match={match}
                onCaptureDataUrl={registerExporter}
                onExpand={() => handleExpandMatch(match)}
              />
            </div>
          ))
        )}
      </div>
    </div>
  );
}
