import React, { useEffect, useState, useRef, useCallback, useMemo } from 'react';
import {
  GripVertical,
  ArrowRight,
  Archive,
  RotateCcw,
  Sparkles,
  Plus,
  Trash2,
  Loader2,
  CheckCircle2,
  GitBranch,
  Settings,
  RefreshCw,
  ChevronUp,
  ArrowLeftRight,
  Layers,
  Code2,
  LayoutGrid,
  X,
} from 'lucide-react';
import { api } from '../utils/api';
import DockWorkspace from './DockWorkspace';
import PdfTab from './PdfTab';
import HistoryTab from './HistoryTab';
import {
  createOutlineInitialLayout,
  activateTabInLayout,
  dropTabOnPane,
  removeTabFromLayout,
  updateSplitRatio,
  openTabInPane,
  getAllOpenTabIds,
} from '../utils/layoutTree';

const EDGE_COLORS = ['#0d9488', '#d97706', '#2563eb', '#9333ea', '#e11d48', '#059669'];
const OUTLINE_LAYOUT_KEY = (proj) => `texflow-outline-layout-v1:${proj}`;

const OUTLINE_TABS_META = {
  'outline-blocks': { id: 'outline-blocks', type: 'outline-blocks', title: 'Outline Blocks' },
  'outline-pdf': { id: 'outline-pdf', type: 'compiled-pdf', title: 'Compiled PDF', path: 'main.pdf' },
  'outline-controls': { id: 'outline-controls', type: 'outline-controls', title: 'Add Content & Links' },
  'outline-history': { id: 'outline-history', type: 'history', title: 'History' },
};

function loadSavedOutlineLayout(project) {
  try {
    const raw = localStorage.getItem(OUTLINE_LAYOUT_KEY(project));
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && getAllOpenTabIds(parsed).length > 0) return parsed;
    }
  } catch {
    // ignore
  }
  return createOutlineInitialLayout();
}

