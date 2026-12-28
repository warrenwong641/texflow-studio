import fs from 'fs';
import path from 'path';
import { getRefLibraryDir, sanitizeProjectId } from './projectService.js';

export const PASSIVE_BATCH_THRESHOLD = 15;

export const DEFAULT_WEIGHTS = Object.freeze({
  textBm25: 1.0,
  labelBm25: 2.1,
  pinpoint: 22.0,
  cited: 9.5,
  viaRef: 6.5,
  role: 3.2,
});

const WEIGHT_BOUNDS = {
  textBm25: [0.55, 2.0],
  labelBm25: [1.2, 3.6],
  pinpoint: [18.0, 26.0],
  cited: [5.5, 13.5],
  viaRef: [3.5, 9.5],
  role: [1.5, 6.0],
};

const SIGNAL_WEIGHTS = {
  pdf_snip: 2.5,
  post_view_edit: 1.8, // scaled dynamically up to 2.5 by overlapRatio
  pdf_expand: 1.0,
  pdf_dwell: 0.9,
  impression_ignored: -0.2,
};

const memoryCache = new Map(); // projectId -> state

function getStorePath(projectId) {
  return path.join(getRefLibraryDir(projectId), '.ref-adaptation.json');
}

function createEmptyState(projectId) {
  return {
    version: 1,
    projectId: sanitizeProjectId(projectId),
    batchThreshold: PASSIVE_BATCH_THRESHOLD,
    totalSignalsApplied: 0,
    updateCount: 0,
    lastUpdatedAt: null,
    weights: { ...DEFAULT_WEIGHTS },
    pendingEvents: [],
    pdfStats: {}, // pdfName -> { globalScore, byRole: { [role]: score }, counts: { expand, dwell, snip, postEdit, ignored }, lastUsedAt }
    chunkStats: {}, // chunkId -> { score, pdfName, role, count, lastUsedAt }
    recentUpdates: [], // last 10 batch updates
  };
}

