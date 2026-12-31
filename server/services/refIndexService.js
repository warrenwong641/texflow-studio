import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { getRefLibraryDir, getReferencePapers, listAllFilesFlat, sanitizeProjectId } from './projectService.js';
import { selectReferenceChunksWithGemini, labelRefChunksBatchWithGemini } from './aiService.js';
import {
  getAdaptationState,
  getAdaptationBoostForChunk,
  getTopAdaptedPdfsForRole,
  DEFAULT_WEIGHTS,
} from './refAdaptationService.js';

const execFileAsync = promisify(execFile);
const INDEX_VERSION = 2;
const memoryIndexCache = new Map(); // projectId -> { loadedAt, pdfs }
const activeLabelJobs = new Map(); // projectId -> { running, total, labeled, currentPdf, promise }

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'are', 'was', 'were', 'have', 'has', 'had',
  'been', 'being', 'will', 'would', 'could', 'should', 'can', 'may', 'might', 'must', 'not', 'but', 'all',
  'any', 'both', 'each', 'few', 'more', 'most', 'other', 'some', 'such', 'than', 'too', 'very', 'also',
  'only', 'then', 'when', 'where', 'which', 'while', 'who', 'whom', 'whose', 'why', 'how', 'our', 'their',
  'its', 'they', 'them', 'these', 'those', 'here', 'there', 'using', 'used', 'use', 'based', 'over',
  'under', 'between', 'across', 'through', 'during', 'before', 'after', 'above', 'below', 'given', 'show',
  'shown', 'shows', 'note', 'since', 'thus', 'hence', 'therefore', 'however', 'whereas', 'whereby',
  'section', 'paper', 'work', 'result', 'results', 'following', 'respectively', 'particular', 'general',
  'cite', 'ref', 'label', 'begin', 'end', 'textbf', 'emph', 'item', 'mathcal', 'mathbb', 'text', 'frac',
]);

function stripLatexToWords(raw) {
  return String(raw || '')
    .replace(/%.*$/gm, ' ')
    .replace(/\\cite[a-zA-Z]*\{[^}]*\}/g, ' ')
    .replace(/\\(?:ref|label|eqref)\{[^}]*\}/g, ' ')
    .replace(/\\[a-zA-Z@]+\*?/g, ' ')
    .replace(/[{}$^_~\\()[\],.;:!?'"`+=<>|/*-]/g, ' ')
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !/^\d+$/.test(w) && !STOPWORDS.has(w));
}

function buildTermFreq(text) {
  const words = stripLatexToWords(text);
  const tf = {};
  for (const w of words) {
    tf[w] = (tf[w] || 0) + 1;
  }
  return { tf, length: words.length };
}

export function detectSectionRole(text) {
  const s = String(text || '').toLowerCase();
  if (/\babstract\b/.test(s)) return 'abstract';
  if (/\b(introduction|background|related work|overview|motivation|contributions?)\b/.test(s)) return 'intro';
  if (/\b(system model|problem formulation|preliminaries|problem statement|notation|definitions?|setup|model)\b/.test(s)) {
    return 'model';
  }
  if (/\b(main results?|summary of results|comparisons?)\b/.test(s)) return 'results';
  if (/\b(achievability|scheme|protocol|construction|algorithm|example)\b/.test(s)) return 'achievability';
  if (/\b(converse|outer bound|upper bound|lower bound|proof of theorem|shannon|entropy|peeling|coupling|cut-set)\b/.test(s)) {
    return 'converse';
  }
  if (/\b(discussion|conclusion|concluding|future work|open problem|summary)\b/.test(s)) return 'discussion';
  return 'other';
}

function normalizeHeadingText(raw) {
  // Fix IEEE small-caps pdftotext artifacts like "I. I NTRODUCTION" or "S YSTEM M ODEL"
  return String(raw || '')
    .replace(/\b([A-Z])\s+([A-Z]{2,})\b/g, '$1$2')
    .replace(/\s+/g, ' ')
    .trim();
}

