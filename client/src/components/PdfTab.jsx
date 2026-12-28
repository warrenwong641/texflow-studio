import React, { useEffect, useRef, useState } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import {
  ZoomIn,
  ZoomOut,
  Download,
  RefreshCw,
  BookOpen,
  Sparkles,
  FileWarning,
  Play,
  Crop,
  Plus,
  MessageSquarePlus,
  X,
  Crosshair,
} from 'lucide-react';
import { api } from '../utils/api';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

function normalizeSearchWords(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3);
}

/**
 * Compute exact CSS pixel highlight rectangles on a rendered PDF page using pdfjs text coordinates.
 */
async function computeTextHighlightRects(page, viewport, highlightText, sectionText) {
  const queryWords = normalizeSearchWords(highlightText);
  const sectionWords = normalizeSearchWords(sectionText);
  if (queryWords.length === 0 && sectionWords.length === 0) return [];

  try {
    const textContent = await page.getTextContent();
    const items = (textContent?.items || []).filter((it) => it && typeof it.str === 'string' && it.str.trim().length > 0);
    if (items.length === 0) return [];

    // Group pdfjs text items into horizontal lines by approximate Y coordinate
    const lines = [];
    for (const it of items) {
      const tx = pdfjsLib.Util.transform(viewport.transform, it.transform);
      const x = tx[4];
      const fontHeight = Math.max(8, Math.hypot(tx[2], tx[3]) || Math.abs(it.height * viewport.scale) || 11);
      const y = tx[5] - fontHeight;
      const w = Math.max(4, (it.width || 0) * viewport.scale);
      const h = fontHeight * 1.18;

      let line = lines.find((l) => Math.abs(l.y - y) < Math.max(6, fontHeight * 0.65));
      if (!line) {
        line = { y, xMin: x, xMax: x + w, h, parts: [] };
        lines.push(line);
      } else {
        line.xMin = Math.min(line.xMin, x);
        line.xMax = Math.max(line.xMax, x + w);
        line.h = Math.max(line.h, h);
      }
      line.parts.push(it.str);
    }

    lines.sort((a, b) => a.y - b.y);

    // Score sliding windows of 1-3 consecutive lines against queryWords (fallback to sectionWords)
    const targetWords = queryWords.length >= 3 ? queryWords : sectionWords;
    const targetSet = new Set(targetWords);
    let bestScore = 0;
    let bestStart = -1;
    let bestLen = 1;

    for (let i = 0; i < lines.length; i++) {
      for (const win of [1, 2, 3]) {
        if (i + win > lines.length) break;
        const text = lines
          .slice(i, i + win)
          .map((l) => l.parts.join(' '))
          .join(' ');
        const words = new Set(normalizeSearchWords(text));
        let hits = 0;
        for (const w of targetSet) {
          if (words.has(w)) hits++;
        }
        const ratio = hits / Math.max(1, targetSet.size);
        // Prefer tighter windows on ties
        const score = hits * 1.0 + ratio * 2.5 - win * 0.15;
        if (hits >= Math.min(2, targetSet.size) && score > bestScore) {
          bestScore = score;
          bestStart = i;
          bestLen = win;
        }
      }
    }

    if (bestStart === -1) return [];

    // Expand 1 line down for visual context if part of the same paragraph
    const endIdx = Math.min(lines.length, bestStart + Math.max(bestLen, 2));
    return lines.slice(bestStart, endIdx).map((l) => ({
      x: Math.max(0, l.xMin - 4),
      y: Math.max(0, l.y - 2),
      w: Math.max(24, l.xMax - l.xMin + 8),
      h: Math.max(12, l.h + 4),
    }));
  } catch {
    return [];
  }
}