function clip(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function normalizeRole(role) {
  const r = String(role || 'other').trim().toLowerCase();
  const valid = new Set([
    'abstract',
    'intro',
    'model',
    'results',
    'achievability',
    'converse',
    'discussion',
    'other',
  ]);
  if (valid.has(r)) return r;
  if (/abstract/.test(r)) return 'abstract';
  if (/intro|background|related/.test(r)) return 'intro';
  if (/model|prelim|setup|notation|problem/.test(r)) return 'model';
  if (/result|main|theorem|comparison|table/.test(r)) return 'results';
  if (/achiev|scheme|construct|protocol|coding/.test(r)) return 'achievability';
  if (/converse|bound|inequal|outer|proof/.test(r)) return 'converse';
  if (/discuss|conclu|remark|open|future/.test(r)) return 'discussion';
  return 'other';
}

function loadState(projectId) {
  const safeId = sanitizeProjectId(projectId);
  if (memoryCache.has(safeId)) return memoryCache.get(safeId);

  const storePath = getStorePath(safeId);
  let state = null;
  try {
    if (fs.existsSync(storePath)) {
      const parsed = JSON.parse(fs.readFileSync(storePath, 'utf8'));
      if (parsed && parsed.version === 1) {
        state = {
          ...createEmptyState(safeId),
          ...parsed,
          batchThreshold: PASSIVE_BATCH_THRESHOLD,
          weights: { ...DEFAULT_WEIGHTS, ...(parsed.weights || {}) },
          pendingEvents: Array.isArray(parsed.pendingEvents) ? parsed.pendingEvents : [],
          pdfStats: parsed.pdfStats && typeof parsed.pdfStats === 'object' ? parsed.pdfStats : {},
          chunkStats: parsed.chunkStats && typeof parsed.chunkStats === 'object' ? parsed.chunkStats : {},
          recentUpdates: Array.isArray(parsed.recentUpdates) ? parsed.recentUpdates : [],
        };
      }
    }
  } catch {
    state = null;
  }

  if (!state) state = createEmptyState(safeId);
  memoryCache.set(safeId, state);
  return state;
}

function saveState(projectId, state) {
  const safeId = sanitizeProjectId(projectId);
  memoryCache.set(safeId, state);
  try {
    const storePath = getStorePath(safeId);
    fs.mkdirSync(path.dirname(storePath), { recursive: true });
    fs.writeFileSync(storePath, JSON.stringify(state, null, 2), 'utf8');
  } catch {
    // non-fatal
  }
}

function normalizePdfName(raw) {
  if (!raw) return '';
  return path.basename(String(raw).replace(/^ref:/i, '').trim());
}

/**
 * Apply a completed batch of >= 15 passive signals into:
 *   Layer A: Per-PDF global & per-section-role affinity + per-chunk memory
 *   Layer B: Bounded pairwise online update of ranking feature weights
 */
function applyPendingBatch(state) {
  const batch = state.pendingEvents.splice(0, state.pendingEvents.length);
  if (batch.length === 0) return null;

  const beforeWeights = { ...state.weights };
  const positiveWithFeatures = [];
  const ignoredWithFeatures = [];

  for (const ev of batch) {
    const pdfName = ev.pdfName;
    const role = ev.role || 'other';
    if (!pdfName) continue;

    if (!state.pdfStats[pdfName]) {
      state.pdfStats[pdfName] = {
        globalScore: 0,
        byRole: {},
        counts: { expand: 0, dwell: 0, snip: 0, postEdit: 0, ignored: 0 },
        lastUsedAt: null,
      };
    }
    const ps = state.pdfStats[pdfName];
    if (!ps.counts) ps.counts = { expand: 0, dwell: 0, snip: 0, postEdit: 0, ignored: 0 };
    if (!ps.byRole) ps.byRole = {};

    let delta = SIGNAL_WEIGHTS[ev.type] ?? 0;
    if (ev.type === 'post_view_edit') {
      const overlap = clip(Number(ev.overlapRatio || 0), 0, 1);
      delta = +(1.5 + overlap * 1.0).toFixed(2); // 1.5 .. 2.5
      ps.counts.postEdit += 1;
    } else if (ev.type === 'pdf_snip') {
      ps.counts.snip += 1;
    } else if (ev.type === 'pdf_expand') {
      ps.counts.expand += 1;
    } else if (ev.type === 'pdf_dwell') {
      ps.counts.dwell += 1;
    } else if (ev.type === 'impression_ignored') {
      ps.counts.ignored += 1;
    }

    // Cap negative drift from passive ignored impressions so one paper can't be buried forever
    const prevGlobal = Number(ps.globalScore || 0);
    const nextGlobal =
      delta < 0 ? Math.max(-4.5, prevGlobal + delta) : Math.min(30, prevGlobal + delta);
    ps.globalScore = +nextGlobal.toFixed(3);

    const prevRole = Number(ps.byRole[role] || 0);
    const nextRole =
      delta < 0 ? Math.max(-3.5, prevRole + delta) : Math.min(24, prevRole + delta);
    ps.byRole[role] = +nextRole.toFixed(3);

    if (delta > 0) {
      ps.lastUsedAt = ev.ts;
    }

    if (ev.chunkId) {
      if (!state.chunkStats[ev.chunkId]) {
        state.chunkStats[ev.chunkId] = { score: 0, pdfName, role, count: 0, lastUsedAt: ev.ts };
      }
      const cs = state.chunkStats[ev.chunkId];
      const nextChunk =
        delta < 0 ? Math.max(-3.5, cs.score + delta) : Math.min(8, cs.score + delta);
      cs.score = +nextChunk.toFixed(3);
      cs.count += 1;
      if (delta > 0) cs.lastUsedAt = ev.ts;
    }

    if (ev.features) {
      if (delta > 0) positiveWithFeatures.push({ ev, delta });
      else if (ev.type === 'impression_ignored') ignoredWithFeatures.push({ ev });
    }
  }

  // Layer B: Online pairwise feature-weight update whenever positive passive events
  // can be contrasted against ignored higher-ranked impressions from the same batch
  if (positiveWithFeatures.length > 0 && ignoredWithFeatures.length > 0) {
    const lr = 0.045;
    const meanFeat = (list, key) =>
      list.reduce((acc, item) => acc + Number(item.ev.features?.[key] || 0), 0) / list.length;

    // Normalize BM25 magnitudes so updates stay balanced across continuous & binary signals
    const normDiff = (key, scale = 1) => {
      const posAvg = meanFeat(positiveWithFeatures, key);
      const negAvg = meanFeat(ignoredWithFeatures, key);
      return clip((posAvg - negAvg) / scale, -1.5, 1.5);
    };

    const nudges = {
      textBm25: normDiff('textScore', 6.0) * lr * 2.2,
      labelBm25: normDiff('labelScore', 3.0) * lr * 3.0,
      cited: normDiff('isCited', 1.0) * lr * 6.0,
      viaRef: normDiff('viaInternalRef', 1.0) * lr * 4.5,
      role: normDiff('roleMatched', 1.0) * lr * 3.5,
    };

    for (const [k, deltaW] of Object.entries(nudges)) {
      const [lo, hi] = WEIGHT_BOUNDS[k];
      state.weights[k] = +clip((state.weights[k] ?? DEFAULT_WEIGHTS[k]) + deltaW, lo, hi).toFixed(3);
    }
  }

  // Lightly prune chunkStats if huge (keep top 600 most-recent/strongest chunks)
  const chunkEntries = Object.entries(state.chunkStats);
  if (chunkEntries.length > 600) {
    chunkEntries.sort((a, b) => (b[1].lastUsedAt || 0) - (a[1].lastUsedAt || 0));
    state.chunkStats = Object.fromEntries(chunkEntries.slice(0, 600));
  }

  state.totalSignalsApplied += batch.length;
  state.updateCount += 1;
  state.lastUpdatedAt = Date.now();

  const updateSummary = {
    version: state.updateCount,
    appliedSignals: batch.length,
    ts: state.lastUpdatedAt,
    weightsBefore: beforeWeights,
    weightsAfter: { ...state.weights },
    signalBreakdown: batch.reduce((acc, e) => {
      acc[e.type] = (acc[e.type] || 0) + 1;
      return acc;
    }, {}),
  };

  state.recentUpdates = [updateSummary, ...(state.recentUpdates || [])].slice(0, 10);
  return updateSummary;
}

/**
 * Record one or more passive behavioral signals.
 * Ranking weights & adaptation scores only update once PASSIVE_BATCH_THRESHOLD (15) passive signals accumulate.
 */
export function recordPassiveSignals(projectId, eventsInput) {
  const safeId = sanitizeProjectId(projectId);
  const state = loadState(safeId);
  const events = Array.isArray(eventsInput) ? eventsInput : [eventsInput];
  const now = Date.now();
  let accepted = 0;

  for (const raw of events) {
    if (!raw || !SIGNAL_WEIGHTS[raw.type]) continue;
    const pdfName = normalizePdfName(raw.pdfName || raw.pdfPath);
    if (!pdfName) continue;

    const role = normalizeRole(raw.role || raw.sectionTitle);
    const chunkId = raw.chunkId ? String(raw.chunkId) : null;

    // Deduplicate rapid duplicate events within 60 seconds
    const isDuplicate = state.pendingEvents.some(
      (p) =>
        p.type === raw.type &&
        p.pdfName === pdfName &&
        p.role === role &&
        p.chunkId === chunkId &&
        now - p.ts < 60000
    );
    if (isDuplicate) continue;

    state.pendingEvents.push({
      type: raw.type,
      pdfName,
      role,
      chunkId,
      overlapRatio: raw.overlapRatio !== undefined ? clip(Number(raw.overlapRatio) || 0, 0, 1) : undefined,
      features: raw.features
        ? {
            textScore: Number(raw.features.textScore || 0),
            labelScore: Number(raw.features.labelScore || 0),
            isCited: raw.features.isCited ? 1 : 0,
            viaInternalRef: raw.features.viaInternalRef ? 1 : 0,
            roleMatched: raw.features.roleMatched ? 1 : 0,
          }
        : null,
      ts: now,
    });
    accepted += 1;
  }

  let batchUpdate = null;
  if (state.pendingEvents.length >= PASSIVE_BATCH_THRESHOLD) {
    batchUpdate = applyPendingBatch(state);
  }

  if (accepted > 0 || batchUpdate) {
    saveState(safeId, state);
  }

  return {
    accepted,
    updated: Boolean(batchUpdate),
    batchUpdate,
    summary: buildPublicSummary(state),
  };
}

/**
 * Compute bounded adaptation boost for a chunk using only the committed (batch-updated) state.
 * Range: [-5.0, +7.5] so it meaningfully personalizes ranking without overriding direct pinpoints (+22).
 */
export function getAdaptationBoostForChunk(state, pdfName, role, chunkId) {
  if (!state || state.updateCount === 0) return { total: 0, roleBoost: 0, globalBoost: 0, chunkBoost: 0 };
  const ps = state.pdfStats?.[pdfName];
  const cs = chunkId ? state.chunkStats?.[chunkId] : null;

  const roleRaw = Number(ps?.byRole?.[role] || 0);
  const globalRaw = Number(ps?.globalScore || 0);
  const chunkRaw = Number(cs?.score || 0);

  const roleBoost = Math.tanh(roleRaw / 4.0) * 4.5; // -4.5 .. +4.5
  const globalBoost = Math.tanh(globalRaw / 8.0) * 2.0; // -2.0 .. +2.0
  const chunkBoost = clip(chunkRaw * 0.5, -2.5, 2.0); // -2.5 .. +2.0

  const total = clip(roleBoost + globalBoost + chunkBoost, -5.0, 7.5);
  return {
    total: +total.toFixed(2),
    roleBoost: +roleBoost.toFixed(2),
    globalBoost: +globalBoost.toFixed(2),
    chunkBoost: +chunkBoost.toFixed(2),
  };
}

/**
 * Summarize top passively-adapted PDFs for a given section role (for AI Match prompt grounding).
 */
export function getTopAdaptedPdfsForRole(state, role, limit = 4) {
  if (!state || state.updateCount === 0) return [];
  const normRole = normalizeRole(role);
  const scored = Object.entries(state.pdfStats || {})
    .map(([pdfName, ps]) => {
      const rScore = Number(ps?.byRole?.[normRole] || 0);
      const gScore = Number(ps?.globalScore || 0);
      const combined = rScore * 1.4 + gScore * 0.4;
      const positiveCount =
        (ps?.counts?.snip || 0) +
        (ps?.counts?.postEdit || 0) +
        (ps?.counts?.expand || 0) +
        (ps?.counts?.dwell || 0);
      return { pdfName, rScore, gScore, combined, positiveCount };
    })
    .filter((x) => x.combined > 0.6 && x.positiveCount > 0)
    .sort((a, b) => b.combined - a.combined)
    .slice(0, limit);
  return scored;
}

export function buildPublicSummary(state) {
  const pdfSummaries = {};
  for (const [pdfName, ps] of Object.entries(state.pdfStats || {})) {
    const topRoles = Object.entries(ps.byRole || {})
      .filter(([r, v]) => r !== 'other' && v > 0.4)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([r]) => r);
    const positiveUses =
      (ps.counts?.snip || 0) +
      (ps.counts?.postEdit || 0) +
      (ps.counts?.expand || 0) +
      (ps.counts?.dwell || 0);
    pdfSummaries[pdfName] = {
      globalScore: ps.globalScore || 0,
      positiveUses,
      counts: ps.counts || {},
      topRoles,
      lastUsedAt: ps.lastUsedAt || null,
    };
  }

  return {
    projectId: state.projectId,
    batchThreshold: PASSIVE_BATCH_THRESHOLD,
    pendingCount: state.pendingEvents.length,
    totalSignalsApplied: state.totalSignalsApplied,
    updateCount: state.updateCount,
    lastUpdatedAt: state.lastUpdatedAt,
    weights: { ...state.weights },
    defaultWeights: { ...DEFAULT_WEIGHTS },
    pdfSummaries,
    recentUpdates: state.recentUpdates || [],
  };
}

export function getAdaptationState(projectId) {
  return loadState(projectId);
}

export function getAdaptationSummary(projectId) {
  return buildPublicSummary(loadState(projectId));
}

export function resetAdaptationState(projectId) {
  const safeId = sanitizeProjectId(projectId);
  const fresh = createEmptyState(safeId);
  saveState(safeId, fresh);
  return buildPublicSummary(fresh);
}