function detectHeadingLine(line) {
  const trimmed = normalizeHeadingText(line);
  if (trimmed.length < 4 || trimmed.length > 95) return null;

  // Skip obvious equations or page headers/numbers
  if (/^\d+$/.test(trimmed) || /^arXiv:/i.test(trimmed)) return null;

  // Abstract
  if (/^abstract\b[:.\s—-]*$/i.test(trimmed) || /^abstract\s*[—:-]\s*/i.test(trimmed)) {
    return 'Abstract';
  }

  // References / Bibliography (stop indexing beyond here)
  if (/^(references|bibliography|acknowledg(e)?ments?)\b/i.test(trimmed) && trimmed.length < 30) {
    return '__REFERENCES__';
  }

  // Roman numeral sections: "I. INTRODUCTION", "II-A. System Model", "III. MAIN RESULTS"
  if (/^(?:[IVX]{1,4})(?:[-.][A-Z0-9]{1,3})?\.?\s+[A-Z][A-Za-z0-9\s,&:/()-]{2,}$/.test(trimmed)) {
    return trimmed;
  }

  // Numbered sections: "1 Introduction", "2.1 System Model", "3.2.1 Achievability"
  if (/^\d+(?:\.\d+){0,2}\.?\s+[A-Z][A-Za-z0-9\s,&:/()-]{2,}$/.test(trimmed)) {
    return trimmed;
  }

  // Lettered subsections: "A. Variable-Download Scheme"
  if (/^[A-G]\.\s+[A-Z][A-Za-z0-9\s,&:/()-]{3,}$/.test(trimmed)) {
    return trimmed;
  }

  // Formal environments: "Theorem 1", "Lemma 3", "Remark 19", "Example 2", "Observation 2", "Definition 1"
  const envMatch = trimmed.match(/^(Theorem|Lemma|Proposition|Corollary|Remark|Example|Observation|Definition)\s+([IVX0-9]+(?:\.[0-9]+)?)/i);
  if (envMatch) {
    const label = `${envMatch[1]} ${envMatch[2]}`;
    const rest = trimmed.slice(envMatch[0].length).replace(/^[\s.:(-]+/, '').slice(0, 42).trim();
    return rest ? `${label} (${rest.replace(/\)+$/, '')})` : label;
  }

  return null;
}

function pickAnchorText(text, section) {
  // Choose a crisp 6-10 word span from the chunk that is easy to find on the PDF page canvas
  const cleaned = String(text || '')
    .replace(/\s+/g, ' ')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const sentences = cleaned.split(/(?<=[.!?])\s+/).filter((s) => s.length >= 24);
  const base = sentences[0] || cleaned || section || '';
  const words = base.split(/\s+/).filter((w) => w.length >= 2);
  return words.slice(0, 9).join(' ').slice(0, 90).trim();
}

async function extractPdfPages(fullPath) {
  try {
    const { stdout } = await execFileAsync('pdftotext', ['-enc', 'UTF-8', fullPath, '-'], {
      maxBuffer: 25 * 1024 * 1024,
      timeout: 20000,
    });
    const rawPages = String(stdout || '').split('\f');
    const pages = [];
    for (let i = 0; i < rawPages.length; i++) {
      const txt = rawPages[i].replace(/\r\n/g, '\n').trim();
      if (!txt && i === rawPages.length - 1) continue;
      pages.push({ pageNumber: i + 1, text: txt });
    }
    return pages;
  } catch {
    return [];
  }
}

function chunkPdfPages(pdfName, pages, citationInfo) {
  const citationKey = citationInfo?.key || path.basename(pdfName, '.pdf');
  const paperTitle = citationInfo?.title || pdfName;
  const pdfPath = `ref:${pdfName}`;

  const chunks = [];
  let currentSection = 'Page 1 / Opening';
  let currentRole = 'abstract';
  let inReferences = false;

  for (const page of pages) {
    if (inReferences) break;
    const lines = page.text.split('\n');
    let buffer = [];
    let chunkSection = currentSection;
    let chunkRole = currentRole;

    const flushBuffer = () => {
      const joined = buffer.join(' ').replace(/\s+/g, ' ').trim();
      buffer = [];
      if (joined.length < 90) return;

      // Split overly long blocks into ~900 char chunks
      const maxLen = 950;
      for (let start = 0; start < joined.length && chunks.length < 48; start += maxLen) {
        const piece = joined.slice(start, start + maxLen).trim();
        if (piece.length < 80) continue;
        const { tf, length } = buildTermFreq(piece);
        if (length < 8) continue;
        const idx = chunks.length + 1;
        chunks.push({
          chunkId: `${citationKey}#p${page.pageNumber}#${idx}`,
          pdfPath,
          pdfName,
          citationKey,
          paperTitle,
          pageNumber: page.pageNumber,
          section: chunkSection,
          role: chunkRole,
          anchorText: pickAnchorText(piece, chunkSection),
          preview: piece.slice(0, 260) + (piece.length > 260 ? '…' : ''),
          aiLabel: '',
          labelTf: {},
          labelLen: 0,
          tf,
          length,
        });
      }
    };

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) {
        if (buffer.join(' ').length >= 320) flushBuffer();
        continue;
      }

      const heading = detectHeadingLine(line);
      if (heading === '__REFERENCES__') {
        flushBuffer();
        inReferences = true;
        break;
      }
      if (heading) {
        flushBuffer();
        currentSection = heading;
        const detected = detectSectionRole(heading);
        currentRole = detected !== 'other' ? detected : currentRole;
        chunkSection = currentSection;
        chunkRole = currentRole;
        // Include heading text in the next chunk for strong title/theorem matching
        buffer.push(line);
        continue;
      }

      buffer.push(line);
      if (buffer.join(' ').length >= 850) {
        flushBuffer();
      }
    }
    flushBuffer();
  }

  return chunks;
}