function PdfPageCanvas({
  pdfDoc,
  pageNumber,
  scale,
  snipEnabled,
  pdfLabel,
  isCompiledOutput,
  highlightSpec,
  registerPageRef,
  onAddSnip,
  onSynctexClick,
}) {
  const canvasRef = useRef(null);
  const cardRef = useRef(null);
  const dragStartRef = useRef(null);
  const viewportRef = useRef(null);
  const [rect, setRect] = useState(null); // { x, y, w, h } in CSS px relative to canvas
  const [dragging, setDragging] = useState(false);
  const [highlightBoxes, setHighlightBoxes] = useState([]);

  useEffect(() => {
    registerPageRef?.(pageNumber, cardRef.current);
    return () => registerPageRef?.(pageNumber, null);
  }, [pageNumber, registerPageRef]);

  useEffect(() => {
    let cancelled = false;
    let renderTask = null;

    (async () => {
      try {
        const page = await pdfDoc.getPage(pageNumber);
        if (cancelled) return;
        const viewport = page.getViewport({ scale });
        viewportRef.current = viewport;
        const canvas = canvasRef.current;
        if (!canvas) return;
        const dpr = Math.max(window.devicePixelRatio || 1, 1.5);
        canvas.width = Math.floor(viewport.width * dpr);
        canvas.height = Math.floor(viewport.height * dpr);
        canvas.style.width = `${Math.floor(viewport.width)}px`;
        canvas.style.height = `${Math.floor(viewport.height)}px`;

        const ctx = canvas.getContext('2d');
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

        renderTask = page.render({ canvasContext: ctx, viewport });
        await renderTask.promise;

        if (!cancelled && highlightSpec && highlightSpec.pageNumber === pageNumber) {
          let boxes = [];
          if (highlightSpec.highlightText && (!highlightSpec.synctexBox || highlightSpec.preferTextHighlight)) {
            boxes = await computeTextHighlightRects(
              page,
              viewport,
              highlightSpec.highlightText,
              highlightSpec.section
            );
          }
          if (boxes.length === 0 && highlightSpec.synctexBox) {
            const b = highlightSpec.synctexBox;
            // SyncTeX coordinates are in PDF points from top-left
            boxes = [
              {
                x: Math.max(0, b.x * scale - 4),
                y: Math.max(0, (b.y - b.height) * scale - 4),
                w: Math.max(60, b.width * scale + 8),
                h: Math.max(16, b.height * scale + 8),
                kind: 'synctex',
              },
            ];
          }
          if (!cancelled) {
            setHighlightBoxes(boxes);
            // Smoothly scroll the exact highlight band into view inside the PDF scroll container
            if (boxes.length > 0 && cardRef.current) {
              const firstY = boxes[0].y;
              const scrollContainer = cardRef.current.closest('.pdf-scroll');
              if (scrollContainer) {
                const targetTop = Math.max(
                  0,
                  cardRef.current.offsetTop + firstY - scrollContainer.clientHeight * 0.28
                );
                scrollContainer.scrollTo({ top: targetTop, behavior: 'smooth' });
              }
            }
          }
        } else if (!cancelled) {
          setHighlightBoxes([]);
        }
      } catch {
        // cancelled render
      }
    })();

    return () => {
      cancelled = true;
      if (renderTask) {
        try {
          renderTask.cancel();
        } catch {
          // ignore
        }
      }
    };
  }, [pdfDoc, pageNumber, scale, highlightSpec]);

  useEffect(() => {
    setRect(null);
    setDragging(false);
  }, [scale, pdfDoc]);

  const getRelativePoint = (e) => {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const bounds = canvas.getBoundingClientRect();
    const x = Math.max(0, Math.min(bounds.width, e.clientX - bounds.left));
    const y = Math.max(0, Math.min(bounds.height, e.clientY - bounds.top));
    return { x, y };
  };

  const handleDoubleClick = (e) => {
    if (!isCompiledOutput || !onSynctexClick) return;
    if (e.target.closest?.('.pdf-snip-actions')) return;
    const pt = getRelativePoint(e);
    // Convert CSS px back to PDF points (SyncTeX uses points from top-left)
    const pdfX = pt.x / Math.max(0.1, scale);
    const pdfY = pt.y / Math.max(0.1, scale);
    onSynctexClick({ page: pageNumber, x: pdfX, y: pdfY });
  };

  const handleMouseDown = (e) => {
    // Ctrl+Click on Compiled PDF triggers SyncTeX inverse jump!
    if (isCompiledOutput && (e.ctrlKey || e.metaKey) && onSynctexClick) {
      e.preventDefault();
      const pt = getRelativePoint(e);
      onSynctexClick({ page: pageNumber, x: pt.x / Math.max(0.1, scale), y: pt.y / Math.max(0.1, scale) });
      return;
    }

    if (!snipEnabled || e.button !== 0) return;
    if (e.target.closest?.('.pdf-snip-actions')) return;
    e.preventDefault();
    const pt = getRelativePoint(e);
    dragStartRef.current = pt;
    setDragging(true);
    setRect({ x: pt.x, y: pt.y, w: 0, h: 0 });

    const onMove = (ev) => {
      if (!dragStartRef.current) return;
      const cur = getRelativePoint(ev);
      const x = Math.min(dragStartRef.current.x, cur.x);
      const y = Math.min(dragStartRef.current.y, cur.y);
      const w = Math.abs(cur.x - dragStartRef.current.x);
      const h = Math.abs(cur.y - dragStartRef.current.y);
      setRect({ x, y, w, h });
    };

    const onUp = (ev) => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      if (!dragStartRef.current) return;
      const cur = getRelativePoint(ev);
      const x = Math.min(dragStartRef.current.x, cur.x);
      const y = Math.min(dragStartRef.current.y, cur.y);
      const w = Math.abs(cur.x - dragStartRef.current.x);
      const h = Math.abs(cur.y - dragStartRef.current.y);
      dragStartRef.current = null;
      setDragging(false);
      if (w < 14 || h < 14) {
        setRect(null);
      } else {
        setRect({ x, y, w, h });
      }
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const captureCrop = (openChatAfter = false) => {
    const canvas = canvasRef.current;
    if (!canvas || !rect || rect.w < 10 || rect.h < 10) return;
    const bounds = canvas.getBoundingClientRect();
    const scaleX = canvas.width / Math.max(1, bounds.width);
    const scaleY = canvas.height / Math.max(1, bounds.height);

    const sx = Math.max(0, Math.floor(rect.x * scaleX));
    const sy = Math.max(0, Math.floor(rect.y * scaleY));
    const sw = Math.max(1, Math.min(canvas.width - sx, Math.floor(rect.w * scaleX)));
    const sh = Math.max(1, Math.min(canvas.height - sy, Math.floor(rect.h * scaleY)));

    const maxDim = 1600;
    const downscale = Math.min(1, maxDim / Math.max(sw, sh));
    const outW = Math.max(1, Math.round(sw * downscale));
    const outH = Math.max(1, Math.round(sh * downscale));

    const off = document.createElement('canvas');
    off.width = outW;
    off.height = outH;
    const octx = off.getContext('2d');
    octx.fillStyle = '#ffffff';
    octx.fillRect(0, 0, outW, outH);
    octx.drawImage(canvas, sx, sy, sw, sh, 0, 0, outW, outH);

    const dataUrl = off.toDataURL('image/png');
    onAddSnip?.(
      {
        id: `snip-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        pdfName: pdfLabel,
        isRefPdf: !isCompiledOutput,
        pageNumber,
        label: `${pdfLabel} (p.${pageNumber})`,
        width: outW,
        height: outH,
        dataUrl,
      },
      { openChat: openChatAfter }
    );
    setRect(null);
  };

  return (
    <div
      ref={cardRef}
      className="pdf-page-card"
      style={{
        position: 'relative',
        userSelect: 'none',
        cursor: snipEnabled ? 'crosshair' : 'default',
      }}
      onMouseDown={handleMouseDown}
      onDoubleClick={handleDoubleClick}
    >
      <div
        className="mono"
        style={{
          position: 'absolute',
          top: 6,
          right: 8,
          fontSize: 10,
          padding: '1px 5px',
          borderRadius: 4,
          background: 'rgba(15, 23, 42, 0.55)',
          color: '#fff',
          pointerEvents: 'none',
          zIndex: 4,
        }}
      >
        p.{pageNumber}
      </div>

      <canvas ref={canvasRef} style={{ display: 'block' }} />

      {/* Highlight overlays from Reference Section Jump or SyncTeX Forward Jump */}
      {highlightBoxes.map((box, idx) => (
        <div
          key={idx}
          style={{
            position: 'absolute',
            left: box.x,
            top: box.y,
            width: box.w,
            height: box.h,
            borderRadius: 3,
            background: box.kind === 'synctex' ? 'rgba(15, 118, 110, 0.22)' : 'rgba(250, 204, 21, 0.34)',
            border: box.kind === 'synctex' ? '2px solid rgba(15, 118, 110, 0.85)' : '1.5px solid rgba(217, 119, 6, 0.8)',
            pointerEvents: 'none',
            zIndex: 4,
          }}
        />
      ))}

      {rect && rect.w > 2 && rect.h > 2 && (
        <div
          style={{
            position: 'absolute',
            left: rect.x,
            top: rect.y,
            width: rect.w,
            height: rect.h,
            border: '2px solid #0f766e',
            background: 'rgba(15, 118, 110, 0.14)',
            boxShadow: '0 0 0 1px rgba(255,255,255,0.85) inset',
            pointerEvents: 'none',
            zIndex: 5,
          }}
        />
      )}

      {rect && !dragging && rect.w >= 14 && rect.h >= 14 && (
        <div
          className="pdf-snip-actions"
          style={{
            position: 'absolute',
            left: Math.max(6, Math.min(rect.x, (canvasRef.current?.clientWidth || 300) - 245)),
            top: rect.y + rect.h + 6,
            zIndex: 10,
            display: 'flex',
            alignItems: 'center',
            gap: 4,
            padding: '4px 6px',
            borderRadius: 6,
            background: 'var(--bg-surface)',
            border: '1px solid var(--border-strong)',
            boxShadow: '0 6px 18px rgba(15, 23, 42, 0.18)',
          }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            className="btn btn-sm btn-primary"
            style={{ height: 24, fontSize: 11, padding: '0 8px' }}
            onClick={() => captureCrop(false)}
          >
            <Plus size={11} /> Add to AI Input
          </button>
          <button
            type="button"
            className="btn btn-sm btn-soft"
            style={{ height: 24, fontSize: 11, padding: '0 8px' }}
            title="Add snip and open Gemini Chat"
            onClick={() => captureCrop(true)}
          >
            <MessageSquarePlus size={11} /> Ask in Chat
          </button>
          <button
            type="button"
            className="btn btn-sm btn-ghost btn-icon"
            style={{ height: 24, width: 24 }}
            title="Cancel selection"
            onClick={() => setRect(null)}
          >
            <X size={12} />
          </button>
        </div>
      )}
    </div>
  );
}

export default function PdfTab({
  project,
  pdfPath,
  isCompiledOutput = false,
  refreshVersion = 0,
  pdfJumpTarget = null,
  onCompile,
  onAddAiSnip,
  onSynctexClick,
  onRefDwell,
}) {
  const scrollRef = useRef(null);
  const pageRefs = useRef(new Map());
  const [pdfDoc, setPdfDoc] = useState(null);
  const [numPages, setNumPages] = useState(0);
  const [scale, setScale] = useState(0.85);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [extractedMeta, setExtractedMeta] = useState(null);
  const [snipEnabled, setSnipEnabled] = useState(true);
  const [activeHighlight, setActiveHighlight] = useState(null);
  const onRefDwellRef = useRef(onRefDwell);
  onRefDwellRef.current = onRefDwell;

  // Passive dwell signal: if user spends >= 15s viewing a Reference PDF tab, emit once per open
  useEffect(() => {
    if (isCompiledOutput || !pdfDoc || !pdfPath) return;
    const timer = setTimeout(() => {
      if (document.visibilityState === 'visible') {
        onRefDwellRef.current?.(pdfPath);
      }
    }, 15000);
    return () => clearTimeout(timer);
  }, [isCompiledOutput, pdfDoc, project, pdfPath]);

  const registerPageRef = useRef((pageNum, el) => {
    if (el) pageRefs.current.set(pageNum, el);
    else pageRefs.current.delete(pageNum);
  }).current;

  const fitToWidth = async (docOverride = null) => {
    const doc = docOverride || pdfDoc;
    const container = scrollRef.current;
    if (!doc || !container) return;
    try {
      const page1 = await doc.getPage(1);
      const vp = page1.getViewport({ scale: 1 });
      const available = Math.max(260, container.clientWidth - 36);
      const fitted = Math.max(0.5, Math.min(1.5, +(available / vp.width).toFixed(2)));
      setScale(fitted);
    } catch {
      // ignore
    }
  };

  const loadPdf = async () => {
    setLoading(true);
    setError(null);
    try {
      const url = api.pdfUrl(project, pdfPath, `${refreshVersion}-${Date.now()}`);
      const res = await fetch(url);
      if (!res.ok) {
        throw new Error(isCompiledOutput ? 'Not compiled yet. Press Compile to generate the PDF.' : `Could not load ${pdfPath}`);
      }
      const buf = await res.arrayBuffer();
      const doc = await pdfjsLib.getDocument({ data: new Uint8Array(buf) }).promise;
      setPdfDoc(doc);
      setNumPages(doc.numPages);
      fitToWidth(doc);
    } catch (err) {
      setPdfDoc(null);
      setNumPages(0);
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadPdf();
    if (!isCompiledOutput && pdfPath) {
      api
        .extractPdfText(project, pdfPath)
        .then((d) => setExtractedMeta(d))
        .catch(() => setExtractedMeta(null));
    }
  }, [project, pdfPath, refreshVersion]);

  // Auto-scroll to exact page (or search all pages when pageNumber is omitted) & apply highlight
  useEffect(() => {
    if (!pdfJumpTarget || pdfJumpTarget.pdfPath !== pdfPath || !pdfDoc) return;
    let cancelled = false;

    const applyJump = async () => {
      let targetPage = pdfJumpTarget.pageNumber
        ? Math.max(1, Math.min(pdfJumpTarget.pageNumber, numPages || 1))
        : null;

      // Fallback text search across all PDF pages when SyncTeX page isn't provided
      if (!targetPage && pdfJumpTarget.highlightText) {
        const qWords = new Set(normalizeSearchWords(pdfJumpTarget.highlightText));
        let bestPage = 1;
        let bestHits = 0;
        for (let p = 1; p <= (numPages || pdfDoc.numPages || 1); p++) {
          try {
            const page = await pdfDoc.getPage(p);
            const tc = await page.getTextContent();
            const joined = (tc?.items || []).map((i) => i.str || '').join(' ').toLowerCase();
            let hits = 0;
            for (const w of qWords) {
              if (joined.includes(w)) hits++;
            }
            if (hits > bestHits) {
              bestHits = hits;
              bestPage = p;
            }
          } catch {
            // ignore
          }
        }
        targetPage = bestPage;
      }

      if (cancelled) return;
      const finalPage = targetPage || 1;
      setActiveHighlight({ ...pdfJumpTarget, pageNumber: finalPage });

      setTimeout(() => {
        if (cancelled) return;
        const el = pageRefs.current.get(finalPage);
        if (el) {
          el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      }, 100);
    };

    applyJump();
    return () => {
      cancelled = true;
    };
  }, [pdfJumpTarget, pdfPath, pdfDoc, numPages]);

  const displayPdfName = String(pdfPath || '').replace(/^ref:/i, '');

  return (
    <div className="pdf-viewer">
      <div className="pdf-toolbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
          {isCompiledOutput ? (
            <span className="badge badge-accent" title="Double-click or Ctrl+Click any line in the compiled PDF to jump to the .tex source">
              Compiled PDF
            </span>
          ) : (
            <span className="badge badge-warning" title="Stored in separate reference-pdfs/ folder (excluded from project ZIP export)">
              <BookOpen size={11} /> Reference · Separate Folder
            </span>
          )}
          <span className="mono" style={{ fontSize: 12, fontWeight: 600 }}>
            {displayPdfName}
          </span>
          {numPages > 0 && (
            <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
              {numPages} {numPages === 1 ? 'page' : 'pages'}
            </span>
          )}
          {numPages > 0 && (
            <span
              className="badge badge-success"
              title="The full native PDF file of this open tab is passed directly to Gemini (equations, figures, tables & text)"
            >
              <Sparkles size={10} /> Native PDF in AI Context
            </span>
          )}
          {activeHighlight && (
            <span className="badge badge-warning" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <Crosshair size={10} /> p.{activeHighlight.pageNumber}
              {activeHighlight.section ? ` · ${activeHighlight.section.slice(0, 28)}` : ''}
              <button
                type="button"
                className="tab-close-btn"
                title="Clear highlight"
                onClick={() => setActiveHighlight(null)}
              >
                <X size={10} />
              </button>
            </span>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <button
            type="button"
            className={`btn btn-sm ${snipEnabled ? 'btn-soft' : ''}`}
            title="Drag a rectangle anywhere on a PDF page to capture it as a visual input for Gemini AI"
            onClick={() => setSnipEnabled((v) => !v)}
          >
            <Crop size={12} /> {snipEnabled ? 'Snip: ON' : 'Snip: OFF'}
          </button>
          <button
            type="button"
            className="btn btn-sm btn-icon"
            title="Zoom out"
            onClick={() => setScale((s) => Math.max(0.45, +(s - 0.12).toFixed(2)))}
          >
            <ZoomOut size={13} />
          </button>
          <span className="mono" style={{ fontSize: 11.5, minWidth: 42, textAlign: 'center' }}>
            {Math.round(scale * 100)}%
          </span>
          <button
            type="button"
            className="btn btn-sm btn-icon"
            title="Zoom in"
            onClick={() => setScale((s) => Math.min(2.4, +(s + 0.12).toFixed(2)))}
          >
            <ZoomIn size={13} />
          </button>
          <button type="button" className="btn btn-sm" title="Fit page width" onClick={() => fitToWidth()}>
            Fit
          </button>
          <button type="button" className="btn btn-sm btn-icon" title="Reload PDF" onClick={loadPdf}>
            <RefreshCw size={12} />
          </button>
          <a
            className="btn btn-sm"
            href={api.pdfUrl(project, pdfPath, Date.now())}
            download={displayPdfName.split('/').pop()}
            style={{ textDecoration: 'none' }}
          >
            <Download size={12} /> PDF
          </a>
        </div>
      </div>

      <div ref={scrollRef} className="pdf-scroll">
        {loading && (
          <div style={{ padding: 36, color: 'var(--text-muted)', fontSize: 13 }}>
            Rendering PDF pages...
          </div>
        )}

        {!loading && error && (
          <div
            style={{
              maxWidth: 400,
              textAlign: 'center',
              padding: 28,
              border: '1px solid var(--border-subtle)',
              borderRadius: 'var(--radius-md)',
              background: 'var(--bg-surface)',
              marginTop: 24,
            }}
          >
            <FileWarning size={26} style={{ color: 'var(--text-muted)', marginBottom: 8 }} />
            <div style={{ fontWeight: 600, marginBottom: 6 }}>{error}</div>
            {isCompiledOutput && (
              <button type="button" className="btn btn-primary" onClick={onCompile}>
                <Play size={13} /> Compile Now
              </button>
            )}
          </div>
        )}

        {!loading &&
          pdfDoc &&
          Array.from({ length: numPages }, (_, i) => (
            <PdfPageCanvas
              key={i + 1}
              pdfDoc={pdfDoc}
              pageNumber={i + 1}
              scale={scale}
              snipEnabled={snipEnabled}
              pdfLabel={displayPdfName}
              isCompiledOutput={isCompiledOutput}
              highlightSpec={activeHighlight}
              registerPageRef={registerPageRef}
              onAddSnip={onAddAiSnip}
              onSynctexClick={onSynctexClick}
            />
          ))}
      </div>
    </div>
  );
}