export default function OutlineWorkspace({
  project,
  projectMeta,
  conferenceCorpus,
  authorName,
  compiling = false,
  pdfRefreshVersion = 1,
  historyRefresh = 1,
  openHistorySignal = 0,
  activeRewriteJob = null,
  outlineSyncPayload = null,
  onCompile,
  onAddAiSnip,
  onSynctexClick,
  onOpenConferenceSettings,
  onOutlineRewrittenInPlace,
  onHistoryRestoredInOutline,
  onFinishedOutline,
  onCancelToEdit,
  onNotify,
}) {
  const [outline, setOutline] = useState(null);
  const [loading, setLoading] = useState(true);
  const [savingDraft, setSavingDraft] = useState(false);
  const [serverRewriteJob, setServerRewriteJob] = useState(activeRewriteJob);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setServerRewriteJob(activeRewriteJob);
  }, [activeRewriteJob]);

  // Sync updated blocks automatically when a background rewrite finishes over WebSocket
  useEffect(() => {
    if (outlineSyncPayload?.outline) {
      setOutline(outlineSyncPayload.outline);
      setSelectedBlockIds(new Set());
      setSelectionAnchorId(null);
      setOutlinePdfJump(null);
    }
  }, [outlineSyncPayload]);

  // 3-column dockable tab layout (persisted per project)
  const [dockLayout, setDockLayout] = useState(() => loadSavedOutlineLayout(project));
  const [focusedPaneId, setFocusedPaneId] = useState('pane-outline-blocks');

  useEffect(() => {
    setDockLayout(loadSavedOutlineLayout(project));
  }, [project]);

  // Open History as a dockable tab right inside Organize Mode when user clicks History in topbar
  useEffect(() => {
    if (!openHistorySignal) return;
    setDockLayout((prev) => openTabInPane(prev, 'outline-history', 'pane-outline-pdf'));
  }, [openHistorySignal]);

  useEffect(() => {
    try {
      if (dockLayout && getAllOpenTabIds(dockLayout).length > 0) {
        localStorage.setItem(OUTLINE_LAYOUT_KEY(project), JSON.stringify(dockLayout));
      }
    } catch {
      // ignore
    }
  }, [project, dockLayout]);

  // Single & Group block selection (plain click, Ctrl/Cmd+click toggle, Shift+click range) + synced Compiled PDF jump
  const [selectedBlockIds, setSelectedBlockIds] = useState(() => new Set());
  const [selectionAnchorId, setSelectionAnchorId] = useState(null);
  const [outlinePdfJump, setOutlinePdfJump] = useState(null);

  // Drag & drop state for outline concept cards (supports dragging a single block OR a multi-selected group!)
  const [dragBlockIds, setDragBlockIds] = useState([]);
  const [dragOverBlockId, setDragOverBlockId] = useState(null);
  const [dragOverAside, setDragOverAside] = useState(false);

  // Expanded raw LaTeX previews
  const [expandedBlockIds, setExpandedBlockIds] = useState(() => new Set());

  // One-way Skip Connection creator state
  const [edgeFromId, setEdgeFromId] = useState('');
  const [edgeToId, setEdgeToId] = useState('');
  const [edgeNote, setEdgeNote] = useState('');
  const [hoveredEdgeId, setHoveredEdgeId] = useState(null);
  const [hoveredBlockId, setHoveredBlockId] = useState(null);

  // Add AI content block state (Neon High)
  const [newBlockDesc, setNewBlockDesc] = useState('');
  const [newBlockKind, setNewBlockKind] = useState('concept');
  const [generatingBlock, setGeneratingBlock] = useState(false);

  // Apply / Rewrite state
  const [applyingMode, setApplyingMode] = useState(null); // null | 'rewrite-stay' | 'rewrite-exit' | 'order-only'

  // SVG directed arrow geometry measurements & smooth drag edge auto-scroll
  const blocksScrollRef = useRef(null);
  const autoScrollVelRef = useRef(0);
  const autoScrollRafRef = useRef(null);
  const listWrapRef = useRef(null);
  const cardRefs = useRef(new Map());
  const [cardCenters, setCardCenters] = useState({});
  const [listHeight, setListHeight] = useState(400);
  const saveTimerRef = useRef(null);

  const stopAutoScroll = useCallback(() => {
    autoScrollVelRef.current = 0;
    if (autoScrollRafRef.current) {
      cancelAnimationFrame(autoScrollRafRef.current);
      autoScrollRafRef.current = null;
    }
  }, []);

  const updateDragAutoScroll = useCallback(
    (clientY) => {
      const container = blocksScrollRef.current;
      if (!container) return;
      const rect = container.getBoundingClientRect();
      const hotZone = 90;
      const maxSpeed = 18;
      let vel = 0;

      if (clientY < rect.top + hotZone) {
        const ratio = Math.min(1, Math.max(0, (rect.top + hotZone - clientY) / hotZone));
        vel = -Math.max(3, Math.round(ratio * ratio * maxSpeed));
      } else if (clientY > rect.bottom - hotZone) {
        const ratio = Math.min(1, Math.max(0, (clientY - (rect.bottom - hotZone)) / hotZone));
        vel = Math.max(3, Math.round(ratio * ratio * maxSpeed));
      }

      autoScrollVelRef.current = vel;
      if (vel !== 0 && !autoScrollRafRef.current) {
        const tick = () => {
          const el = blocksScrollRef.current;
          const v = autoScrollVelRef.current;
          if (!el || v === 0) {
            autoScrollRafRef.current = null;
            return;
          }
          el.scrollTop += v;
          autoScrollRafRef.current = requestAnimationFrame(tick);
        };
        autoScrollRafRef.current = requestAnimationFrame(tick);
      } else if (vel === 0 && autoScrollRafRef.current) {
        cancelAnimationFrame(autoScrollRafRef.current);
        autoScrollRafRef.current = null;
      }
    },
    []
  );

  useEffect(() => {
    return () => stopAutoScroll();
  }, [stopAutoScroll]);

  const loadOutline = useCallback(
    async (reparse = false) => {
      setLoading(true);
      try {
        const res = await api.getOutline(project, reparse);
        if (res?.outline) {
          setOutline(res.outline);
        }
        if (res?.rewriteJob?.running) {
          setServerRewriteJob(res.rewriteJob);
        }
      } catch (err) {
        onNotify?.(err.message, 'error');
      } finally {
        setLoading(false);
      }
    },
    [project, onNotify]
  );

  useEffect(() => {
    loadOutline(false);
  }, [loadOutline]);

  const persistOutlineDraft = useCallback(
    (nextOutline) => {
      setOutline(nextOutline);
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
      saveTimerRef.current = setTimeout(() => {
        setSavingDraft(true);
        api
          .saveOutline(project, nextOutline)
          .catch(() => {})
          .finally(() => setSavingDraft(false));
      }, 450);
    },
    [project]
  );

  const activeBlocks = useMemo(
    () => (outline?.blocks || []).filter((b) => b.status !== 'aside'),
    [outline?.blocks]
  );
  const asideBlocks = useMemo(
    () => (outline?.blocks || []).filter((b) => b.status === 'aside'),
    [outline?.blocks]
  );
  const edges = outline?.edges || [];

  const activeIndexById = useMemo(() => {
    const map = new Map();
    activeBlocks.forEach((b, idx) => map.set(b.id, idx));
    return map;
  }, [activeBlocks]);

  const blockById = useMemo(() => {
    const map = new Map();
    (outline?.blocks || []).forEach((b) => map.set(b.id, b));
    return map;
  }, [outline?.blocks]);

  const activeEdges = useMemo(
    () =>
      edges.filter(
        (e) =>
          activeIndexById.has(e.fromId) &&
          activeIndexById.has(e.toId) &&
          e.fromId !== e.toId
      ),
    [edges, activeIndexById]
  );

  useEffect(() => {
    if (activeBlocks.length >= 2) {
      if (!edgeFromId || !activeIndexById.has(edgeFromId)) {
        setEdgeFromId(activeBlocks[0].id);
      }
      if (!edgeToId || !activeIndexById.has(edgeToId) || edgeToId === edgeFromId) {
        const other = activeBlocks.find((b) => b.id !== (edgeFromId || activeBlocks[0].id));
        if (other) setEdgeToId(other.id);
      }
    }
  }, [activeBlocks, activeIndexById, edgeFromId, edgeToId]);

  const measurePositions = useCallback(() => {
    const wrap = listWrapRef.current;
    if (!wrap) return;
    const wrapRect = wrap.getBoundingClientRect();
    const next = {};
    for (const blk of activeBlocks) {
      const el = cardRefs.current.get(blk.id);
      if (!el) continue;
      const r = el.getBoundingClientRect();
      next[blk.id] = {
        y: r.top - wrapRect.top + r.height / 2,
        top: r.top - wrapRect.top,
        h: r.height,
      };
    }
    setCardCenters(next);
    setListHeight(Math.max(300, wrap.scrollHeight));
  }, [activeBlocks]);

  useEffect(() => {
    measurePositions();
    const t = setTimeout(measurePositions, 90);
    window.addEventListener('resize', measurePositions);
    return () => {
      clearTimeout(t);
      window.removeEventListener('resize', measurePositions);
    };
  }, [measurePositions, expandedBlockIds, edges.length, dockLayout]);

  // Click any outline block -> supports plain click, Ctrl/Cmd+click (toggle), Shift+click (range), and highlights PDF!
  const handleSelectBlockAndHighlightPdf = useCallback(
    async (blk, e = null) => {
      if (!blk) return;

      const isShift = Boolean(e?.shiftKey);
      const isToggle = Boolean(e?.ctrlKey || e?.metaKey);

      if (isShift && selectionAnchorId && activeIndexById.has(selectionAnchorId) && activeIndexById.has(blk.id)) {
        const a = activeIndexById.get(selectionAnchorId);
        const b = activeIndexById.get(blk.id);
        const lo = Math.min(a, b);
        const hi = Math.max(a, b);
        const rangeIds = activeBlocks.slice(lo, hi + 1).map((item) => item.id);
        setSelectedBlockIds((prev) => {
          const next = isToggle ? new Set(prev) : new Set();
          rangeIds.forEach((id) => next.add(id));
          return next;
        });
      } else if (isToggle) {
        setSelectedBlockIds((prev) => {
          const next = new Set(prev);
          if (next.has(blk.id)) next.delete(blk.id);
          else next.add(blk.id);
          return next;
        });
        setSelectionAnchorId(blk.id);
      } else {
        setSelectedBlockIds(new Set([blk.id]));
        setSelectionAnchorId(blk.id);
      }

      // Ensure Compiled PDF tab is visible/active if user docked it into a tab stack
      setDockLayout((prev) => openTabInPane(prev, 'outline-pdf', 'pane-outline-pdf'));

      const highlightText =
        blk.highlightText ||
        String(blk.latex || '')
          .replace(/\\(?:section|subsection|paragraph|label)\*?\{[^}]*\}/g, ' ')
          .replace(/\\[a-zA-Z@]+\*?(?:\[[^\]]*\])?/g, ' ')
          .replace(/[{}]/g, ' ')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 150) ||
        blk.preview ||
        blk.title;

      // Try exact SyncTeX forward jump first (gives exact PDF page + coordinates)
      if (blk.startLine) {
        try {
          const st = await api.synctexView(project, {
            texFile: outline?.mainFile || 'main.tex',
            line: blk.startLine,
            pdfFile: 'main.pdf',
          });
          if (st?.page) {
            setOutlinePdfJump({
              pdfPath: 'main.pdf',
              pageNumber: st.page,
              synctexBox: st.box || null,
              highlightText,
              preferTextHighlight: true,
              section: blk.title,
              ts: Date.now(),
            });
            return;
          }
        } catch {
          // fall through to PDF full-text search
        }
      }

      // Fallback: let PdfTab locate best matching page by highlightText automatically
      setOutlinePdfJump({
        pdfPath: 'main.pdf',
        pageNumber: null,
        highlightText,
        preferTextHighlight: true,
        section: blk.title,
        ts: Date.now(),
      });
    },
    [project, outline?.mainFile, selectionAnchorId, activeIndexById, activeBlocks]
  );

  // Move single block OR multi-selected group of blocks before targetId (preserving their relative order)
  const moveBlocksBefore = (sourceIds, targetId) => {
    const ids = Array.isArray(sourceIds) ? sourceIds.filter(Boolean) : sourceIds ? [sourceIds] : [];
    if (!outline || ids.length === 0 || ids.includes(targetId)) return;
    const idSet = new Set(ids);
    const moving = outline.blocks
      .filter((b) => idSet.has(b.id))
      .map((b) => ({ ...b, status: 'active' }));
    if (moving.length === 0) return;
    const remaining = outline.blocks.filter((b) => !idSet.has(b.id));
    const toIdx = remaining.findIndex((b) => b.id === targetId);
    if (toIdx === -1) remaining.push(...moving);
    else remaining.splice(toIdx, 0, ...moving);
    persistOutlineDraft({ ...outline, blocks: remaining });
  };

  const setBlocksStatus = (targetIds, status) => {
    if (!outline) return;
    const idSet = new Set(Array.isArray(targetIds) ? targetIds : [targetIds]);
    const nextBlocks = outline.blocks.map((b) => (idSet.has(b.id) ? { ...b, status } : b));
    if (status === 'aside') {
      setSelectedBlockIds((prev) => {
        const next = new Set(prev);
        idSet.forEach((id) => next.delete(id));
        return next;
      });
    }
    persistOutlineDraft({ ...outline, blocks: nextBlocks });
  };

  const updateBlockLatex = (blockId, latex) => {
    if (!outline) return;
    const cleanPrev = latex
      .replace(/\\(?:section|subsection|paragraph)\*?\{[^}]*\}/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 180);
    const nextBlocks = outline.blocks.map((b) =>
      b.id === blockId ? { ...b, latex, preview: cleanPrev, highlightText: cleanPrev } : b
    );
    persistOutlineDraft({ ...outline, blocks: nextBlocks });
  };

  const deleteBlock = (blockId) => {
    if (!outline) return;
    const nextBlocks = outline.blocks.filter((b) => b.id !== blockId);
    const nextEdges = edges.filter((e) => e.fromId !== blockId && e.toId !== blockId);
    setSelectedBlockIds((prev) => {
      const next = new Set(prev);
      next.delete(blockId);
      return next;
    });
    persistOutlineDraft({ ...outline, blocks: nextBlocks, edges: nextEdges });
  };

  const handleAddEdge = (e) => {
    e?.preventDefault();
    if (!outline || !edgeFromId || !edgeToId || edgeFromId === edgeToId) {
      onNotify?.('Pick two different active blocks for a skip connection.', 'info');
      return;
    }
    if (!edgeNote.trim()) {
      onNotify?.('Describe what the source block should say about the target block.', 'info');
      return;
    }
    const newEdge = {
      id: `edge-${Date.now().toString(36)}`,
      fromId: edgeFromId,
      toId: edgeToId,
      note: edgeNote.trim(),
    };
    persistOutlineDraft({ ...outline, edges: [...edges, newEdge] });
    setEdgeNote('');
  };

  const reverseEdge = (edgeId) => {
    if (!outline) return;
    const nextEdges = edges.map((e) =>
      e.id === edgeId ? { ...e, fromId: e.toId, toId: e.fromId } : e
    );
    persistOutlineDraft({ ...outline, edges: nextEdges });
  };

  const deleteEdge = (edgeId) => {
    if (!outline) return;
    persistOutlineDraft({ ...outline, edges: edges.filter((e) => e.id !== edgeId) });
  };

  const handleGenerateAiBlock = async (e) => {
    e?.preventDefault();
    if (!newBlockDesc.trim() || generatingBlock) return;
    setGeneratingBlock(true);
    try {
      const res = await api.generateOutlineBlock(project, {
        conference: projectMeta?.conference || '',
        description: newBlockDesc.trim(),
        kind: newBlockKind,
        existingBlocks: outline?.blocks || [],
        edges,
      });
      if (res?.handoff) {
        onNotify?.('Switch to Gemini Direct or API in AI Settings to generate outline blocks automatically.', 'info');
      } else if (res?.block && outline) {
        const nextBlocks = [...outline.blocks, res.block];
        persistOutlineDraft({ ...outline, blocks: nextBlocks });
        setNewBlockDesc('');
        setExpandedBlockIds((prev) => new Set([...prev, res.block.id]));
        onNotify?.(
          `Added AI block "${res.block.title}" styled for ${projectMeta?.conference || 'your conference'} (${res.corpusPaperCount || 0} top-cited papers in prompt).`,
          'success'
        );
      }
    } catch (err) {
      onNotify?.(err.message, 'error');
    } finally {
      setGeneratingBlock(false);
    }
  };

  /**
   * Apply Outline:
   *  - mode = 'rewrite-stay': Neon High rewrites whole paper, saves Pre/Post History milestones,
   *                           re-parses rewritten paper with Neon High, recompiles PDF, and STAYS in Organize Mode!
   *  - mode = 'rewrite-exit': Neon High rewrites whole paper, saves Pre/Post History milestones,
   *                           recompiles PDF, and exits to Edit Mode!
   *  - mode = 'order-only':   Direct structural reassembly (saves History) and exits to Edit Mode!
   */
  const effectiveJob = activeRewriteJob?.running ? activeRewriteJob : serverRewriteJob?.running ? serverRewriteJob : null;
  const isBusyApplying = Boolean(applyingMode || effectiveJob?.running);

  const handleApplyOutline = async (mode = 'rewrite-exit') => {
    if (!outline || isBusyApplying) return;
    if (activeBlocks.length === 0) {
      onNotify?.('Keep at least one active block in your outline.', 'error');
      return;
    }
    const rewriteWholePaper = mode !== 'order-only';
    const stayInOutline = mode === 'rewrite-stay';

    setApplyingMode(mode);
    try {
      const res = await api.applyOutline(project, {
        conference: projectMeta?.conference || '',
        outline,
        rewriteWholePaper,
        reparseWithAi: stayInOutline && rewriteWholePaper,
        author: authorName,
      });

      // If user switched to another project mid-rewrite, WebSocket already handled syncing & notification!
      if (!mountedRef.current) return;

      if (stayInOutline) {
        if (res.outline) setOutline(res.outline);
        setSelectedBlockIds(new Set());
        setSelectionAnchorId(null);
        setOutlinePdfJump(null);
        onOutlineRewrittenInPlace?.(res);
        onNotify?.(
          `Rewrote whole paper, re-parsed (${res.outline?.blocks?.filter((b) => b.status !== 'aside').length || 0} blocks), and recompiled PDF! Saved in History.`,
          'success'
        );
      } else {
        onNotify?.(
          res.aiRewritten
            ? `Neon High rewrote whole paper, saved History milestones, and recompiled PDF!`
            : `Applied outline order (${res.activeCount} active, ${res.asideCount} aside) & saved in History.`,
          'success'
        );
        onFinishedOutline?.(res);
      }
    } catch (err) {
      if (mountedRef.current) onNotify?.(err.message, 'error');
    } finally {
      if (mountedRef.current) setApplyingMode(null);
    }
  };

  const toggleExpand = (id) => {
    setExpandedBlockIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleRestoreHistoryInOutline = useCallback(
    async (targetHash, filePath = null) => {
      const res = await api.restoreOutlineHistory(project, {
        targetHash,
        filePath,
        currentOutline: outline,
        author: authorName,
      });
      if (res?.outline) {
        setOutline(res.outline);
      }
      setSelectedBlockIds(new Set());
      setSelectionAnchorId(null);
      setOutlinePdfJump(null);
      onHistoryRestoredInOutline?.(res);
      onNotify?.(
        res.usedCachedParse
          ? `Saved current order to History & restored version ${targetHash.slice(0, 7)} with its exact saved outline parse.`
          : `Saved current order to History & restored version ${targetHash.slice(0, 7)} (parsed with Neon High).`,
        'success'
      );
    },
    [project, outline, authorName, onHistoryRestoredInOutline, onNotify]
  );

  const handleCloseDockTab = (tabId) => {
    const remaining = getAllOpenTabIds(dockLayout);
    if (remaining.length <= 1) return; // keep at least 1 pane open
    setDockLayout((prev) => removeTabFromLayout(prev, tabId));
  };

  const handleResetDockLayout = () => {
    const fresh = createOutlineInitialLayout();
    setDockLayout(fresh);
    try {
      localStorage.setItem(OUTLINE_LAYOUT_KEY(project), JSON.stringify(fresh));
    } catch {
      // ignore
    }
  };

  // Render each of the 3 dockable Outline Mode tabs
  const renderDockTabContent = (tab) => {
    if (tab.id === 'outline-blocks') {
      const selectedActiveIds = activeBlocks
        .filter((b) => selectedBlockIds.has(b.id))
        .map((b) => b.id);

      return (
        <div
          ref={blocksScrollRef}
          className="outline-pane-scroll"
          onDragOver={(e) => {
            if (dragBlockIds.length === 0) return;
            e.preventDefault();
            updateDragAutoScroll(e.clientY);
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget)) {
              stopAutoScroll();
            }
          }}
          onDrop={() => {
            stopAutoScroll();
          }}
        >
          <div className="outline-col-title" style={{ marginBottom: 8 }}>
            <span>Concept Blocks (Click → PDF · Shift/Ctrl+Click → Group)</span>
            <span className="mono" style={{ fontSize: 10.5, fontWeight: 500, color: 'var(--text-muted)' }}>
              {activeBlocks.length} active
            </span>
          </div>

          {selectedActiveIds.length > 1 && (
            <div
              className="info-banner"
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
                padding: '6px 10px',
                marginBottom: 8,
                fontSize: 11.5,
              }}
            >
              <span>
                <strong>{selectedActiveIds.length} blocks selected</strong> — drag any selected block to reorder the
                group together or drop into Put Aside.
              </span>
              <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexShrink: 0 }}>
                <button
                  type="button"
                  className="btn btn-sm"
                  style={{ height: 22, padding: '0 8px', fontSize: 10.5 }}
                  onClick={() => setBlocksStatus(selectedActiveIds, 'aside')}
                >
                  <Archive size={11} /> Put {selectedActiveIds.length} Aside
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  style={{ height: 22, padding: '0 6px', fontSize: 10.5 }}
                  onClick={() => {
                    setSelectedBlockIds(new Set());
                    setSelectionAnchorId(null);
                  }}
                >
                  <X size={11} /> Clear
                </button>
              </div>
            </div>
          )}

          <div
            ref={listWrapRef}
            className="outline-flow-canvas"
            onDragOver={(e) => {
              if (dragBlockIds.length > 0) e.preventDefault();
            }}
          >
            <div className="outline-block-stack">
              {activeBlocks.length === 0 ? (
                <div className="info-banner">
                  No active blocks. Drag a block back from <strong>Put Aside</strong> or generate one with AI.
                </div>
              ) : (
                activeBlocks.map((blk, idx) => {
                  const outgoing = activeEdges.filter((e) => e.fromId === blk.id);
                  const incoming = activeEdges.filter((e) => e.toId === blk.id);
                  const isExpanded = expandedBlockIds.has(blk.id);
                  const isSelected = selectedBlockIds.has(blk.id);
                  const isHighlighted =
                    isSelected ||
                    hoveredBlockId === blk.id ||
                    (hoveredEdgeId &&
                      activeEdges.some(
                        (e) => e.id === hoveredEdgeId && (e.fromId === blk.id || e.toId === blk.id)
                      ));

                  return (
                    <div
                      key={blk.id}
                      ref={(el) => {
                        if (el) cardRefs.current.set(blk.id, el);
                        else cardRefs.current.delete(blk.id);
                      }}
                      draggable
                      style={{ userSelect: isExpanded ? 'auto' : 'none' }}
                      onClick={(e) => {
                        if (e.target.closest('button, textarea, input, select')) return;
                        handleSelectBlockAndHighlightPdf(blk, e);
                      }}
                      onDragStart={(e) => {
                        const group =
                          selectedBlockIds.has(blk.id) && selectedActiveIds.length > 1
                            ? selectedActiveIds
                            : [blk.id];
                        setDragBlockIds(group);
                        e.dataTransfer.effectAllowed = 'move';
                        e.dataTransfer.setData('text/plain', JSON.stringify(group));
                      }}
                      onDragOver={(e) => {
                        if (dragBlockIds.length === 0) return;
                        e.preventDefault();
                        if (!dragBlockIds.includes(blk.id)) setDragOverBlockId(blk.id);
                      }}
                      onDragLeave={() => {
                        if (dragOverBlockId === blk.id) setDragOverBlockId(null);
                      }}
                      onDrop={(e) => {
                        if (dragBlockIds.length === 0) return;
                        e.preventDefault();
                        let srcIds = dragBlockIds;
                        if (srcIds.length === 0) {
                          try {
                            const parsed = JSON.parse(e.dataTransfer.getData('text/plain') || '[]');
                            srcIds = Array.isArray(parsed) ? parsed : [parsed];
                          } catch {
                            srcIds = [e.dataTransfer.getData('text/plain')].filter(Boolean);
                          }
                        }
                        if (srcIds.length > 0 && !srcIds.includes(blk.id)) {
                          moveBlocksBefore(srcIds, blk.id);
                        }
                        setDragBlockIds([]);
                        setDragOverBlockId(null);
                        stopAutoScroll();
                      }}
                      onDragEnd={() => {
                        setDragBlockIds([]);
                        setDragOverBlockId(null);
                        setDragOverAside(false);
                        stopAutoScroll();
                      }}
                      onMouseEnter={() => setHoveredBlockId(blk.id)}
                      onMouseLeave={() => setHoveredBlockId(null)}
                      className={`outline-block-card ${dragOverBlockId === blk.id ? 'drag-target' : ''} ${
                        isHighlighted ? 'edge-highlight' : ''
                      } ${isSelected ? 'selected-block' : ''}`}
                    >
                      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 7 }}>
                        <div className="outline-drag-handle" title="Drag to reorder (or drag selected group together)">
                          <GripVertical size={14} />
                        </div>

                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: 5,
                              flexWrap: 'wrap',
                              marginBottom: 4,
                            }}
                          >
                            <div style={{ display: 'flex', alignItems: 'center', gap: 5, minWidth: 0, flexWrap: 'wrap' }}>
                              <span className="badge badge-accent mono" style={{ fontWeight: 700, fontSize: 10 }}>
                                #{idx + 1}
                              </span>
                              {blk.sectionTitle && (
                                <span
                                  className="badge"
                                  style={{
                                    maxWidth: 155,
                                    overflow: 'hidden',
                                    textOverflow: 'ellipsis',
                                    whiteSpace: 'nowrap',
                                    fontWeight: 600,
                                    fontSize: 10,
                                  }}
                                  title={blk.sectionTitle}
                                >
                                  {blk.sectionTitle}
                                </span>
                              )}
                              <span className="badge" style={{ textTransform: 'capitalize', opacity: 0.85, fontSize: 10 }}>
                                {blk.aiGenerated ? 'AI' : blk.kind}
                              </span>
                              <strong style={{ fontSize: 12, lineHeight: 1.25 }}>{blk.title}</strong>
                            </div>

                            <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                              <button
                                type="button"
                                className={`btn btn-sm ${isExpanded ? 'btn-primary' : ''}`}
                                style={{ height: 22, padding: '0 7px', fontSize: 10.5 }}
                                title={isExpanded ? 'Hide raw LaTeX' : 'Expand & edit raw LaTeX of this block'}
                                onClick={() => toggleExpand(blk.id)}
                              >
                                {isExpanded ? <ChevronUp size={11} /> : <Code2 size={11} />}
                                {isExpanded ? 'Hide TeX' : 'TeX'}
                              </button>
                              <button
                                type="button"
                                className="btn btn-sm btn-soft"
                                style={{ height: 22, padding: '0 7px', fontSize: 10.5 }}
                                title="Add one-way skip link FROM this block"
                                onClick={() => {
                                  setEdgeFromId(blk.id);
                                  const other = activeBlocks.find((b) => b.id !== blk.id);
                                  if (other && edgeToId === blk.id) setEdgeToId(other.id);
                                  setDockLayout((prev) => openTabInPane(prev, 'outline-controls', 'pane-outline-controls'));
                                }}
                              >
                                <GitBranch size={10} /> Link→
                              </button>
                              <button
                                type="button"
                                className="btn btn-sm"
                                style={{ height: 22, padding: '0 7px', fontSize: 10.5 }}
                                title={
                                  isSelected && selectedActiveIds.length > 1
                                    ? `Put all ${selectedActiveIds.length} selected blocks aside`
                                    : 'Put block aside (excluded from rewrite)'
                                }
                                onClick={() =>
                                  setBlocksStatus(
                                    isSelected && selectedActiveIds.length > 1 ? selectedActiveIds : [blk.id],
                                    'aside'
                                  )
                                }
                              >
                                <Archive size={10} /> Aside
                              </button>
                            </div>
                          </div>

                          <div
                            style={{
                              fontSize: 11,
                              color: 'var(--text-secondary)',
                              lineHeight: 1.38,
                              display: '-webkit-box',
                              WebkitLineClamp: 2,
                              WebkitBoxOrient: 'vertical',
                              overflow: 'hidden',
                            }}
                          >
                            {blk.preview || '(LaTeX block)'}
                          </div>

                          {(outgoing.length > 0 || incoming.length > 0) && (
                            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 5 }}>
                              {outgoing.map((e) => {
                                const tgtIdx = (activeIndexById.get(e.toId) ?? 0) + 1;
                                const tgtTitle = blockById.get(e.toId)?.title || e.toId;
                                return (
                                  <span
                                    key={e.id}
                                    className="badge badge-warning"
                                    style={{ fontSize: 9.5, maxWidth: '100%' }}
                                    onMouseEnter={() => setHoveredEdgeId(e.id)}
                                    onMouseLeave={() => setHoveredEdgeId(null)}
                                  >
                                    → #{tgtIdx} ({tgtTitle.slice(0, 16)}): “{e.note.slice(0, 42)}
                                    {e.note.length > 42 ? '…' : ''}”
                                  </span>
                                );
                              })}
                              {incoming.map((e) => {
                                const srcIdx = (activeIndexById.get(e.fromId) ?? 0) + 1;
                                return (
                                  <span
                                    key={e.id}
                                    className="badge"
                                    style={{ fontSize: 9.5 }}
                                    onMouseEnter={() => setHoveredEdgeId(e.id)}
                                    onMouseLeave={() => setHoveredEdgeId(null)}
                                  >
                                    ← from #{srcIdx}
                                  </span>
                                );
                              })}
                            </div>
                          )}

                          {isExpanded && (
                            <div style={{ marginTop: 7 }}>
                              <textarea
                                className="textarea mono"
                                rows={6}
                                style={{ fontSize: 10.5 }}
                                value={blk.latex}
                                onChange={(e) => updateBlockLatex(blk.id, e.target.value)}
                              />
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            {activeEdges.length > 0 && (
              <svg
                className="outline-edges-svg"
                width={82}
                height={listHeight}
                viewBox={`0 0 82 ${listHeight}`}
              >
                <defs>
                  {EDGE_COLORS.map((col, i) => (
                    <marker
                      key={col}
                      id={`skip-arrow-${i}`}
                      viewBox="0 0 10 10"
                      refX="8"
                      refY="5"
                      markerWidth="6"
                      markerHeight="6"
                      orient="auto-start-reverse"
                    >
                      <path d="M 0 1 L 10 5 L 0 9 z" fill={col} />
                    </marker>
                  ))}
                </defs>
                {activeEdges.map((edge, idx) => {
                  const fromPos = cardCenters[edge.fromId];
                  const toPos = cardCenters[edge.toId];
                  if (!fromPos || !toPos) return null;
                  const colorIdx = idx % EDGE_COLORS.length;
                  const col = EDGE_COLORS[colorIdx];
                  const curveDepth = 22 + (idx % 3) * 18;
                  const y1 = fromPos.y;
                  const y2 = toPos.y;
                  const isActive =
                    hoveredEdgeId === edge.id ||
                    hoveredBlockId === edge.fromId ||
                    hoveredBlockId === edge.toId;
                  const d = `M 4 ${y1} C ${curveDepth} ${y1}, ${curveDepth} ${y2}, 8 ${y2}`;
                  return (
                    <g
                      key={edge.id}
                      style={{ cursor: 'pointer' }}
                      onMouseEnter={() => setHoveredEdgeId(edge.id)}
                      onMouseLeave={() => setHoveredEdgeId(null)}
                    >
                      <path
                        d={d}
                        fill="none"
                        stroke={col}
                        strokeWidth={isActive ? 2.6 : 1.7}
                        strokeOpacity={hoveredEdgeId && !isActive ? 0.25 : 0.9}
                        markerEnd={`url(#skip-arrow-${colorIdx})`}
                      />
                      <circle cx={4} cy={y1} r={isActive ? 3.8 : 2.8} fill={col} />
                      <title>{`#${(activeIndexById.get(edge.fromId) ?? 0) + 1} → #${
                        (activeIndexById.get(edge.toId) ?? 0) + 1
                      }: ${edge.note}`}</title>
                    </g>
                  );
                })}
              </svg>
            )}
          </div>
        </div>
      );
    }

    if (tab.id === 'outline-pdf') {
      return (
        <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
          {compiling && (
            <div
              className="info-banner"
              style={{ margin: '6px 8px 0', padding: '5px 9px', fontSize: 11, display: 'flex', alignItems: 'center', gap: 6 }}
            >
              <Loader2 size={12} className="spin" />
              Compiling <code>main.tex</code> + BibTeX for live Outline PDF sync...
            </div>
          )}
          <div style={{ flex: 1, minHeight: 0 }}>
            <PdfTab
              key={`outline-pdf:${project}`}
              project={project}
              pdfPath="main.pdf"
              isCompiledOutput
              refreshVersion={pdfRefreshVersion}
              pdfJumpTarget={outlinePdfJump}
              onCompile={() => onCompile?.({ backgroundForOutline: true })}
              onAddAiSnip={onAddAiSnip}
              onSynctexClick={onSynctexClick}
            />
          </div>
        </div>
      );
    }

    if (tab.id === 'outline-history') {
      return (
        <HistoryTab
          key={`outline-history:${project}`}
          project={project}
          refreshTrigger={historyRefresh}
          authorName={authorName}
          inOutlineMode
          onOutlineRestore={handleRestoreHistoryInOutline}
          onNotify={onNotify}
        />
      );
    }

    if (tab.id === 'outline-controls') {
      return (
        <div className="outline-pane-scroll" style={{ display: 'flex', flexDirection: 'column', gap: 11 }}>
          {/* 1. Add Content Block with AI (Neon High) */}
          <form onSubmit={handleGenerateAiBlock} className="outline-panel">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, marginBottom: 6 }}>
              <strong style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                <Sparkles size={13} style={{ color: 'var(--accent)' }} />
                Add Content (Neon · High)
              </strong>
              <select
                className="project-select"
                style={{ height: 22, fontSize: 10.5, padding: '0 6px' }}
                value={newBlockKind}
                onChange={(e) => setNewBlockKind(e.target.value)}
              >
                <option value="concept">Concept / Paragraph</option>
                <option value="section">Section</option>
                <option value="subsection">Subsection</option>
                <option value="abstract">Abstract</option>
              </select>
            </div>
            <textarea
              className="textarea"
              rows={3}
              style={{ fontSize: 11.5, marginBottom: 7 }}
              placeholder={`Describe what this new block should cover (Neon High writes it in ${
                projectMeta?.conference || 'your target conference'
              } style using .tex, .bib names & top 10 papers)...`}
              value={newBlockDesc}
              disabled={generatingBlock}
              onChange={(e) => setNewBlockDesc(e.target.value)}
            />
            <button
              type="submit"
              className="btn btn-primary btn-sm"
              style={{ width: '100%' }}
              disabled={generatingBlock || !newBlockDesc.trim()}
            >
              {generatingBlock ? <Loader2 size={12} className="spin" /> : <Plus size={12} />}
              {generatingBlock ? 'Generating Block (Neon High)...' : 'Generate & Add Block'}
            </button>
          </form>

          {/* 2. Directed One-Way Skip Connections */}
          <div className="outline-panel">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
              <strong style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                <GitBranch size={13} style={{ color: 'var(--warm)' }} />
                Directed Skip Links
              </strong>
              <span className="badge" style={{ fontSize: 9.5 }}>
                One-Way (A → B)
              </span>
            </div>

            <form onSubmit={handleAddEdge} style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 8 }}>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr auto 1fr', gap: 4, alignItems: 'center' }}>
                <select
                  className="project-select"
                  style={{ width: '100%', height: 25, fontSize: 10.5 }}
                  value={edgeFromId}
                  onChange={(e) => setEdgeFromId(e.target.value)}
                >
                  {activeBlocks.map((b, i) => (
                    <option key={b.id} value={b.id}>
                      #{i + 1} {b.title.slice(0, 20)}
                    </option>
                  ))}
                </select>
                <ArrowRight size={12} style={{ color: 'var(--warm)' }} />
                <select
                  className="project-select"
                  style={{ width: '100%', height: 25, fontSize: 10.5 }}
                  value={edgeToId}
                  onChange={(e) => setEdgeToId(e.target.value)}
                >
                  {activeBlocks.map((b, i) => (
                    <option key={b.id} value={b.id}>
                      #{i + 1} {b.title.slice(0, 20)}
                    </option>
                  ))}
                </select>
              </div>
              <input
                className="input"
                style={{ height: 27, fontSize: 11 }}
                placeholder="What should Source say about Target?"
                value={edgeNote}
                onChange={(e) => setEdgeNote(e.target.value)}
              />
              <button
                type="submit"
                className="btn btn-sm btn-soft"
                disabled={!edgeNote.trim() || !edgeFromId || !edgeToId || edgeFromId === edgeToId}
              >
                <Plus size={11} /> Add One-Way Link
              </button>
            </form>

            {edges.length === 0 ? (
              <div style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                Connect blocks with one-way arrows (e.g., Intro → Theorem) to guide how Neon High weaves transitions.
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 5, maxHeight: 190, overflowY: 'auto' }}>
                {edges.map((edge, idx) => {
                  const fromBlk = blockById.get(edge.fromId);
                  const toBlk = blockById.get(edge.toId);
                  const fromNum = activeIndexById.has(edge.fromId) ? `#${activeIndexById.get(edge.fromId) + 1}` : 'aside';
                  const toNum = activeIndexById.has(edge.toId) ? `#${activeIndexById.get(edge.toId) + 1}` : 'aside';
                  const col = EDGE_COLORS[idx % EDGE_COLORS.length];
                  return (
                    <div
                      key={edge.id}
                      style={{
                        padding: '5px 7px',
                        borderRadius: 6,
                        background: 'var(--bg-surface)',
                        border: `1px solid ${hoveredEdgeId === edge.id ? col : 'var(--border-subtle)'}`,
                        borderLeft: `3px solid ${col}`,
                        fontSize: 10.5,
                      }}
                      onMouseEnter={() => setHoveredEdgeId(edge.id)}
                      onMouseLeave={() => setHoveredEdgeId(null)}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 4 }}>
                        <span className="mono" style={{ fontWeight: 700, fontSize: 10 }}>
                          {fromNum} {fromBlk?.title?.slice(0, 12) || edge.fromId} → {toNum}{' '}
                          {toBlk?.title?.slice(0, 12) || edge.toId}
                        </span>
                        <div style={{ display: 'flex', gap: 2 }}>
                          <button
                            type="button"
                            className="tab-close-btn"
                            title="Reverse arrow direction"
                            onClick={() => reverseEdge(edge.id)}
                          >
                            <ArrowLeftRight size={10} />
                          </button>
                          <button
                            type="button"
                            className="tab-close-btn"
                            title="Remove link"
                            onClick={() => deleteEdge(edge.id)}
                          >
                            <Trash2 size={10} />
                          </button>
                        </div>
                      </div>
                      <div style={{ color: 'var(--text-secondary)', marginTop: 2 }}>{edge.note}</div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* 3. Put Aside (Not Needed) Drop Zone */}
          <div
            className={`outline-panel outline-aside-zone ${dragOverAside ? 'drag-over' : ''}`}
            onDragOver={(e) => {
              if (dragBlockIds.length === 0) return;
              e.preventDefault();
              setDragOverAside(true);
            }}
            onDragLeave={() => setDragOverAside(false)}
            onDrop={(e) => {
              if (dragBlockIds.length === 0) return;
              e.preventDefault();
              let srcIds = dragBlockIds;
              if (srcIds.length === 0) {
                try {
                  const parsed = JSON.parse(e.dataTransfer.getData('text/plain') || '[]');
                  srcIds = Array.isArray(parsed) ? parsed : [parsed];
                } catch {
                  srcIds = [e.dataTransfer.getData('text/plain')].filter(Boolean);
                }
              }
              if (srcIds.length > 0) setBlocksStatus(srcIds, 'aside');
              setDragBlockIds([]);
              setDragOverAside(false);
              stopAutoScroll();
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
              <strong style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                <Archive size={12} style={{ color: 'var(--text-muted)' }} />
                Put Aside (Not Needed)
              </strong>
              <span className="badge mono">{asideBlocks.length}</span>
            </div>

            {asideBlocks.length === 0 ? (
              <div style={{ fontSize: 10.5, color: 'var(--text-muted)', textAlign: 'center', padding: '12px 6px' }}>
                Drag any unneeded block (or selected group) here to omit it from the rewritten paper.
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 220, overflowY: 'auto' }}>
                {asideBlocks.map((blk) => (
                  <div
                    key={blk.id}
                    draggable
                    onDragStart={(e) => {
                      setDragBlockIds([blk.id]);
                      e.dataTransfer.effectAllowed = 'move';
                      e.dataTransfer.setData('text/plain', JSON.stringify([blk.id]));
                    }}
                    className="ref-card"
                    style={{ padding: 7, marginBottom: 0, opacity: 0.85, background: 'var(--bg-surface)' }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 5 }}>
                      <strong style={{ fontSize: 11, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {blk.title}
                      </strong>
                      <div style={{ display: 'flex', gap: 3 }}>
                        <button
                          type="button"
                          className="btn btn-sm btn-soft"
                          style={{ height: 19, padding: '0 5px', fontSize: 9.5 }}
                          onClick={() => setBlocksStatus([blk.id], 'active')}
                        >
                          <RotateCcw size={9} /> Restore
                        </button>
                        <button
                          type="button"
                          className="tab-close-btn"
                          title="Delete permanently"
                          onClick={() => deleteBlock(blk.id)}
                        >
                          <Trash2 size={10} />
                        </button>
                      </div>
                    </div>
                    <div style={{ fontSize: 10, color: 'var(--text-muted)', marginTop: 2 }}>
                      {blk.preview.slice(0, 85)}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      );
    }

    return null;
  };

  if (loading) {
    return (
      <div className="outline-shell" style={{ alignItems: 'center', justifyContent: 'center' }}>
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10, color: 'var(--text-secondary)' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 14, fontWeight: 600 }}>
            <Loader2 size={18} className="spin" style={{ color: 'var(--accent)' }} />
            Parsing manuscript concepts with Gemini Neon (High)...
          </div>
          <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
            Compiling PDF & breaking paragraphs into fine-grained concept blocks with exact lossless LaTeX spans.
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="outline-shell">
      {/* Outline Mode Action Bar */}
      <div className="outline-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <Layers size={15} style={{ color: 'var(--accent)' }} />
            <strong style={{ fontSize: 13.5 }}>Outline & Organize Mode</strong>
          </div>

          <span className="badge badge-accent mono" style={{ fontSize: 10.5 }}>
            {activeBlocks.length} active · {asideBlocks.length} aside · {activeEdges.length} links
          </span>

          {outline?.parsedBy && (
            <span className="badge mono" style={{ fontSize: 10 }} title="Concept parser engine">
              {outline.parsedBy}
            </span>
          )}

          {/* Target Conference Pill with tucked-away gear */}
          <div
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
              padding: '2px 7px',
              borderRadius: 999,
              background: 'var(--bg-subtle)',
              border: '1px solid var(--border-subtle)',
              fontSize: 10.5,
            }}
          >
            <span style={{ fontWeight: 600 }}>{projectMeta?.conference || 'No conference'}</span>
            {conferenceCorpus?.running ? (
              <span style={{ color: 'var(--warm)', display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                <Loader2 size={10} className="spin" />
                {conferenceCorpus.progress?.completed || 0}/{conferenceCorpus.progress?.total || 10}
              </span>
            ) : conferenceCorpus?.ready ? (
              <span style={{ color: 'var(--accent)', display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                <CheckCircle2 size={10} />
                Top {conferenceCorpus.paperCount}
              </span>
            ) : null}
            <button
              type="button"
              className="tab-close-btn"
              style={{ opacity: 0.6 }}
              title="Change target conference or inspect top 10 papers"
              onClick={onOpenConferenceSettings}
            >
              <Settings size={11} />
            </button>
          </div>

          {savingDraft && <span style={{ fontSize: 10, color: 'var(--text-muted)' }}>Saving...</span>}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <button
            type="button"
            className="btn btn-sm btn-ghost btn-icon"
            title="Reset Outline 3-column dockable layout"
            onClick={handleResetDockLayout}
          >
            <LayoutGrid size={13} />
          </button>

          <button
            type="button"
            className="btn btn-sm btn-ghost"
            disabled={isBusyApplying}
            title="Re-parse main.tex into fresh fine-grained concept blocks with Neon High"
            onClick={() => {
              if (window.confirm('Re-parse main.tex with Neon High? Current aside blocks & skip links will reset.')) {
                loadOutline(true);
              }
            }}
          >
            <RefreshCw size={11} /> Re-parse
          </button>

          <button
            type="button"
            className="btn btn-sm"
            disabled={isBusyApplying || activeBlocks.length === 0}
            title="Reassemble block order directly (records History) and go to Edit Mode"
            onClick={() => handleApplyOutline('order-only')}
          >
            {applyingMode === 'order-only' ? <Loader2 size={11} className="spin" /> : null}
            Order Only
          </button>

          <button
            type="button"
            className="btn btn-sm btn-soft"
            disabled={isBusyApplying || activeBlocks.length === 0}
            title="Rewrite the whole paper with Neon High (outline + .bib + top 10 cited), record pre/post History checkpoints, re-parse blocks with Neon High, recompile PDF, and STAY in Organize Mode (continues in background if you switch projects)"
            onClick={() => handleApplyOutline('rewrite-stay')}
          >
            {applyingMode === 'rewrite-stay' || effectiveJob?.mode === 'rewrite-stay' ? (
              <Loader2 size={12} className="spin" />
            ) : (
              <Sparkles size={12} />
            )}
            {applyingMode === 'rewrite-stay' || effectiveJob?.mode === 'rewrite-stay'
              ? effectiveJob?.stage === 'reparsing'
                ? 'Re-Parsing Blocks (Neon High)...'
                : effectiveJob?.stage === 'compiling'
                  ? 'Compiling Updated PDF...'
                  : 'Rewriting Whole Paper (Neon High)...'
              : 'Rewrite & Re-Parse Here'}
          </button>

          <button
            type="button"
            className="btn btn-sm btn-primary"
            disabled={isBusyApplying || activeBlocks.length === 0}
            title="Rewrite the whole paper with Neon High (outline + .bib + top 10 cited), record pre/post History checkpoints, recompile PDF, and return to Edit Mode"
            onClick={() => handleApplyOutline('rewrite-exit')}
          >
            {applyingMode === 'rewrite-exit' || effectiveJob?.mode === 'rewrite-exit' ? (
              <Loader2 size={12} className="spin" />
            ) : (
              <CheckCircle2 size={12} />
            )}
            {applyingMode === 'rewrite-exit' || effectiveJob?.mode === 'rewrite-exit'
              ? effectiveJob?.stage === 'compiling'
                ? 'Compiling Updated PDF...'
                : 'Rewriting (Neon High)...'
              : 'Rewrite → Edit Mode'}
          </button>

          {projectMeta?.outlinedOnce && (
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              disabled={isBusyApplying}
              onClick={onCancelToEdit}
            >
              Exit
            </button>
          )}
        </div>
      </div>

      {effectiveJob?.running && (
        <div
          className="info-banner"
          style={{
            margin: '6px 12px 0',
            padding: '6px 10px',
            fontSize: 11.5,
            display: 'flex',
            alignItems: 'center',
            gap: 7,
          }}
        >
          <Loader2 size={13} className="spin" />
          <span>
            <strong>Neon High running in background for {project}:</strong>{' '}
            {effectiveJob.stage === 'reparsing'
              ? 'Re-parsing rewritten manuscript into fine-grained concept blocks…'
              : effectiveJob.stage === 'compiling'
                ? 'Recompiling main.tex + BibTeX to refresh Compiled PDF…'
                : 'Rewriting whole manuscript from outline, .bib, and top 10 cited papers…'}{' '}
            You can safely switch to another project — this will keep running and refresh your blocks & PDF when done.
          </span>
        </div>
      )}

      {/* 3-Column Freely Dockable Tabs Workspace (Outline Blocks | Compiled PDF | Add Content & Links) */}
      <DockWorkspace
        layout={dockLayout}
        tabsMap={OUTLINE_TABS_META}
        focusedPaneId={focusedPaneId}
        onFocusPane={setFocusedPaneId}
        onActivateTab={(tabId, paneId) => {
          setFocusedPaneId(paneId);
          setDockLayout((prev) => activateTabInLayout(prev, tabId));
        }}
        onCloseTab={handleCloseDockTab}
        onDropTab={(draggedTabId, targetPaneId, zone, insertIndex) => {
          setDockLayout((prev) => dropTabOnPane(prev, draggedTabId, targetPaneId, zone, insertIndex));
        }}
        onSplitTab={(tabId, paneId, dir) => {
          setDockLayout((prev) => dropTabOnPane(prev, tabId, paneId, dir, null));
        }}
        onResizeSplit={(splitId, ratio) => {
          setDockLayout((prev) => updateSplitRatio(prev, splitId, ratio));
        }}
        renderTabContent={renderDockTabContent}
      />
    </div>
  );
}