function getCacheFilePath(projectId) {
  return path.join(getRefLibraryDir(projectId), '.ref-index-cache.json');
}

function loadDiskCache(projectId) {
  const cachePath = getCacheFilePath(projectId);
  try {
    if (!fs.existsSync(cachePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    if ((parsed?.version !== INDEX_VERSION && parsed?.version !== 1) || typeof parsed.pdfs !== 'object') return {};
    return parsed.pdfs;
  } catch {
    return {};
  }
}

function saveDiskCache(projectId, pdfEntries) {
  const cachePath = getCacheFilePath(projectId);
  try {
    fs.writeFileSync(
      cachePath,
      JSON.stringify({ version: INDEX_VERSION, updatedAt: Date.now(), pdfs: pdfEntries }, null, 2),
      'utf8'
    );
  } catch {
    // ignore cache write failure
  }
}

/**
 * Ensure all PDFs in reference-pdfs/<projectId>/ are indexed per page & section.
 * Incremental and cached on disk outside workspace/.
 */
export async function ensureProjectRefIndex(projectId, projectDir, { force = false } = {}) {
  const safeId = sanitizeProjectId(projectId);
  const refs = getReferencePapers(safeId, projectDir);
  const refDir = getRefLibraryDir(safeId);

  let cacheEntries = force ? {} : memoryIndexCache.get(safeId)?.pdfs || loadDiskCache(safeId);
  const nextEntries = {};
  let changed = force;

  const citByPdf = new Map();
  for (const cit of refs.citations || []) {
    if (cit.pdfName) citByPdf.set(cit.pdfName, cit);
  }

  for (const pdf of refs.pdfs || []) {
    const fullPath = path.join(refDir, pdf.name);
    if (!fs.existsSync(fullPath)) continue;
    const stat = fs.statSync(fullPath);
    const cit = citByPdf.get(pdf.name) || null;
    const expectedKey = cit?.key || path.basename(pdf.name, '.pdf');

    const cached = cacheEntries[pdf.name];
    if (
      !force &&
      cached &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.size === stat.size &&
      cached.citationKey === expectedKey
    ) {
      nextEntries[pdf.name] = cached;
      continue;
    }

    const pages = await extractPdfPages(fullPath);
    const chunks = chunkPdfPages(pdf.name, pages, cit);
    nextEntries[pdf.name] = {
      pdfName: pdf.name,
      citationKey: expectedKey,
      paperTitle: cit?.title || pdf.name,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      pageCount: pages.length,
      chunks,
    };
    changed = true;
  }

  // Detect removed PDFs
  if (Object.keys(cacheEntries).length !== Object.keys(nextEntries).length) {
    changed = true;
  }

  memoryIndexCache.set(safeId, { loadedAt: Date.now(), pdfs: nextEntries });
  if (changed) {
    saveDiskCache(safeId, nextEntries);
  }

  const allChunks = Object.values(nextEntries).flatMap((entry) => entry.chunks || []);
  const labeledChunkCount = allChunks.filter((c) => Boolean(c.aiLabel)).length;
  return {
    projectId: safeId,
    pdfCount: Object.keys(nextEntries).length,
    chunkCount: allChunks.length,
    labeledChunkCount,
    pdfs: nextEntries,
    chunks: allChunks,
  };
}

export function getRefLabelStatus(projectId) {
  const safeId = sanitizeProjectId(projectId);
  const job = activeLabelJobs.get(safeId);
  if (job) {
    return {
      running: job.running,
      total: job.total,
      labeled: job.labeled,
      currentPdf: job.currentPdf,
    };
  }
  return { running: false };
}

/**
 * Generate and cache 1-sentence AI semantic labels for all unlabeled chunks in local Reference PDFs.
 * Saves incrementally per PDF so progress persists across restarts and improves hybrid matching accuracy.
 */
export async function labelProjectRefChunks(projectId, projectDir, options = {}, onProgress = null) {
  const safeId = sanitizeProjectId(projectId);
  const { priorityKeys = [], maxChunks = 300 } = options;

  if (activeLabelJobs.get(safeId)?.running) {
    return activeLabelJobs.get(safeId).promise;
  }

  const index = await ensureProjectRefIndex(safeId, projectDir);
  const prioritySet = new Set((priorityKeys || []).map((k) => String(k).toLowerCase()));

  // Sort PDFs so cited/priority papers are labeled first!
  const pdfEntries = Object.values(index.pdfs).sort((a, b) => {
    const aPri = prioritySet.has(String(a.citationKey || '').toLowerCase()) ? 1 : 0;
    const bPri = prioritySet.has(String(b.citationKey || '').toLowerCase()) ? 1 : 0;
    if (aPri !== bPri) return bPri - aPri;
    return (a.pdfName || '').localeCompare(b.pdfName || '');
  });

  const unlabeledTotal = index.chunks.filter((c) => !c.aiLabel).length;
  const targetBudget = Math.min(unlabeledTotal, maxChunks);

  const job = {
    running: true,
    total: index.chunkCount,
    labeled: index.labeledChunkCount,
    newlyLabeled: 0,
    currentPdf: '',
    promise: null,
  };

  const run = async () => {
    try {
      onProgress?.({
        type: 'ref-label-progress',
        projectId: safeId,
        running: true,
        total: job.total,
        labeled: job.labeled,
        newlyLabeled: 0,
        currentPdf: pdfEntries[0]?.pdfName || '',
      });

      const BATCH_SIZE = 18;
      for (const entry of pdfEntries) {
        if (job.newlyLabeled >= targetBudget) break;
        const missing = (entry.chunks || []).filter((c) => !c.aiLabel);
        if (missing.length === 0) continue;

        job.currentPdf = entry.pdfName;
        let pdfModified = false;

        for (let i = 0; i < missing.length && job.newlyLabeled < targetBudget; i += BATCH_SIZE) {
          const slice = missing.slice(i, Math.min(missing.length, i + BATCH_SIZE, i + (targetBudget - job.newlyLabeled)));
          onProgress?.({
            type: 'ref-label-progress',
            projectId: safeId,
            running: true,
            total: job.total,
            labeled: job.labeled,
            newlyLabeled: job.newlyLabeled,
            currentPdf: entry.pdfName,
          });

          const labelsMap = await labelRefChunksBatchWithGemini({
            projectId: safeId,
            paperTitle: entry.paperTitle,
            citationKey: entry.citationKey,
            pdfFullPath: path.join(getRefLibraryDir(safeId), entry.pdfName),
            pdfName: entry.pdfName,
            chunks: slice,
          });

          if (labelsMap) {
            for (const ch of slice) {
              const rawLabel = labelsMap[ch.chunkId];
              if (typeof rawLabel === 'string' && rawLabel.trim().length >= 8) {
                const cleanLabel = rawLabel.replace(/\s+/g, ' ').trim();
                const { tf, length } = buildTermFreq(cleanLabel);
                ch.aiLabel = cleanLabel;
                ch.labelTf = tf;
                ch.labelLen = length;
                job.labeled += 1;
                job.newlyLabeled += 1;
                pdfModified = true;
              }
            }
          }
        }

        if (pdfModified) {
          memoryIndexCache.set(safeId, { loadedAt: Date.now(), pdfs: index.pdfs });
          saveDiskCache(safeId, index.pdfs);
        }
      }

      const summary = {
        projectId: safeId,
        pdfCount: index.pdfCount,
        totalChunks: job.total,
        labeledChunks: job.labeled,
        newlyLabeled: job.newlyLabeled,
      };
      onProgress?.({ type: 'ref-label-done', projectId: safeId, summary });
      return summary;
    } finally {
      job.running = false;
      activeLabelJobs.delete(safeId);
    }
  };

  job.promise = run();
  activeLabelJobs.set(safeId, job);
  return job.promise;
}

function extractCitedKeysFromText(text) {
  const keys = new Set();
  const rx = /\\cite[a-zA-Z]*(?:\[[^\]]*\])?\{([^}]+)\}/g;
  let m;
  while ((m = rx.exec(String(text || ''))) !== null) {
    m[1]
      .split(',')
      .map((k) => k.trim())
      .filter(Boolean)
      .forEach((k) => keys.add(k.toLowerCase()));
  }
  return keys;
}

