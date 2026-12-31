import React, { useEffect, useLayoutEffect, useRef, useState, useCallback } from 'react';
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

// Persists reading position & zoom per (project, pdfPath) across recompiles and tab switches
const savedPdfViewStates = new Map();

function normalizeSearchWords(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3);
}

/**
 * Extract the text line nearest to a clicked CSS point on a rendered PDF page
 * (used as a smart fallback for double-click PDF -> .tex jumping if SyncTeX is unavailable).
 */
async function extractClickedTextAtPoint(page, viewport, pt) {
  if (!page || !viewport || !pt) return '';
  try {
    const textContent = await page.getTextContent();
    const items = (textContent?.items || []).filter(
      (it) => it && typeof it.str === 'string' && it.str.trim().length > 0
    );
    if (items.length === 0) return '';

    const positioned = items.map((it) => {
      const tx = pdfjsLib.Util.transform(viewport.transform, it.transform);
      const x = tx[4];
      const fontH = Math.max(8, Math.hypot(tx[2], tx[3]) || Math.abs((it.height || 10) * viewport.scale) || 11);
      const yTop = tx[5] - fontH;
      const yMid = yTop + fontH * 0.5;
      const w = Math.max(4, (it.width || 0) * viewport.scale);
      return { str: it.str, x, xEnd: x + w, yMid, fontH };
    });

    // Find item closest to the clicked point (strongly weighting vertical distance)
    let bestItem = null;
    let bestDist = Infinity;
    for (const item of positioned) {
      const dx = pt.x < item.x ? item.x - pt.x : pt.x > item.xEnd ? pt.x - item.xEnd : 0;
      const dy = Math.abs(pt.y - item.yMid);
      const dist = dy * 2.5 + dx * 0.4;
      if (dist < bestDist) {
        bestDist = dist;
        bestItem = item;
      }
    }
    if (!bestItem) return '';

    // Collect the entire visual line containing bestItem (within half a column / nearby X so 2-column layouts stay accurate)
    const bandY = Math.max(8, bestItem.fontH * 0.8);
    const sameLine = positioned
      .filter((it) => Math.abs(it.yMid - bestItem.yMid) <= bandY && Math.abs(it.x - bestItem.x) <= viewport.width * 0.52)
      .sort((a, b) => a.x - b.x);

    return sameLine
      .map((it) => it.str)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 180);
  } catch {
    return '';
  }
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
  pageDim,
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
  const pageObjRef = useRef(null);
  const viewportRef = useRef(null);
  const [rect, setRect] = useState(null); // { x, y, w, h } in CSS px relative to canvas
  const [dragging, setDragging] = useState(false);
  const [highlightBoxes, setHighlightBoxes] = useState([]);
  const [jumpPulse, setJumpPulse] = useState(null); // { x, y }

  const reservedW = pageDim ? Math.floor(pageDim.width * scale) : undefined;
  const reservedH = pageDim ? Math.floor(pageDim.height * scale) : undefined;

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
        pageObjRef.current = page;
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

  const triggerInverseJump = async (pt) => {
    if (!isCompiledOutput || !onSynctexClick) return;
    setJumpPulse({ x: pt.x, y: pt.y });
    setTimeout(() => setJumpPulse(null), 650);

    // Convert CSS px to SyncTeX PDF points (origin top-left)
    let pdfX = pt.x / Math.max(0.1, scale);
    let pdfY = pt.y / Math.max(0.1, scale);
    const vp = viewportRef.current;
    if (vp && typeof vp.convertToPdfPoint === 'function' && Array.isArray(vp.viewBox) && vp.viewBox.length === 4) {
      try {
        const [px, pyFromBottom] = vp.convertToPdfPoint(pt.x, pt.y);
        const pageTopPt = vp.viewBox[3];
        const pageLeftPt = vp.viewBox[0];
        pdfX = px - pageLeftPt;
        pdfY = pageTopPt - pyFromBottom;
      } catch {
        // keep scale-based coordinates
      }
    }

    const clickedText = await extractClickedTextAtPoint(pageObjRef.current, vp, pt);
    onSynctexClick({ page: pageNumber, x: pdfX, y: pdfY, clickedText });
  };

  const handleDoubleClick = (e) => {
    // Only jump to .tex on double-click when Snip Mode is OFF
    if (!isCompiledOutput || !onSynctexClick || snipEnabled) return;
    if (e.target.closest?.('.pdf-snip-actions')) return;
    e.preventDefault();
    const pt = getRelativePoint(e);
    triggerInverseJump(pt);
  };

  const handleMouseDown = (e) => {
    // Ctrl/Cmd+Click on Compiled PDF also triggers SyncTeX inverse jump directly
    if (isCompiledOutput && (e.ctrlKey || e.metaKey) && onSynctexClick) {
      e.preventDefault();
      const pt = getRelativePoint(e);
      triggerInverseJump(pt);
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
        cursor: snipEnabled ? 'crosshair' : isCompiledOutput ? 'pointer' : 'default',
        minWidth: reservedW,
        minHeight: reservedH,
      }}
      title={isCompiledOutput && !snipEnabled ? 'Double-click anywhere to jump to the corresponding .tex code' : undefined}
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

      <canvas
        ref={canvasRef}
        style={{
          display: 'block',
          width: reservedW ? `${reservedW}px` : undefined,
          height: reservedH ? `${reservedH}px` : undefined,
        }}
      />

      {/* Brief ripple marker when double-clicking PDF -> .tex */}
      {jumpPulse && (
        <div
          style={{
            position: 'absolute',
            left: jumpPulse.x - 14,
            top: jumpPulse.y - 14,
            width: 28,
            height: 28,
            borderRadius: '50%',
            border: '2.5px solid #0f766e',
            background: 'rgba(15, 118, 110, 0.22)',
            pointerEvents: 'none',
            zIndex: 6,
          }}
        />
      )}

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
  const viewKey = `${project}::${pdfPath}`;
  const scrollRef = useRef(null);
  const pageRefs = useRef(new Map());
  const pdfDocRef = useRef(null);
  const scaleRef = useRef(savedPdfViewStates.get(viewKey)?.scale || 0.85);
  const pendingRestoreAnchorRef = useRef(null);
  const isRestoringScrollRef = useRef(false);
  const lastAppliedJumpTsRef = useRef(0);
  const loadSeqRef = useRef(0);

  const [pdfDoc, setPdfDoc] = useState(null);
  const [numPages, setNumPages] = useState(0);
  const [pageDims, setPageDims] = useState([]); // [{ width, height }] at scale=1
  const [scale, setScale] = useState(() => savedPdfViewStates.get(viewKey)?.scale || 0.85);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState(null);
  const [extractedMeta, setExtractedMeta] = useState(null);
  const [snipEnabled, setSnipEnabled] = useState(true);
  const [activeHighlight, setActiveHighlight] = useState(null);
  const onRefDwellRef = useRef(onRefDwell);
  onRefDwellRef.current = onRefDwell;

  useEffect(() => {
    scaleRef.current = scale;
    const prev = savedPdfViewStates.get(viewKey);
    if (prev) {
      savedPdfViewStates.set(viewKey, { ...prev, scale });
    }
  }, [scale, viewKey]);

  // Capture current reading position (page + fractional offset inside page + scroll ratio)
  const captureScrollAnchor = useCallback(() => {
    const container = scrollRef.current;
    if (!container) return savedPdfViewStates.get(viewKey) || null;
    if (container.scrollHeight <= 0) return savedPdfViewStates.get(viewKey) || null;

    const scrollTop = container.scrollTop;
    const scrollLeft = container.scrollLeft;
    const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
    const scrollRatio = maxScroll > 0 ? scrollTop / maxScroll : 0;

    // Anchor at the top reading edge (a small margin below container top)
    const probeY = scrollTop + Math.min(48, container.clientHeight * 0.12);
    let anchorPage = 1;
    let pageFraction = 0;

    const entries = Array.from(pageRefs.current.entries()).sort((a, b) => a[0] - b[0]);
    for (const [pNum, el] of entries) {
      if (!el) continue;
      const top = el.offsetTop;
      const height = Math.max(1, el.offsetHeight);
      if (probeY >= top - 14) {
        anchorPage = pNum;
        pageFraction = Math.max(0, Math.min(1, (scrollTop - top) / height));
      } else {
        break;
      }
    }

    const anchor = {
      page: anchorPage,
      pageFraction,
      scrollTop,
      scrollLeft,
      scrollRatio,
      scale: scaleRef.current,
      updatedAt: Date.now(),
    };
    savedPdfViewStates.set(viewKey, anchor);
    return anchor;
  }, [viewKey]);

  const handleScroll = useCallback(() => {
    if (isRestoringScrollRef.current || !pdfDocRef.current) return;
    captureScrollAnchor();
  }, [captureScrollAnchor]);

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

  const fitToWidth = useCallback(async (docOverride = null) => {
    const doc = docOverride || pdfDocRef.current;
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
  }, []);

  const loadPdf = useCallback(
    async ({ preserveScroll = true } = {}) => {
      const seq = ++loadSeqRef.current;
      const hadDoc = Boolean(pdfDocRef.current);
      const savedBefore = preserveScroll
        ? hadDoc
          ? captureScrollAnchor()
          : savedPdfViewStates.get(viewKey) || null
        : null;

      if (hadDoc) {
        // Keep existing pages mounted during recompile to prevent scrollTop reset & flicker
        setRefreshing(true);
      } else {
        setLoading(true);
      }
      setError(null);

      try {
        const url = api.pdfUrl(project, pdfPath, `${refreshVersion}-${Date.now()}`);
        const res = await fetch(url);
        if (!res.ok) {
          throw new Error(
            isCompiledOutput ? 'Not compiled yet. Press Compile to generate the PDF.' : `Could not load ${pdfPath}`
          );
        }
        const buf = await res.arrayBuffer();
        if (seq !== loadSeqRef.current) return;

        const doc = await pdfjsLib.getDocument({ data: new Uint8Array(buf) }).promise;
        if (seq !== loadSeqRef.current) {
          try {
            doc.destroy();
          } catch {
            // ignore
          }
          return;
        }

        // Pre-compute exact unscaled page dimensions so every page card reserves its exact height immediately
        const dims = [];
        for (let p = 1; p <= doc.numPages; p++) {
          try {
            const pg = await doc.getPage(p);
            const vp = pg.getViewport({ scale: 1 });
            dims.push({ width: vp.width, height: vp.height });
          } catch {
            dims.push({ width: 595, height: 842 });
          }
        }
        if (seq !== loadSeqRef.current) return;

        if (savedBefore && (savedBefore.scrollTop > 0 || savedBefore.page > 1)) {
          pendingRestoreAnchorRef.current = savedBefore;
        }

        pdfDocRef.current = doc;
        setPageDims(dims);
        setPdfDoc(doc);
        setNumPages(doc.numPages);

        // Preserve user's zoom scale on recompile/remount; only auto-fit on very first load
        if (!hadDoc && !savedBefore?.scale) {
          fitToWidth(doc);
        }
      } catch (err) {
        if (seq !== loadSeqRef.current) return;
        if (!hadDoc) {
          pdfDocRef.current = null;
          setPdfDoc(null);
          setNumPages(0);
          setPageDims([]);
        }
        setError(err.message);
      } finally {
        if (seq === loadSeqRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [project, pdfPath, refreshVersion, isCompiledOutput, viewKey, captureScrollAnchor, fitToWidth]
  );

  useEffect(() => {
    loadPdf({ preserveScroll: true });
    if (!isCompiledOutput && pdfPath) {
      api
        .extractPdfText(project, pdfPath)
        .then((d) => setExtractedMeta(d))
        .catch(() => setExtractedMeta(null));
    }
  }, [project, pdfPath, refreshVersion]);

  // Restore exact reading position immediately after recompiled PDF pages lay out
  useLayoutEffect(() => {
    const anchor = pendingRestoreAnchorRef.current;
    const container = scrollRef.current;
    if (!anchor || !container || !pdfDoc || numPages <= 0) return;

    pendingRestoreAnchorRef.current = null;
    isRestoringScrollRef.current = true;

    const applyRestore = () => {
      const c = scrollRef.current;
      if (!c) return;
      const targetPage = Math.max(1, Math.min(anchor.page || 1, numPages));
      const pageEl = pageRefs.current.get(targetPage);
      const maxScroll = Math.max(0, c.scrollHeight - c.clientHeight);
      let targetTop = anchor.scrollTop || 0;

      if (pageEl && pageEl.offsetHeight > 0) {
        targetTop = pageEl.offsetTop + (anchor.pageFraction || 0) * pageEl.offsetHeight;
      } else if (maxScroll > 0 && typeof anchor.scrollRatio === 'number') {
        targetTop = anchor.scrollRatio * maxScroll;
      }

      c.scrollTop = Math.max(0, Math.min(maxScroll, targetTop));
      if (typeof anchor.scrollLeft === 'number') {
        c.scrollLeft = Math.max(0, anchor.scrollLeft);
      }
    };

    applyRestore();
    const raf1 = requestAnimationFrame(() => {
      applyRestore();
      requestAnimationFrame(() => {
        isRestoringScrollRef.current = false;
      });
    });

    return () => {
      cancelAnimationFrame(raf1);
      isRestoringScrollRef.current = false;
    };
  }, [pdfDoc, numPages, pageDims]);

  // Auto-scroll to exact page ONLY when a brand-new pdfJumpTarget arrives (never re-hijack scroll on recompile!)
  useEffect(() => {
    if (!pdfJumpTarget || pdfJumpTarget.pdfPath !== pdfPath || !pdfDoc) return;
    if (pdfJumpTarget.ts && pdfJumpTarget.ts === lastAppliedJumpTsRef.current) return;
    lastAppliedJumpTsRef.current = pdfJumpTarget.ts || Date.now();
    // Explicit forward jump takes priority over scroll restoration
    pendingRestoreAnchorRef.current = null;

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

      // Smoothly scroll ONLY the .pdf-scroll container directly to the exact SyncTeX Y position (or page top)
      // without calling el.scrollIntoView() (which would fight exact line scrolling or shift parent panes)
      setTimeout(() => {
        if (cancelled) return;
        const container = scrollRef.current;
        const el = pageRefs.current.get(finalPage);
        if (container && el) {
          const box = pdfJumpTarget.synctexBox;
          const offsetInsidePage = box && typeof box.y === 'number'
            ? Math.max(0, (box.y - (box.height || 16)) * scale)
            : 0;
          const desiredTop =
            box && typeof box.y === 'number'
              ? Math.max(0, el.offsetTop + offsetInsidePage - container.clientHeight * 0.28)
              : Math.max(0, el.offsetTop - 12);
          container.scrollTo({ top: desiredTop, behavior: 'smooth' });
        }
      }, 60);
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
            <span
              className="badge badge-accent"
              title="Turn Snip OFF and double-click (or Ctrl+Click anytime) on any line to jump to the .tex source"
            >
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
          {refreshing && (
            <span className="badge badge-accent" style={{ fontSize: 10.5 }}>
              Updating...
            </span>
          )}
          {isCompiledOutput && !snipEnabled && (
            <span
              className="badge"
              style={{ fontSize: 10.5, color: 'var(--accent)', borderColor: 'var(--accent-soft)' }}
              title="Snip mode is off: double-click anywhere on the PDF to jump to the matching .tex code"
            >
              <Crosshair size={10} /> Double-click → .tex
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
            title={
              snipEnabled
                ? 'Snip Mode ON: drag a rectangle to capture visual input for Gemini (turn OFF to double-click PDF → .tex)'
                : 'Snip Mode OFF: double-click on Compiled PDF to jump to .tex source (click to re-enable visual snipping)'
            }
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
          <button
            type="button"
            className="btn btn-sm btn-icon"
            title="Reload PDF"
            onClick={() => loadPdf({ preserveScroll: true })}
          >
            <RefreshCw size={12} className={refreshing ? 'spin' : ''} />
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

      <div ref={scrollRef} className="pdf-scroll" onScroll={handleScroll}>
        {loading && !pdfDoc && (
          <div style={{ padding: 36, color: 'var(--text-muted)', fontSize: 13 }}>
            Rendering PDF pages...
          </div>
        )}

        {!loading && !pdfDoc && error && (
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

        {pdfDoc &&
          Array.from({ length: numPages }, (_, i) => (
            <PdfPageCanvas
              key={i + 1}
              pdfDoc={pdfDoc}
              pageNumber={i + 1}
              pageDim={pageDims[i] || null}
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