/**
 * Extract explicit pinpoint references inside a paragraph, such as:
 *   - \cite[Theorem 3]{vaswani2017attention} or \cite[Sec. 3.2, p. 4]{vaswani2017attention}
 *   - "Theorem 1 of \cite{vaswani2017attention}", "Lemma 2 in \cite{knuth1984tex}", "Remark 4 \cite{...}", "Sec. 3 of \cite{...}"
 * Returns array of { key, label, targetToken, pageNumber }.
 */
function extractDirectCitationPinpoints(paragraphText) {
  const text = String(paragraphText || '');
  const pinpoints = [];
  const seen = new Set();

  const parseLocator = (raw) => {
    const s = String(raw || '').trim();
    if (!s) return null;
    const pageM = s.match(/\bp(?:p|age)?\.?\s*(\d+)\b/i);
    const envM = s.match(
      /\b(Theorem|Thm\.?|Lemma|Lem\.?|Proposition|Prop\.?|Corollary|Cor\.?|Remark|Rem\.?|Example|Ex\.?|Observation|Obs\.?|Definition|Def\.?|Section|Sec\.?|Table|Fig(?:ure)?\.?)\s*([IVX0-9]+(?:[-.][A-Z0-9]+)*)/i
    );
    if (!pageM && !envM) return null;
    const normKind = envM
      ? envM[1]
          .replace(/\.$/, '')
          .replace(/^thm$/i, 'Theorem')
          .replace(/^lem$/i, 'Lemma')
          .replace(/^prop$/i, 'Proposition')
          .replace(/^cor$/i, 'Corollary')
          .replace(/^rem$/i, 'Remark')
          .replace(/^ex$/i, 'Example')
          .replace(/^obs$/i, 'Observation')
          .replace(/^def$/i, 'Definition')
          .replace(/^sec$/i, 'Section')
          .replace(/^fig$/i, 'Figure')
      : '';
    const num = envM ? envM[2] : '';
    const label = [normKind && num ? `${normKind} ${num}` : '', pageM ? `p.${pageM[1]}` : ''].filter(Boolean).join(', ');
    return {
      label,
      kind: normKind.toLowerCase(),
      num: num.toLowerCase(),
      pageNumber: pageM ? parseInt(pageM[1], 10) : null,
    };
  };

  const addPinpoint = (key, loc) => {
    if (!key || !loc) return;
    const k = key.trim().toLowerCase();
    const sig = `${k}|${loc.label}`;
    if (seen.has(sig)) return;
    seen.add(sig);
    pinpoints.push({ key: k, ...loc });
  };

  // 1. Optional bracket argument: \cite[Theorem 3]{key}
  const optRx = /\\cite[a-zA-Z]*\[([^\]]+)\]\{([^}]+)\}/g;
  let m;
  while ((m = optRx.exec(text)) !== null) {
    const loc = parseLocator(m[1]);
    if (!loc) continue;
    for (const k of m[2].split(',')) addPinpoint(k, loc);
  }

  // 2. Prose pinpoint immediately before \cite{key}: "Lemma 3 of \cite{key}" or "Sec. III-B in \cite{key}"
  const proseBeforeRx =
    /\b((?:Theorem|Thm\.?|Lemma|Lem\.?|Proposition|Prop\.?|Corollary|Cor\.?|Remark|Rem\.?|Example|Ex\.?|Observation|Obs\.?|Definition|Def\.?|Section|Sec\.?|Table|Fig(?:ure)?\.?)\s*[IVX0-9]+(?:[-.][A-Z0-9]+)*)\s*(?:of|in|from)?\s*~?\s*\\cite[a-zA-Z]*(?:\[[^\]]*\])?\{([^}]+)\}/gi;
  while ((m = proseBeforeRx.exec(text)) !== null) {
    const loc = parseLocator(m[1]);
    if (!loc) continue;
    for (const k of m[2].split(',')) addPinpoint(k, loc);
  }

  // 3. Prose pinpoint immediately after \cite{key}: "\cite{key} (Sec. III-B, Lemma 3)"
  const proseAfterRx =
    /\\cite[a-zA-Z]*(?:\[[^\]]*\])?\{([^}]+)\}\s*\(([^)]{2,60})\)/gi;
  while ((m = proseAfterRx.exec(text)) !== null) {
    const loc = parseLocator(m[2]);
    if (!loc) continue;
    for (const k of m[1].split(',')) addPinpoint(k, loc);
  }

  return pinpoints;
}

/**
 * Resolve internal LaTeX \ref{...} / \eqref{...} / \cref{...} / \autoref{...} labels referenced
 * in the active paragraph across all .tex files in the project.
 * Extracts the referenced table/theorem/lemma/equation/section text and any \cite{...} keys inside it!
 */
function resolveInternalLatexRefs(projectDir, paragraphText) {
  const refLabels = new Set();
  const refRx = /\\(?:eq|c|C|auto|page)?ref\{([^}]+)\}/g;
  let m;
  while ((m = refRx.exec(String(paragraphText || ''))) !== null) {
    m[1]
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .forEach((s) => refLabels.add(s));
  }
  if (refLabels.size === 0) return [];

  const flat = listAllFilesFlat(projectDir).filter((f) => f.ext === '.tex');
  const resolved = [];

  for (const f of flat) {
    let text = '';
    try {
      text = fs.readFileSync(path.join(projectDir, f.path), 'utf8');
    } catch {
      continue;
    }
    const lines = text.split(/\r?\n/);

    for (const label of refLabels) {
      const needle = `\\label{${label}}`;
      const lineIdx = lines.findIndex((ln) => ln.includes(needle));
      if (lineIdx === -1) continue;

      // Expand to enclosing \begin{env}...\end{env} if inside a table/figure/theorem/lemma/equation, else +/- 6 lines
      let start = Math.max(0, lineIdx - 4);
      let end = Math.min(lines.length - 1, lineIdx + 8);
      for (let i = lineIdx; i >= Math.max(0, lineIdx - 12); i--) {
        const bm = lines[i].match(/\\begin\{(table\*?|figure\*?|theorem|lemma|proposition|corollary|remark|definition|example|equation\*?|align\*?)\}/i);
        if (bm) {
          start = i;
          const endTag = `\\end{${bm[1]}}`;
          for (let j = lineIdx; j < Math.min(lines.length, lineIdx + 45); j++) {
            if (lines[j].includes(endTag)) {
              end = j;
              break;
            }
          }
          break;
        }
      }

      const snippet = lines.slice(start, end + 1).join('\n').trim();
      const citedKeys = Array.from(extractCitedKeysFromText(snippet));
      resolved.push({
        label,
        file: f.path,
        line: lineIdx + 1,
        snippet: snippet.slice(0, 1200),
        citedKeys,
      });
    }
  }

  return resolved;
}

function chunkMatchesPinpoint(chunk, pinpoint) {
  if (!pinpoint) return false;
  if (String(chunk.citationKey || '').toLowerCase() !== pinpoint.key) return false;
  if (pinpoint.pageNumber && chunk.pageNumber === pinpoint.pageNumber) return true;
  if (!pinpoint.kind || !pinpoint.num) return false;

  const haystack = `${chunk.section || ''} ${chunk.preview || ''} ${chunk.aiLabel || ''}`.toLowerCase();
  const escapedNum = pinpoint.num.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (pinpoint.kind === 'section') {
    const secRx = new RegExp(`(?:^|\\b)(?:sec(?:tion)?\\.?\\s*)?${escapedNum}(?:\\.|\\b)`, 'i');
    return secRx.test(chunk.section || '');
  }
  const envRx = new RegExp(`\\b${pinpoint.kind}\\s*${escapedNum}\\b`, 'i');
  return envRx.test(haystack);
}

/**
 * Level A (Instant Local Matching, 0 AI cost) + optional Level B (Grounded Gemini Picker).
 * Matches the active .tex paragraph to exact (pdfPath, pageNumber, section, anchorText) in local PDFs.
 */
export async function matchParagraphToRefs(
  projectId,
  projectDir,
  { paragraphText = '', sectionTitle = '', citedKeys = [], limit = 6, useAi = false, citedOnly = false } = {}
) {
  const index = await ensureProjectRefIndex(projectId, projectDir);
  if (index.chunks.length === 0) {
    return {
      mode: useAi ? 'gemini-grounded' : 'hybrid-local',
      pdfCount: index.pdfCount,
      chunkCount: 0,
      labeledChunkCount: 0,
      matches: [],
    };
  }

  const citedSet = extractCitedKeysFromText(paragraphText);
  for (const k of citedKeys || []) {
    if (k) citedSet.add(String(k).trim().toLowerCase());
  }

  // 1. Parse direct pinpoint references in the paragraph (e.g. \cite[Lemma 3]{key}, "Sec. III-B of \cite{key}")
  const directPinpoints = extractDirectCitationPinpoints(paragraphText);
  for (const p of directPinpoints) citedSet.add(p.key);

  // 2. Follow internal LaTeX \ref{...} / \eqref{...} targets in the project (e.g. Table~\ref{tab:results}, Lemma~\ref{...})
  const internalRefs = resolveInternalLatexRefs(projectDir, paragraphText);
  const indirectCitedByRef = new Map(); // citKey -> label name
  for (const ir of internalRefs) {
    for (const k of ir.citedKeys || []) {
      if (!citedSet.has(k) && !indirectCitedByRef.has(k)) {
        indirectCitedByRef.set(k, ir.label);
      }
    }
  }

  const allRelevantCited = new Set([...citedSet, ...indirectCitedByRef.keys()]);

  const pool =
    citedOnly && allRelevantCited.size > 0
      ? index.chunks.filter((c) => allRelevantCited.has(String(c.citationKey || '').toLowerCase()))
      : index.chunks;

  const targetRole = detectSectionRole(`${sectionTitle} ${paragraphText.slice(0, 120)}`);
  const internalRefText = internalRefs.map((r) => r.snippet).join(' ');
  const queryWords = stripLatexToWords(`${sectionTitle} ${paragraphText} ${internalRefText}`);
  const uniqueQueryWords = Array.from(new Set(queryWords));

  // Compute IDF across raw chunk words AND across 1-sentence AI labels
  const N = Math.max(1, pool.length);
  const dfText = {};
  const dfLabel = {};
  for (const w of uniqueQueryWords) {
    let ct = 0;
    let cl = 0;
    for (const ch of pool) {
      if (ch.tf?.[w]) ct++;
      if (ch.labelTf?.[w]) cl++;
    }
    dfText[w] = ct;
    dfLabel[w] = cl;
  }

  const avgTextLen = pool.reduce((acc, c) => acc + (c.length || 1), 0) / N;
  const labeledInPool = pool.filter((c) => (c.labelLen || 0) > 0);
  const avgLabelLen =
    labeledInPool.length > 0
      ? labeledInPool.reduce((acc, c) => acc + (c.labelLen || 1), 0) / labeledInPool.length
      : 14;
  const k1 = 1.4;
  const b = 0.72;

  const adaptState = getAdaptationState(projectId);
  const w = adaptState?.weights || DEFAULT_WEIGHTS;
  const topAdaptedForRole = getTopAdaptedPdfsForRole(adaptState, targetRole, 4);

  const scored = pool.map((ch) => {
    const citKeyLower = String(ch.citationKey || '').toLowerCase();
    const isCited = citedSet.has(citKeyLower);
    const viaInternalRef = indirectCitedByRef.get(citKeyLower) || null;
    const matchedPinpoint = directPinpoints.find((p) => chunkMatchesPinpoint(ch, p)) || null;

    // 1. Word BM25 over raw PDF chunk text
    let textBm25 = 0;
    const matchedTerms = new Set();
    for (const wWord of uniqueQueryWords) {
      const f = ch.tf?.[wWord] || 0;
      if (f === 0) continue;
      matchedTerms.add(wWord);
      const idf = Math.log(1 + (N - (dfText[wWord] || 0) + 0.5) / ((dfText[wWord] || 0) + 0.5));
      const num = f * (k1 + 1);
      const den = f + k1 * (1 - b + b * ((ch.length || 1) / avgTextLen));
      textBm25 += idf * (num / den);
    }

    // 2. Semantic BM25 over the 1-sentence AI chunk label (high signal-to-noise!)
    let labelBm25 = 0;
    if (ch.aiLabel && ch.labelTf) {
      for (const wWord of uniqueQueryWords) {
        const f = ch.labelTf[wWord] || 0;
        if (f === 0) continue;
        matchedTerms.add(wWord);
        const idf = Math.log(1 + (N - (dfLabel[wWord] || 0) + 0.5) / ((dfLabel[wWord] || 0) + 0.5));
        const num = f * (k1 + 1);
        const den = f + k1 * (1 - b + b * ((ch.labelLen || 1) / avgLabelLen));
        labelBm25 += idf * (num / den);
      }
    }

    // 3. Learned feature weights + bounded passive adaptation boost (updated every 15 passive signals)
    const adapt = getAdaptationBoostForChunk(adaptState, ch.pdfName, targetRole, ch.chunkId);
    const roleMatched = targetRole !== 'other' && ch.role === targetRole;

    let score = textBm25 * w.textBm25 + labelBm25 * w.labelBm25 + adapt.total;
    if (matchedPinpoint) score += w.pinpoint;
    if (isCited) score += w.cited;
    else if (viaInternalRef) score += w.viaRef;
    if (roleMatched) score += w.role;
    if (targetRole === 'abstract' && ch.pageNumber === 1) score += 1.5;

    return {
      chunk: ch,
      score,
      textScore: +textBm25.toFixed(2),
      labelScore: +labelBm25.toFixed(2),
      adaptScore: adapt.total,
      isCited,
      viaInternalRef,
      directPinpoint: matchedPinpoint ? matchedPinpoint.label : null,
      roleMatched,
      matchedTerms: Array.from(matchedTerms).slice(0, 6),
    };
  });

  scored.sort((a, bItem) => bItem.score - a.score);

  // Pick diverse candidates (at most 2 per PDF, and never duplicate the exact same pdf+page+section)
  const pickDiverse = (list, maxTotal, maxPerPdf = 2) => {
    const out = [];
    const perPdf = new Map();
    const seenLocs = new Set();
    for (const item of list) {
      if (out.length >= maxTotal) break;
      const locKey = `${item.chunk.pdfName}|${item.chunk.pageNumber}|${item.chunk.section}`;
      if (seenLocs.has(locKey)) continue;
      const count = perPdf.get(item.chunk.pdfName) || 0;
      const cap = item.isCited ? Math.max(maxPerPdf, 2) : maxPerPdf;
      if (count >= cap) continue;
      seenLocs.add(locKey);
      perPdf.set(item.chunk.pdfName, count + 1);
      out.push(item);
    }
    return out;
  };

  if (useAi) {
    // Ground Gemini strictly in the top 24 real local chunks AND pass the actual candidate PDF files natively!
    const topPicked = pickDiverse(scored, 24, 3);
    const candidates = topPicked.map((s) => ({
      chunkId: s.chunk.chunkId,
      pdfName: s.chunk.pdfName,
      citationKey: s.chunk.citationKey,
      paperTitle: s.chunk.paperTitle,
      pageNumber: s.chunk.pageNumber,
      section: s.chunk.section,
      role: s.chunk.role,
      isCited: s.isCited,
      preview: s.chunk.aiLabel ? `${s.chunk.aiLabel} | ${s.chunk.preview.slice(0, 140)}` : s.chunk.preview,
    }));

    const refDir = getRefLibraryDir(projectId);
    const seenPdf = new Set();
    const candidatePdfs = [];
    for (const s of topPicked) {
      if (seenPdf.has(s.chunk.pdfName)) continue;
      seenPdf.add(s.chunk.pdfName);
      candidatePdfs.push({
        pdfName: s.chunk.pdfName,
        fullPath: path.join(refDir, s.chunk.pdfName),
        citationKey: s.chunk.citationKey,
        paperTitle: s.chunk.paperTitle,
      });
    }

    const aiSelection = await selectReferenceChunksWithGemini({
      projectId,
      paragraphText,
      sectionTitle,
      directPinpoints,
      internalRefs,
      adaptedRoleHint: topAdaptedForRole,
      candidates,
      candidatePdfs,
    });

    if (aiSelection?.matches?.length) {
      const byId = new Map(index.chunks.map((c) => [c.chunkId, c]));
      const scoredById = new Map(scored.map((s) => [s.chunk.chunkId, s]));
      const hydrated = [];
      for (const m of aiSelection.matches) {
        const ch = byId.get(m.chunkId);
        if (!ch) continue;
        const sc = scoredById.get(ch.chunkId);
        const citLower = String(ch.citationKey || '').toLowerCase();
        const mp = directPinpoints.find((p) => chunkMatchesPinpoint(ch, p));
        hydrated.push({
          chunkId: ch.chunkId,
          pdfPath: ch.pdfPath,
          pdfName: ch.pdfName,
          citationKey: ch.citationKey,
          paperTitle: ch.paperTitle,
          pageNumber: ch.pageNumber,
          section: ch.section,
          role: ch.role,
          anchorText: ch.anchorText,
          aiLabel: ch.aiLabel || m.reason || '',
          isCited: citedSet.has(citLower),
          viaInternalRef: indirectCitedByRef.get(citLower) || null,
          directPinpoint: mp ? mp.label : null,
          adaptScore: sc?.adaptScore || 0,
          features: sc
            ? {
                textScore: sc.textScore,
                labelScore: sc.labelScore,
                isCited: sc.isCited,
                viaInternalRef: Boolean(sc.viaInternalRef),
                roleMatched: sc.roleMatched,
              }
            : null,
          reason: m.reason || '',
          writingTip: m.writingTip || '',
        });
      }
      if (hydrated.length > 0) {
        return {
          mode: 'gemini-grounded',
          pdfCount: index.pdfCount,
          chunkCount: index.chunkCount,
          labeledChunkCount: index.labeledChunkCount,
          targetRole,
          resolvedRefs: internalRefs.map((r) => ({ label: r.label, file: r.file, line: r.line, citedKeys: r.citedKeys })),
          directPinpoints: directPinpoints.map((p) => ({ key: p.key, label: p.label })),
          matches: hydrated.slice(0, limit),
        };
      }
    }
  }

  const topLocal = pickDiverse(scored.filter((s) => s.score > 0.5), limit, 2).map((s) => ({
    chunkId: s.chunk.chunkId,
    pdfPath: s.chunk.pdfPath,
    pdfName: s.chunk.pdfName,
    citationKey: s.chunk.citationKey,
    paperTitle: s.chunk.paperTitle,
    pageNumber: s.chunk.pageNumber,
    section: s.chunk.section,
    role: s.chunk.role,
    anchorText: s.chunk.anchorText,
    aiLabel: s.chunk.aiLabel || '',
    isCited: s.isCited,
    viaInternalRef: s.viaInternalRef,
    directPinpoint: s.directPinpoint,
    roleMatched: s.roleMatched,
    matchedTerms: s.matchedTerms,
    score: +s.score.toFixed(2),
    textScore: s.textScore,
    labelScore: s.labelScore,
    adaptScore: s.adaptScore,
    features: {
      textScore: s.textScore,
      labelScore: s.labelScore,
      isCited: s.isCited,
      viaInternalRef: Boolean(s.viaInternalRef),
      roleMatched: s.roleMatched,
    },
    hybridUsed: s.labelScore > 0,
    reason: s.directPinpoint
      ? `Direct pinpoint ref (${s.directPinpoint})`
      : s.viaInternalRef
        ? `Cited inside \\ref{${s.viaInternalRef}}`
        : s.isCited
          ? `Cited in paragraph${s.labelScore > 0 ? ' · AI-label + word match' : s.roleMatched ? ` · matching ${targetRole}` : ''}`
          : s.labelScore > 0
            ? `Hybrid AI-label + word match (${s.matchedTerms.slice(0, 3).join(', ')})`
            : s.matchedTerms.length > 0
              ? `Word match: ${s.matchedTerms.slice(0, 3).join(', ')}`
              : `Matching ${targetRole} section`,
  }));

  return {
    mode: index.labeledChunkCount > 0 ? 'hybrid-local' : 'local-instant',
    pdfCount: index.pdfCount,
    chunkCount: index.chunkCount,
    labeledChunkCount: index.labeledChunkCount,
    targetRole,
    resolvedRefs: internalRefs.map((r) => ({ label: r.label, file: r.file, line: r.line, citedKeys: r.citedKeys })),
    directPinpoints: directPinpoints.map((p) => ({ key: p.key, label: p.label })),
    matches: topLocal,
  };
}
