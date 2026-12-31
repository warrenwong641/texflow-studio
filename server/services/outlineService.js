import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { getReferencePapers, listAllFilesFlat, readTextFile, writeTextFile } from './projectService.js';
import { buildConferenceCorpusPromptContext } from './conferenceCorpusService.js';
import { callGeminiModel, getPublicAiSettings } from './aiService.js';
import { recordSnapshot, restoreVersion } from './historyService.js';

function sha256Str(s) {
  return crypto.createHash('sha256').update(String(s || ''), 'utf8').digest('hex');
}

export const OUTLINE_PARSER_VERSION = 3;
const activeParseJobs = new Map(); // key -> Promise<outline>

function getTexflowDir(projectDir) {
  const dir = path.join(projectDir, '.texflow');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function readProjectMeta(projectDir) {
  const metaPath = path.join(projectDir, '.texflow', 'project-meta.json');
  try {
    if (fs.existsSync(metaPath)) {
      return JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    }
  } catch {
    // ignore
  }
  return { conference: '', outlinedOnce: true, createdAt: null, updatedAt: null };
}

export function saveProjectMeta(projectDir, patch = {}) {
  const dir = getTexflowDir(projectDir);
  const current = readProjectMeta(projectDir);
  const next = {
    ...current,
    ...patch,
    updatedAt: Date.now(),
    createdAt: current.createdAt || Date.now(),
  };
  fs.writeFileSync(path.join(dir, 'project-meta.json'), JSON.stringify(next, null, 2), 'utf8');
  return next;
}

function cleanLatexPreview(latex, maxLen = 190) {
  return String(latex || '')
    .replace(/%.*$/gm, ' ')
    .replace(/\\(?:section|subsection|subsubsection|paragraph)\*?\{[^}]*\}/g, ' ')
    .replace(
      /\\begin\{(?:abstract|equation\*?|align\*?|figure\*?|table\*?|itemize|enumerate|theorem|lemma|proposition|corollary|definition|remark|example|proof|IEEEproof)\}(?:\[[^\]]*\])?/g,
      ' '
    )
    .replace(
      /\\end\{(?:abstract|equation\*?|align\*?|figure\*?|table\*?|itemize|enumerate|theorem|lemma|proposition|corollary|definition|remark|example|proof|IEEEproof)\}/g,
      ' '
    )
    .replace(/\\(?:label|centering|toprule|midrule|bottomrule|noindent)\b(?:\{[^}]*\})?/g, ' ')
    .replace(/\\(?:textbf|emph|textit|textrm|texttt)\{([^}]*)\}/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function cleanHeadingTitle(raw) {
  return String(raw || '')
    .replace(/\\(?:textbf|emph|textit|texorpdfstring)\{([^}]*)\}(?:\{[^}]*\})?/g, '$1')
    .replace(/\$[^$]*\$/g, (m) => m.replace(/\$/g, ''))
    .replace(/[{}]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function deriveConceptTitle(latex, kind, fallbackIndex) {
  const trimmed = String(latex || '').trim();

  // 1. Explicit \paragraph{...} or leading \noindent\textbf{...}
  const paraMatch = trimmed.match(/\\paragraph\*?\{([^}]{2,80})\}/);
  if (paraMatch) return cleanHeadingTitle(paraMatch[1]).replace(/[.:]+$/, '');

  const boldLead = trimmed.match(/^(?:\\noindent\s*)?\\(?:textbf|emph)\{([^}]{3,75})\}/);
  if (boldLead) return cleanHeadingTitle(boldLead[1]).replace(/[.:]+$/, '');

  // 2. Named theorem/lemma/table/figure environments
  if (kind === 'table' || kind === 'figure') {
    const cap = trimmed.match(/\\caption\{([^}]{3,90})\}/);
    if (cap) return `${kind === 'table' ? 'Table' : 'Figure'}: ${cleanHeadingTitle(cap[1]).slice(0, 62)}`;
    return kind === 'table' ? `Table Block ${fallbackIndex}` : `Figure Block ${fallbackIndex}`;
  }

  const envOpt = trimmed.match(
    /^\\begin\{(theorem|lemma|proposition|corollary|definition|remark|example|proof|IEEEproof|algorithm)\}(?:\[([^\]]{2,70})\])?/i
  );
  if (envOpt) {
    const envLabel = envOpt[1].replace(/^IEEE/i, '');
    const niceEnv = envLabel.charAt(0).toUpperCase() + envLabel.slice(1).toLowerCase();
    if (envOpt[2]) return `${niceEnv}: ${cleanHeadingTitle(envOpt[2])}`;
    const bodyLead = cleanLatexPreview(trimmed, 56);
    return bodyLead ? `${niceEnv} — ${bodyLead}` : `${niceEnv} ${fallbackIndex}`;
  }

  if (kind === 'abstract') return 'Abstract';
  if (kind === 'keywords') return 'Keywords';

  // 3. First meaningful concept clause from the paragraph
  const plain = cleanLatexPreview(trimmed, 120);
  if (plain) {
    const firstSentence = plain.split(/(?<=[.!?])\s+/)[0] || plain;
    return firstSentence.length > 68 ? `${firstSentence.slice(0, 65).trim()}…` : firstSentence;
  }

  return `Concept ${fallbackIndex}`;
}

/**
 * Split a long body chunk inside a section into fine-grained concept units:
 *  - Every formal LaTeX environment (abstract, theorem, lemma, proposition, corollary,
 *    definition, remark, example, proof, table, figure, algorithm, itemize/enumerate)
 *  - Every \paragraph{...} or \noindent\textbf{...} concept block
 *  - Every individual blank-line-separated paragraph
 *  - Long single paragraphs (> 650 chars & >= 5 sentences) split into cohesive 2-3 sentence concept units
 */
function splitSectionBodyIntoConceptUnits(bodyText) {
  const ATOMIC_ENVS =
    'abstract|IEEEkeywords|keywords|theorem|lemma|proposition|corollary|definition|remark|example|proof|IEEEproof|table\\*?|figure\\*?|algorithm\\*?|enumerate|itemize';
  const envStartRx = new RegExp(`(?:^|\\n)[ \\t]*\\\\begin\\{(${ATOMIC_ENVS})\\}`, 'g');

  const segments = [];
  let cursor = 0;

  while (cursor < bodyText.length) {
    envStartRx.lastIndex = cursor;
    const m = envStartRx.exec(bodyText);
    if (!m) {
      const rest = bodyText.slice(cursor).trim();
      if (rest) segments.push({ type: 'prose', text: rest });
      break;
    }

    const envName = m[1];
    const startIdx = m.index + (bodyText[m.index] === '\n' ? 1 : 0);
    if (startIdx > cursor) {
      const before = bodyText.slice(cursor, startIdx).trim();
      if (before) segments.push({ type: 'prose', text: before });
    }

    const escapedEnv = envName.replace('*', '\\*');
    const endRx = new RegExp(`\\\\end\\{${escapedEnv}\\}`, 'g');
    endRx.lastIndex = m.index + m[0].length;
    const endMatch = endRx.exec(bodyText);
    if (!endMatch) {
      const rest = bodyText.slice(startIdx).trim();
      if (rest) segments.push({ type: 'prose', text: rest });
      break;
    }

    const endIdx = endMatch.index + endMatch[0].length;
    const envBlock = bodyText.slice(startIdx, endIdx).trim();
    const baseEnv = envName.replace(/\*$/, '').replace(/^IEEE/i, '').toLowerCase();
    segments.push({ type: 'env', envKind: baseEnv, text: envBlock });
    cursor = endIdx;
  }

  const units = [];
  for (const seg of segments) {
    if (seg.type === 'env') {
      units.push({ kind: seg.envKind, latex: seg.text });
      continue;
    }

    // Split prose by blank lines AND before explicit \paragraph{...} / \noindent\textbf{...}
    const rawParas = seg.text
      .split(/\n[ \t]*\n+/)
      .flatMap((chunk) =>
        chunk
          .split(/(?=(?:^|\n)[ \t]*(?:\\paragraph\*?\{|\\noindent\s*\\textbf\{))/)
          .map((s) => s.trim())
          .filter(Boolean)
      );

    for (const para of rawParas) {
      // Skip pure comment lines unless meaningful
      if (/^(?:%[^\n]*\n?)+$/.test(para)) continue;

      // If a single prose paragraph is very long (> 680 chars) and doesn't contain an inline \begin{...} environment,
      // split into finer 2-3 sentence concept chunks so the user can reorder/link individual concepts!
      const hasNestedEnv = /\\begin\{/.test(para);
      if (!hasNestedEnv && para.length > 680) {
        const sentences = para.split(/(?<=[.!?])\s+(?=[A-Z\\$])/).filter((s) => s.trim());
        if (sentences.length >= 4) {
          let buf = [];
          let bufLen = 0;
          for (let i = 0; i < sentences.length; i++) {
            buf.push(sentences[i]);
            bufLen += sentences[i].length;
            const remaining = sentences.length - 1 - i;
            if ((buf.length >= 2 && bufLen >= 260 && remaining >= 1) || remaining === 0) {
              units.push({ kind: 'concept', latex: buf.join(' ').trim() });
              buf = [];
              bufLen = 0;
            }
          }
          continue;
        }
      }

      units.push({ kind: 'paragraph', latex: para });
    }
  }

  return units;
}

/**
 * Fine-grained LaTeX Concept Parser (v2):
 * Parses main.tex into preamble, postamble, and fine-grained draggable concept blocks
 * (every paragraph, every concept chunk in long paragraphs, and every theorem/lemma/proof/table/figure/remark),
 * tagged with its parent sectionTitle so users can reorganize at concept granularity!
 */
function attachLineNumbersToBlocks(texContent, blocks = []) {
  const full = String(texContent || '').replace(/\r\n/g, '\n');
  let searchFrom = 0;

  return blocks.map((blk) => {
    const raw = String(blk.latex || '').trim();
    const highlightText = cleanLatexPreview(raw, 160);
    if (!raw) return { ...blk, highlightText };

    // Try exact match first, then first non-empty line match as fallback
    let idx = full.indexOf(raw, searchFrom);
    if (idx === -1) idx = full.indexOf(raw);
    if (idx === -1) {
      const firstLine = raw.split('\n').map((l) => l.trim()).find((l) => l.length >= 12);
      if (firstLine) {
        idx = full.indexOf(firstLine, searchFrom);
        if (idx === -1) idx = full.indexOf(firstLine);
      }
    }

    if (idx !== -1) {
      const startLine = full.slice(0, idx).split('\n').length;
      const lineSpan = raw.split('\n').length;
      const endLine = startLine + Math.max(0, lineSpan - 1);
      searchFrom = Math.max(searchFrom, idx + Math.min(raw.length, 40));
      return { ...blk, startLine, endLine, highlightText };
    }

    return { ...blk, highlightText };
  });
}

export function parseTexToOutlineBlocks(texContent = '') {
  const text = String(texContent || '').replace(/\r\n/g, '\n');

  // 1. Separate preamble (up through \begin{document} and optional immediate \maketitle)
  let bodyStart = 0;
  const beginDocMatch = text.match(/\\begin\{document\}/);
  if (beginDocMatch) {
    bodyStart = beginDocMatch.index + beginDocMatch[0].length;
    const afterBegin = text.slice(bodyStart);
    const makeTitleMatch = afterBegin.match(/^(\s*(?:%[^\n]*\n\s*)*\\maketitle\b[^\n]*\n?)/);
    if (makeTitleMatch) {
      bodyStart += makeTitleMatch[0].length;
    }
  }
  const preamble = text.slice(0, bodyStart);

  // 2. Separate postamble (\bibliographystyle, \bibliography, \begin{thebibliography}, \end{document})
  let bodyEnd = text.length;
  const restAfterBegin = text.slice(bodyStart);
  const postPatterns = [
    /\n[ \t]*\\bibliographystyle\{/,
    /\n[ \t]*\\bibliography\{/,
    /\n[ \t]*\\begin\{thebibliography\}/,
    /\n[ \t]*\\end\{document\}/,
  ];
  let earliestPost = -1;
  for (const rx of postPatterns) {
    const m = restAfterBegin.match(rx);
    if (m && (earliestPost === -1 || m.index < earliestPost)) {
      earliestPost = m.index;
    }
  }
  if (earliestPost !== -1) {
    bodyEnd = bodyStart + earliestPost;
  }
  const body = text.slice(bodyStart, bodyEnd);
  const postamble = text.slice(bodyEnd);

  // 3. Locate \section / \subsection boundaries first to preserve parent section context
  const secRx = /(?:^|\n)([ \t]*\\(?:sub)?section\*?\{[^\n}]+\}(?:\s*\\label\{[^}]+\})?)/g;
  const sections = [];
  let sm;
  while ((sm = secRx.exec(body)) !== null) {
    const startIdx = sm.index + (body[sm.index] === '\n' ? 1 : 0);
    const headerLine = sm[1].trim();
    const isSub = /^\\subsection/.test(headerLine);
    const tm = headerLine.match(/\\(?:sub)?section\*?\{([^}]+)\}/);
    const headingTitle = tm ? cleanHeadingTitle(tm[1]) : isSub ? 'Subsection' : 'Section';
    sections.push({
      startIdx,
      endHeaderIdx: startIdx + headerLine.length,
      headerLine,
      isSub,
      headingTitle,
    });
  }

  const blocks = [];
  let blockCounter = 0;
  const pushConceptBlock = ({ kind, sectionTitle, title, latex, sectionHeader = '' }) => {
    const trimmed = String(latex || '').trim();
    if (!trimmed) return;
    blockCounter += 1;
    const fullLatex = sectionHeader ? `${sectionHeader}\n${trimmed}` : trimmed;
    blocks.push({
      id: `blk-${blockCounter}`,
      kind,
      sectionTitle: sectionTitle || '',
      title: title || deriveConceptTitle(trimmed, kind, blockCounter),
      latex: fullLatex,
      preview: cleanLatexPreview(trimmed),
      status: 'active',
    });
  };

  // Front matter before first \section (e.g. Abstract, Keywords)
  const preSectionEnd = sections.length > 0 ? sections[0].startIdx : body.length;
  const frontMatter = body.slice(0, preSectionEnd).trim();
  if (frontMatter) {
    const frontUnits = splitSectionBodyIntoConceptUnits(frontMatter);
    for (const u of frontUnits) {
      pushConceptBlock({
        kind: u.kind,
        sectionTitle: u.kind === 'abstract' ? 'Abstract' : 'Front Matter',
        latex: u.latex,
      });
    }
  }

  // Each section / subsection split finely into concept blocks
  let currentTopSection = '';
  for (let i = 0; i < sections.length; i++) {
    const cur = sections[i];
    if (!cur.isSub) currentTopSection = cur.headingTitle;
    const sectionLabel = cur.isSub && currentTopSection
      ? `${currentTopSection} › ${cur.headingTitle}`
      : cur.headingTitle;

    const nextIdx = i + 1 < sections.length ? sections[i + 1].startIdx : body.length;
    const innerBody = body.slice(cur.endHeaderIdx, nextIdx).trim();

    if (!innerBody) {
      // Section header directly followed by a subsection -> keep header attached as a compact heading block
      pushConceptBlock({
        kind: cur.isSub ? 'subsection' : 'section',
        sectionTitle: sectionLabel,
        title: cur.headingTitle,
        latex: cur.headerLine,
      });
      continue;
    }

    const units = splitSectionBodyIntoConceptUnits(innerBody);
    units.forEach((u, uIdx) => {
      pushConceptBlock({
        kind: u.kind,
        sectionTitle: sectionLabel,
        latex: u.latex,
        // Attach the LaTeX \section/\subsection header to the first concept block of that section
        sectionHeader: uIdx === 0 ? cur.headerLine : '',
      });
    });
  }

  if (blocks.length === 0) {
    pushConceptBlock({
      kind: 'paragraph',
      sectionTitle: 'Draft',
      title: 'Opening Content',
      latex: body.trim() || '% Empty manuscript',
    });
  }

  return {
    parserVersion: OUTLINE_PARSER_VERSION,
    parsedBy: 'local-fallback',
    preamble,
    postamble,
    blocks: attachLineNumbersToBlocks(texContent, blocks),
    edges: [],
    parsedAt: Date.now(),
  };
}

/**
 * Tokenize LaTeX document body into exact lossless verbatim spans (atomic environments,
 * section/subsection headers, and individual prose sentences) so Gemini Neon High can
 * group/split fine-grained concepts across paragraphs without EVER losing or altering a single character.
 */
function tokenizeBodyIntoLosslessSpans(body) {
  const ATOMIC_ENVS =
    'abstract|IEEEkeywords|keywords|theorem|lemma|proposition|corollary|definition|remark|example|proof|IEEEproof|table\\*?|figure\\*?|algorithm\\*?|equation\\*?|align\\*?|gather\\*?|IEEEeqnarray\\*?|enumerate|itemize';
  const envStartRx = new RegExp(`\\\\begin\\{(${ATOMIC_ENVS})\\}`, 'g');
  const secHeaderRx = /(?:^|\n)([ \t]*\\(?:sub)?section\*?\{[^\n}]+\}(?:[ \t]*\\label\{[^}]+\})?[ \t]*(?:\n|$))/g;

  // Step 1: Identify top-level indivisible environment ranges [start, end]
  const envRanges = [];
  let pos = 0;
  while (pos < body.length) {
    envStartRx.lastIndex = pos;
    const m = envStartRx.exec(body);
    if (!m) break;
    const envName = m[1];
    const escaped = envName.replace('*', '\\*');
    const endRx = new RegExp(`\\\\end\\{${escaped}\\}`, 'g');
    endRx.lastIndex = m.index + m[0].length;
    const endM = endRx.exec(body);
    if (!endM) break;
    envRanges.push({
      start: m.index,
      end: endM.index + endM[0].length,
      kind: envName.replace(/\*$/, '').replace(/^IEEE/i, '').toLowerCase(),
    });
    pos = endM.index + endM[0].length;
  }

  // Step 2: Walk body and emit lossless spans
  const spans = [];
  const pushProseSpans = (chunk) => {
    if (!chunk) return;
    // First split at \section / \subsection headers
    const parts = [];
    let last = 0;
    secHeaderRx.lastIndex = 0;
    let sm;
    while ((sm = secHeaderRx.exec(chunk)) !== null) {
      const hStart = sm.index + (chunk[sm.index] === '\n' ? 1 : 0);
      const hEnd = sm.index + sm[0].length;
      if (hStart > last) parts.push({ type: 'prose', text: chunk.slice(last, hStart) });
      parts.push({ type: 'header', text: chunk.slice(hStart, hEnd) });
      last = hEnd;
    }
    if (last < chunk.length) parts.push({ type: 'prose', text: chunk.slice(last) });

    for (const part of parts) {
      if (part.type === 'header') {
        if (part.text.trim()) {
          spans.push({ kind: 'header', raw: part.text });
        } else if (spans.length > 0) {
          spans[spans.length - 1].raw += part.text;
        }
        continue;
      }

      // Split prose by blank lines, then split paragraphs into sentences (keeping exact whitespace!)
      const paraPieces = part.text.split(/(\n[ \t]*\n+)/);
      for (const piece of paraPieces) {
        if (!piece) continue;
        if (/^\s+$/.test(piece)) {
          if (spans.length > 0) spans[spans.length - 1].raw += piece;
          continue;
        }
        // Split sentences conservatively (avoiding e.g., i.e., Fig., Sec., Eq., et al., Ref., No., Dr., vs.)
        const sentPieces = piece.split(
          /(?<!\b(?:Fig|Sec|Eq|Eqs|Ref|Refs|Thm|Lem|Prop|Cor|Def|Rem|App|No|Dr|Prof|al|vs|cf|e\.g|i\.e))\.(?=\s+[A-Z\\$%(\[])/g
        );
        for (let i = 0; i < sentPieces.length; i++) {
          const s = i < sentPieces.length - 1 ? `${sentPieces[i]}.` : sentPieces[i];
          if (!s.trim()) {
            if (spans.length > 0) spans[spans.length - 1].raw += s;
          } else {
            spans.push({ kind: 'prose', raw: s });
          }
        }
      }
    }
  };

  let cursor = 0;
  for (const r of envRanges) {
    if (r.start > cursor) pushProseSpans(body.slice(cursor, r.start));
    spans.push({ kind: r.kind, raw: body.slice(r.start, r.end) });
    cursor = r.end;
  }
  if (cursor < body.length) pushProseSpans(body.slice(cursor));

  return spans;
}

function extractJsonObjectSafe(rawText) {
  const text = String(rawText || '').trim();
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : text;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return null;
  }
}

/**
 * Fine-Grained Concept Parser powered by Gemini Neon (High effort).
 * Tokenizes the manuscript body into lossless verbatim spans, asks Neon High to group/split
 * them into atomic concept blocks with clear concept titles and 1-sentence summaries,
 * and slices the exact original LaTeX verbatim (100% lossless, zero dropped equations!).
 */
export async function parseTexToOutlineBlocksWithGemini(texContent = '', projectId = null) {
  const localFallback = parseTexToOutlineBlocks(texContent);
  const body = String(texContent || '')
    .replace(/\r\n/g, '\n')
    .slice(localFallback.preamble.length, texContent.replace(/\r\n/g, '\n').length - localFallback.postamble.length);

  const spans = tokenizeBodyIntoLosslessSpans(body);
  if (spans.length === 0) return localFallback;

  // Compact numbered span catalog for Gemini Neon High
  const spanCatalog = spans
    .map((sp, i) => {
      const compact = sp.raw.replace(/\s+/g, ' ').trim();
      const snippet = compact.length > 280 ? `${compact.slice(0, 275)}…` : compact;
      return `[${i + 1}] (${sp.kind}) ${snippet}`;
    })
    .join('\n')
    .slice(0, 48000);

  const systemInstruction = `You are a precision academic paper analyzer partitioning a LaTeX manuscript into FINE-GRAINED CONCEPT BLOCKS for an interactive Outline & Organize tool.
You are given numbered verbatim LaTeX spans [1] through [${spans.length}].
Your job is to partition ALL spans [1..${spans.length}] into contiguous, non-overlapping fine-grained concept blocks so the author can drag, reorder, put aside, or draw directed skip connections between individual concepts.

RULES:
1. FINE-GRAINED CONCEPT GRANULARITY:
   - Do NOT lump a whole section into 1 block.
   - Split multi-concept paragraphs whenever two consecutive sentences introduce distinct ideas (e.g., split "PIR background" vs "upload-vs-download metric"; split "Problem setup" vs "Correctness" vs "Privacy"; split each contribution/remark/comparison cleanly).
   - Keep each formal environment (abstract, theorem, lemma, proposition, corollary, proof, table, figure, remark) as its own dedicated block.
   - Attach a \\section{...} or \\subsection{...} header span to the FIRST concept block of that section (never make an orphan header-only block unless followed immediately by a subsection).
2. CONTIGUOUS & EXHAUSTIVE COVERAGE:
   - Every span from 1 to ${spans.length} MUST belong to exactly one block in strictly increasing order: block[0].startSpan = 1, block[k].startSpan = block[k-1].endSpan + 1, last.endSpan = ${spans.length}.
3. CRISP CONCEPT TITLES & SUMMARIES:
   - "sectionTitle": parent section name (e.g., "Abstract", "Introduction", "System Model", "Main Results", "Achievability", "Converse").
   - "kind": one of "abstract", "concept", "paragraph", "definition", "theorem", "lemma", "proposition", "corollary", "remark", "proof", "table", "figure", "list".
   - "title": crisp 3–8 word human concept title capturing the exact core idea (e.g., "Quadratic Attention Memory Bottleneck", "Top-k Routing Approximation Bound", "Experimental Memory & Citation Tradeoff").
   - "summary": 1 crisp sentence (12–24 words) explaining what this specific concept block establishes.

Return ONLY valid JSON:
{
  "blocks": [
    {
      "startSpan": 1,
      "endSpan": 2,
      "sectionTitle": "Abstract",
      "kind": "abstract",
      "title": "Adaptive Sparse Attention Overview",
      "summary": "Summarizes the block-sparse routing mechanism and 64% peak memory reduction across long contexts."
    }
  ]
}`;

  const userPrompt = `TOTAL SPANS: ${spans.length}

NUMBERED LATEX SPANS (1 to ${spans.length}):
${spanCatalog}

Partition ALL spans 1..${spans.length} into fine-grained concept blocks in valid JSON.`;

  try {
    const res = await callGeminiModel({
      projectId,
      sessionScope: 'outline',
      systemInstruction,
      userPrompt,
      expectJson: true,
      modelOverride: getOutlineNeonModel(),
      effortOverride: 'high',
      timeoutMs: 240000,
    });

    if (res?.handoff) return localFallback;
    const parsed = res?.parsed || extractJsonObjectSafe(res?.rawText);
    const rawBlocks = Array.isArray(parsed?.blocks) ? parsed.blocks : [];
    if (rawBlocks.length === 0) return localFallback;

    // Reconstruct 100% lossless verbatim LaTeX blocks from span indices (filling any gaps!)
    const finalBlocks = [];
    let nextExpected = 1;
    let counter = 0;

    const pushFromSpanRange = (sIdx, eIdx, meta = {}) => {
      const start = Math.max(1, Math.min(spans.length, sIdx));
      const end = Math.max(start, Math.min(spans.length, eIdx));
      const rawLatex = spans
        .slice(start - 1, end)
        .map((sp) => sp.raw)
        .join('')
        .trim();
      if (!rawLatex) return;
      counter += 1;
      const kind = String(meta.kind || 'concept').toLowerCase();
      finalBlocks.push({
        id: `blk-${counter}`,
        kind,
        sectionTitle: String(meta.sectionTitle || '').trim(),
        title: String(meta.title || '').trim() || deriveConceptTitle(rawLatex, kind, counter),
        latex: rawLatex,
        preview: String(meta.summary || '').trim() || cleanLatexPreview(rawLatex),
        status: 'active',
      });
    };

    const sorted = [...rawBlocks]
      .filter((b) => Number.isFinite(Number(b.startSpan)) && Number.isFinite(Number(b.endSpan)))
      .sort((a, b) => Number(a.startSpan) - Number(b.startSpan));

    for (const b of sorted) {
      let s = Math.max(nextExpected, Math.floor(Number(b.startSpan)));
      let e = Math.min(spans.length, Math.floor(Number(b.endSpan)));
      if (s > spans.length) break;
      // Fill any accidental gap so not a single character is ever dropped
      if (s > nextExpected) {
        pushFromSpanRange(nextExpected, s - 1, {
          sectionTitle: b.sectionTitle || finalBlocks[finalBlocks.length - 1]?.sectionTitle || '',
          kind: 'concept',
        });
      }
      if (e < s) e = s;
      pushFromSpanRange(s, e, b);
      nextExpected = e + 1;
    }

    if (nextExpected <= spans.length) {
      pushFromSpanRange(nextExpected, spans.length, {
        sectionTitle: finalBlocks[finalBlocks.length - 1]?.sectionTitle || '',
        kind: 'concept',
      });
    }

    if (finalBlocks.length === 0) return localFallback;

    return {
      parserVersion: OUTLINE_PARSER_VERSION,
      parsedBy: `${res.model || getOutlineNeonModel()} (${res.effort || 'high'})`,
      preamble: localFallback.preamble,
      postamble: localFallback.postamble,
      blocks: attachLineNumbersToBlocks(texContent, finalBlocks),
      edges: [],
      parsedAt: Date.now(),
    };
  } catch {
    return localFallback;
  }
}

export function reassembleBlocksToTex({ preamble = '', postamble = '', blocks = [] }) {
  const activeBlocks = (blocks || []).filter((b) => b.status !== 'aside' && String(b.latex || '').trim());
  const body = activeBlocks.map((b) => String(b.latex || '').trim()).join('\n\n');
  const pre = preamble ? `${preamble.replace(/\s+$/, '')}\n\n` : '';
  const post = postamble ? `\n\n${postamble.replace(/^\s+/, '')}` : '\n';
  return `${pre}${body}${post}`;
}

export async function loadOrParseProjectOutline(projectDir, mainFile = 'main.tex', forceReparse = false, projectId = null) {
  const outlinePath = path.join(projectDir, '.texflow', 'outline.json');
  const jobKey = `${path.resolve(projectDir)}::${mainFile}`;

  if (!forceReparse && activeParseJobs.has(jobKey)) {
    return activeParseJobs.get(jobKey);
  }

  if (!forceReparse && fs.existsSync(outlinePath)) {
    try {
      const saved = JSON.parse(fs.readFileSync(outlinePath, 'utf8'));
      if (
        saved &&
        saved.parserVersion === OUTLINE_PARSER_VERSION &&
        Array.isArray(saved.blocks) &&
        saved.blocks.length > 0
      ) {
        // Backfill startLine/endLine/highlightText if missing on previously cached v3 outline
        const needsLines = saved.blocks.some((b) => b.status !== 'aside' && !b.startLine);
        if (needsLines) {
          try {
            const tex = readTextFile(projectDir, mainFile).content;
            saved.blocks = attachLineNumbersToBlocks(tex, saved.blocks);
            saveProjectOutline(projectDir, saved);
          } catch {
            // ignore
          }
        }
        return saved;
      }
    } catch {
      // fall through to fresh Neon High parse
    }
  }

  const promise = (async () => {
    let texContent = '';
    try {
      texContent = readTextFile(projectDir, mainFile).content;
    } catch {
      texContent = '';
    }
    const resolvedProjectId = projectId || path.basename(projectDir);
    const parsed = await parseTexToOutlineBlocksWithGemini(texContent, resolvedProjectId);
    parsed.mainFile = mainFile;
    saveProjectOutline(projectDir, parsed, { markCommitted: true });
    return parsed;
  })().finally(() => {
    if (activeParseJobs.get(jobKey) === promise) {
      activeParseJobs.delete(jobKey);
    }
  });

  activeParseJobs.set(jobKey, promise);
  return promise;
}

export function saveProjectOutline(projectDir, outline, { markCommitted = false } = {}) {
  const dir = getTexflowDir(projectDir);
  const next = {
    ...outline,
    parserVersion: OUTLINE_PARSER_VERSION,
    updatedAt: Date.now(),
  };
  const serialized = JSON.stringify(next, null, 2);
  fs.writeFileSync(path.join(dir, 'outline.json'), serialized, 'utf8');
  if (markCommitted || !fs.existsSync(path.join(dir, 'outline-committed.json'))) {
    fs.writeFileSync(path.join(dir, 'outline-committed.json'), serialized, 'utf8');
  }
  return next;
}

/**
 * Discard all unsaved draft changes in Organize Mode (reordering, put-aside, skip links,
 * added blocks, inline block edits) without modifying main.tex, reverting outline.json
 * back to the last committed outline baseline.
 */
export function discardOutlineDraft(projectDir) {
  const dir = getTexflowDir(projectDir);
  const draftPath = path.join(dir, 'outline.json');
  const committedPath = path.join(dir, 'outline-committed.json');
  if (fs.existsSync(committedPath)) {
    fs.copyFileSync(committedPath, draftPath);
    return { discarded: true, revertedToBaseline: true };
  }
  if (fs.existsSync(draftPath)) {
    fs.unlinkSync(draftPath);
  }
  return { discarded: true, revertedToBaseline: false };
}

function getOutlineSnapshotsDir(projectDir) {
  const dir = path.join(getTexflowDir(projectDir), 'outline-snapshots');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function saveOutlineSnapshotForCommit(projectDir, commitHash, outline) {
  if (!commitHash || !outline) return;
  try {
    const dir = getOutlineSnapshotsDir(projectDir);
    const safeHash = String(commitHash).replace(/[^a-f0-9]/gi, '');
    if (!safeHash) return;
    fs.writeFileSync(
      path.join(dir, `${safeHash}.json`),
      JSON.stringify({ ...outline, commitHash: safeHash, savedAt: Date.now() }, null, 2),
      'utf8'
    );
  } catch {
    // non-fatal
  }
}

export function loadOutlineSnapshotForCommit(projectDir, commitHash) {
  if (!commitHash) return null;
  try {
    const safeHash = String(commitHash).replace(/[^a-f0-9]/gi, '');
    const file = path.join(getOutlineSnapshotsDir(projectDir), `${safeHash}.json`);
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && Array.isArray(parsed.blocks) && parsed.blocks.length > 0) {
        return parsed;
      }
    }
  } catch {
    // ignore
  }
  return null;
}

/**
 * Restore a historical version from inside Organize Mode:
 *   1. Saves the user's current outline order (WITHOUT AI rewrite) into History + outline-snapshots
 *   2. Restores main.tex (or project) to targetHash
 *   3. Loads the exact saved parsed outline for targetHash (or re-parses with Neon High if older commit)
 */
export async function restoreOutlineForHistoryCommit({
  projectId = null,
  projectDir,
  targetHash,
  currentOutline = null,
  filePath = null,
  author = 'Local Author',
}) {
  const mainFile = currentOutline?.mainFile || 'main.tex';
  const tsLabel = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  let savedOrderCommit = null;

  // 1. Save current outline block order WITHOUT AI rewrite so user's current arrangement is preserved in History
  if (currentOutline && Array.isArray(currentOutline.blocks) && currentOutline.blocks.length > 0) {
    const orderedTex = reassembleBlocksToTex(currentOutline);
    writeTextFile(projectDir, mainFile, orderedTex);
    saveProjectOutline(projectDir, currentOutline);

    const orderSnap = await recordSnapshot(projectDir, {
      message: `Saved outline order before restoring ${targetHash.slice(0, 7)} (no rewrite)`,
      author,
      source: 'outline',
      label: `Outline Order Saved (${tsLabel})`,
    });
    if (orderSnap?.hash) {
      savedOrderCommit = orderSnap.hash;
      saveOutlineSnapshotForCommit(projectDir, orderSnap.hash, {
        ...currentOutline,
        blocks: attachLineNumbersToBlocks(orderedTex, currentOutline.blocks),
      });
    }
  }

  // 2. Restore the target historical version cleanly
  await restoreVersion(projectDir, targetHash, filePath || null, author);

  let restoredTex = '';
  try {
    restoredTex = readTextFile(projectDir, mainFile).content;
  } catch {
    restoredTex = '';
  }

  // 3. Reuse the exact parsed outline saved for that historical version (or Neon High parse if none saved yet)
  let restoredOutline = loadOutlineSnapshotForCommit(projectDir, targetHash);
  let usedCachedParse = Boolean(restoredOutline);

  if (restoredOutline) {
    restoredOutline = {
      ...restoredOutline,
      mainFile,
      blocks: attachLineNumbersToBlocks(restoredTex, restoredOutline.blocks),
    };
  } else {
    restoredOutline = await parseTexToOutlineBlocksWithGemini(restoredTex, projectId || path.basename(projectDir));
    restoredOutline.mainFile = mainFile;
    saveOutlineSnapshotForCommit(projectDir, targetHash, restoredOutline);
  }

  saveProjectOutline(projectDir, restoredOutline, { markCommitted: true });

  return {
    mainFile,
    texContent: restoredTex,
    outline: restoredOutline,
    usedCachedParse,
    savedOrderCommit,
  };
}

function getOutlineNeonModel() {
  const settings = getPublicAiSettings();
  return settings.provider === 'gemini-api' ? 'gemini-4-neon' : 'gemini-neon';
}

/**
 * Build the Organize-Mode prompt context:
 *   1. Current .tex manuscript
 *   2. Full .bib paper names + raw .bib file content
 *   3. Top 10 most cited papers of the target conference in the past 3 years (converted to text)
 * Strictly used ONLY in Outline / Organize mode (never in Edit mode).
 */
function buildOrganizePromptContext(projectId, projectDir, conference, mainFile = 'main.tex') {
  let currentTex = '';
  try {
    currentTex = readTextFile(projectDir, mainFile).content;
  } catch {
    currentTex = '';
  }

  const refs = getReferencePapers(projectId, projectDir);
  const bibPaperTitles = (refs.citations || [])
    .map((c) => `- \\cite{${c.key}}: "${c.title}"`)
    .join('\n');

  const corpus = buildConferenceCorpusPromptContext(conference, 26000);

  return {
    currentTex: currentTex.slice(0, 32000),
    bibPaperNames: bibPaperTitles || '(No entries in .bib yet)',
    bibCount: (refs.citations || []).length,
    conference: conference || 'Academic Conference',
    corpusPaperCount: corpus.paperCount,
    corpusYearsRange: corpus.yearsRange,
    corpusTextBlock: corpus.textBlock,
  };
}

function stripOuterCodeFences(text) {
  let s = String(text || '').trim();
  const m = s.match(/^```(?:latex|tex|json)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/i);
  if (m) return m[1].trim();
  return s;
}

/**
 * Organize Mode AI Action 1 (always Neon High):
 * Generate a brand-new conference-styled concept block from the user's description,
 * grounded in current .tex + .bib paper names + top 10 most cited conference papers (past 3 years).
 */
export async function generateOutlineBlockWithGemini({
  projectId,
  projectDir,
  conference,
  mainFile = 'main.tex',
  description,
  kind = 'concept',
  existingBlocks = [],
  edges = [],
}) {
  if (!String(description || '').trim()) {
    throw new Error('Describe what the new content block should be about.');
  }

  const orgCtx = buildOrganizePromptContext(projectId, projectDir, conference, mainFile);

  const outlineSummary = (existingBlocks || [])
    .filter((b) => b.status !== 'aside')
    .map(
      (b, idx) =>
        `${idx + 1}. [${b.id} | ${b.sectionTitle || b.kind}] ${b.title}: ${b.preview}`
    )
    .join('\n');

  const edgeSummary = (edges || [])
    .map((e) => `- ${e.fromId} --> ${e.toId}: ${e.note}`)
    .join('\n');

  const kindHint =
    kind === 'abstract'
      ? 'Wrap inside \\begin{abstract}...\\end{abstract}.'
      : kind === 'subsection'
        ? 'Start with \\subsection{...}.'
        : kind === 'section'
          ? 'Start with \\section{...}.'
          : 'Write a crisp LaTeX concept paragraph/block without adding a top-level \\section heading.';

  const systemInstruction = `You are an expert academic researcher and paper architect helping organize a LaTeX manuscript targeted at "${orgCtx.conference}".
Study the writing style, section pacing, rigor, notation clarity, and rhetorical structure of the top 10 most cited ${orgCtx.conference} papers provided below.
Write a publication-grade LaTeX concept block that fits seamlessly with the user's current manuscript and cites only real keys from the user's .bib list when citing prior work.
${kindHint}
Respond using ONLY these exact delimiters (write raw LaTeX verbatim with no JSON escaping and no markdown fences):
<<<TITLE_START>>>
<concise concept title>
<<<TITLE_END>>>
<<<LATEX_START>>>
<complete LaTeX content for the new block>
<<<LATEX_END>>>`;

  const corpusHash = sha256Str(`${orgCtx.conference}|${orgCtx.corpusTextBlock}`);
  const bibHash = sha256Str(orgCtx.bibPaperNames);
  const texHash = sha256Str(orgCtx.currentTex);

  const res = await callGeminiModel({
    projectId,
    sessionScope: 'outline',
    expectJson: false,
    modelOverride: getOutlineNeonModel(),
    effortOverride: 'high',
    timeoutMs: 240000,
    prepareTurn: ({ isContinuation, session }) => {
      let charsSaved = 0;
      let unchangedTabsSkipped = 0;

      const corpusSame =
        isContinuation &&
        session?.sentExtraBlocks?.get('outline:corpus')?.hash === corpusHash;
      const bibSame =
        isContinuation &&
        session?.sentExtraBlocks?.get('outline:bib')?.hash === bibHash;
      const texSame =
        isContinuation &&
        session?.sentExtraBlocks?.get('outline:tex')?.hash === texHash;

      if (corpusSame) {
        charsSaved += orgCtx.corpusTextBlock.length;
        unchangedTabsSkipped += 1;
      }
      if (bibSame) {
        charsSaved += orgCtx.bibPaperNames.length;
        unchangedTabsSkipped += 1;
      }
      if (texSame) {
        charsSaved += orgCtx.currentTex.length;
        unchangedTabsSkipped += 1;
      }

      const userPrompt = `TARGET CONFERENCE: ${orgCtx.conference}${
        orgCtx.corpusYearsRange ? ` (Top ${orgCtx.corpusPaperCount} most cited papers from ${orgCtx.corpusYearsRange})` : ''
      }

CURRENT .BIB PAPER NAMES (${orgCtx.bibCount} papers):
${bibSame ? '[UNCHANGED — exact .bib paper titles list already provided earlier in this same chat window]' : orgCtx.bibPaperNames}

CURRENT FINE-GRAINED OUTLINE BLOCKS (in order):
${outlineSummary || '(none yet)'}
${edgeSummary ? `\nDIRECTED SKIP CONNECTIONS:\n${edgeSummary}\n` : ''}
CURRENT MANUSCRIPT (${mainFile}):
${texSame ? '[UNCHANGED — exact current manuscript already provided earlier in this same chat window]' : orgCtx.currentTex}

REFERENCE STYLE CORPUS — TOP 10 MOST CITED ${orgCtx.conference} PAPERS (CONVERTED TO TEXT):
${corpusSame ? `[UNCHANGED — top ${orgCtx.corpusPaperCount} ${orgCtx.conference} papers corpus already provided earlier in this same chat window]` : orgCtx.corpusTextBlock}

USER REQUEST FOR NEW BLOCK (kind=${kind}):
${description}

Generate the new LaTeX concept block matching ${orgCtx.conference} style and the user's existing notation.`;

      return {
        systemInstruction,
        userPrompt,
        deltaStats: {
          unchangedTabsSkipped,
          unchangedPdfsSkipped: 0,
          charsSaved,
          pdfBytesSaved: 0,
        },
        commitToSession: (sess) => {
          sess.sentExtraBlocks.set('outline:corpus', {
            hash: corpusHash,
            label: `${orgCtx.conference} Top-10 Corpus`,
            chars: orgCtx.corpusTextBlock.length,
            sentTurn: sess.turnCount,
          });
          sess.sentExtraBlocks.set('outline:bib', {
            hash: bibHash,
            label: '.bib paper names',
            chars: orgCtx.bibPaperNames.length,
            sentTurn: sess.turnCount,
          });
          sess.sentExtraBlocks.set('outline:tex', {
            hash: texHash,
            label: mainFile,
            chars: orgCtx.currentTex.length,
            sentTurn: sess.turnCount,
          });
        },
      };
    },
  });

  if (res.handoff) {
    return { handoff: true, readyPrompt: res.readyPrompt };
  }

  const raw = String(res.rawText || '');
  const titleMatch = raw.match(/<<<TITLE_START>>>\r?\n?([\s\S]*?)\r?\n?<<<TITLE_END>>>/);
  const latexMatch = raw.match(/<<<LATEX_START>>>\r?\n?([\s\S]*?)\r?\n?<<<LATEX_END>>>/);

  const latex = latexMatch ? latexMatch[1].trim() : stripOuterCodeFences(raw);
  let title = titleMatch ? titleMatch[1].trim() : '';
  if (!title) {
    const secMatch = latex.match(/\\(?:sub)?section\*?\{([^}]+)\}/);
    title = secMatch ? cleanHeadingTitle(secMatch[1]) : description.trim().slice(0, 56);
  }

  const block = {
    id: `blk-ai-${Date.now().toString(36)}`,
    kind,
    sectionTitle: kind === 'section' ? title : 'AI Added Concept',
    title,
    latex,
    preview: cleanLatexPreview(latex),
    status: 'active',
    aiGenerated: true,
  };

  return {
    block,
    model: res.model,
    effort: res.effort,
    corpusPaperCount: orgCtx.corpusPaperCount,
  };
}

/**
 * Organize Mode AI Action 2 (always Neon High):
 * When returning from Outline Mode to Edit Mode, rewrites the WHOLE manuscript body using:
 *   1. The user's finalized fine-grained outline order (strictly excluding "Put Aside" blocks)
 *   2. Every one-way directed skip connection (fromId -> toId: note)
 *   3. The project's .bib file & paper names
 *   4. The target conference's top 10 most cited papers from the past 3 years (converted to text)
 * Preserves original preamble & postamble intact so main.tex compiles immediately into the updated PDF!
 */
export async function applyOutlineToProject({
  projectId,
  projectDir,
  conference,
  outline,
  rewriteWholePaper = true,
  reparseWithAi = false,
  author = 'Local Author',
  onStage = null,
}) {
  const mainFile = outline?.mainFile || 'main.tex';
  const blocks = Array.isArray(outline?.blocks) ? outline.blocks.map((b) => ({ ...b })) : [];
  const edges = Array.isArray(outline?.edges) ? outline.edges : [];
  const blockById = new Map(blocks.map((b) => [b.id, b]));
  const activeBlocks = blocks.filter((b) => b.status !== 'aside' && String(b.latex || '').trim());
  const asideBlocks = blocks.filter((b) => b.status === 'aside');

  const activeEdges = edges.filter(
    (e) =>
      e.fromId &&
      e.toId &&
      e.fromId !== e.toId &&
      e.note &&
      blockById.get(e.fromId)?.status !== 'aside' &&
      blockById.get(e.toId)?.status !== 'aside'
  );

  let nextTex = reassembleBlocksToTex({
    preamble: outline?.preamble || '',
    postamble: outline?.postamble || '',
    blocks,
  });
  let aiRewritten = false;
  let aiModelUsed = null;
  let aiEffortUsed = null;
  let corpusPaperCount = 0;

  if (rewriteWholePaper && activeBlocks.length > 0) {
    onStage?.('rewriting');
    const orgCtx = buildOrganizePromptContext(projectId, projectDir, conference, mainFile);
    corpusPaperCount = orgCtx.corpusPaperCount;

    const orderedOutlineSpec = activeBlocks
      .map((b, idx) => {
        const secTag = b.sectionTitle ? `Section: ${b.sectionTitle} | ` : '';
        return `### BLOCK #${idx + 1} [${b.id} | ${secTag}kind=${b.kind}] — ${b.title}\n${b.latex}`;
      })
      .join('\n\n');

    const asideList =
      asideBlocks.length > 0
        ? asideBlocks.map((b) => `- [EXCLUDED / PUT ASIDE] ${b.title}: ${b.preview.slice(0, 110)}`).join('\n')
        : '(None)';

    const skipEdgesSpec =
      activeEdges.length > 0
        ? activeEdges
            .map((e, i) => {
              const srcIdx = activeBlocks.findIndex((b) => b.id === e.fromId) + 1;
              const tgtIdx = activeBlocks.findIndex((b) => b.id === e.toId) + 1;
              const src = blockById.get(e.fromId);
              const tgt = blockById.get(e.toId);
              return `${i + 1}. BLOCK #${srcIdx} ("${src?.title}") ---> BLOCK #${tgtIdx} ("${tgt?.title}"):\n   What BLOCK #${srcIdx} MUST say about BLOCK #${tgtIdx}: ${e.note}`;
            })
            .join('\n')
        : '(No explicit skip connections; ensure natural scholarly transitions between consecutive blocks.)';

    const systemInstruction = `You are a world-class academic author and LaTeX manuscript editor rewriting a FULL research paper for submission to "${orgCtx.conference}".
You are given:
1. The original `.tex` manuscript (read-only reference for custom macros, notation conventions, labels, and original context).
2. The user's exact finalized fine-grained OUTLINE (ordered concept blocks, including any new blocks they added).
3. Blocks the user explicitly PUT ASIDE — you MUST strictly OMIT all content from Put-Aside blocks even though they appear in the original `.tex` reference.
4. One-way DIRECTED SKIP CONNECTIONS (Block A -> Block B) specifying what Block A should say about Block B.
5. The project's .bib citation keys and paper titles (titles only — look up / draw on a cited paper's details yourself only if truly needed; cite ONLY valid keys from this list).
6. Converted text of the TOP 10 MOST CITED ${orgCtx.conference} PAPERS from the past 3 years — match their rhetorical polish, clarity, section structure, transitions, and mathematical rigor.

CRITICAL REQUIREMENTS:
- Output ONLY the complete LaTeX document BODY (everything strictly between \\begin{document} / \\maketitle and \\bibliographystyle / \\bibliography / \\end{document}). Do NOT output \\documentclass, preamble packages, \\begin{document}, \\maketitle, \\bibliography, or \\end{document} because those are preserved automatically!
- Follow the EXACT sequence of the active outline blocks (#1 through #${activeBlocks.length}).
- Preserve ALL valid mathematical theorems, lemmas, equations, proof steps, numerical values, tables, TikZ/figures, and \\label{...} / \\ref{...} / \\cite{...} commands accurately — never drop equations, tables, or figures that belong to active blocks!
- Rewrite the prose throughout the entire manuscript so it reads naturally, humanly, and cohesively in top-tier ${orgCtx.conference} style, incorporating every directed skip connection cleanly.
- Respond using ONLY these exact delimiters (raw LaTeX verbatim, no markdown code fences):
<<<DOCUMENT_BODY_START>>>
<complete rewritten LaTeX body from Abstract through Conclusion>
<<<DOCUMENT_BODY_END>>>`;

    const corpusHash = sha256Str(`${orgCtx.conference}|${orgCtx.corpusTextBlock}`);
    const bibHash = sha256Str(orgCtx.bibPaperNames);
    const texHash = sha256Str(orgCtx.currentTex);

    const res = await callGeminiModel({
      projectId,
      sessionScope: 'outline',
      expectJson: false,
      modelOverride: getOutlineNeonModel(),
      effortOverride: 'high',
      timeoutMs: 300000,
      prepareTurn: ({ isContinuation, session }) => {
        let charsSaved = 0;
        let unchangedTabsSkipped = 0;

        const corpusSame =
          isContinuation &&
          session?.sentExtraBlocks?.get('outline:corpus')?.hash === corpusHash;
        const bibSame =
          isContinuation &&
          session?.sentExtraBlocks?.get('outline:bib')?.hash === bibHash;
        const texSame =
          isContinuation &&
          session?.sentExtraBlocks?.get('outline:tex')?.hash === texHash;

        if (corpusSame) {
          charsSaved += orgCtx.corpusTextBlock.length;
          unchangedTabsSkipped += 1;
        }
        if (bibSame) {
          charsSaved += orgCtx.bibPaperNames.length;
          unchangedTabsSkipped += 1;
        }
        if (texSame) {
          charsSaved += orgCtx.currentTex.length;
          unchangedTabsSkipped += 1;
        }

        const userPrompt = `TARGET CONFERENCE: ${orgCtx.conference}${
          orgCtx.corpusYearsRange ? ` (Top ${orgCtx.corpusPaperCount} most cited papers from ${orgCtx.corpusYearsRange})` : ''
        }

PROJECT .BIB PAPER TITLES (${orgCtx.bibCount} entries — titles only; look up details yourself only if really needed):
${bibSame ? '[UNCHANGED — exact .bib paper titles list already provided earlier in this same chat window]' : orgCtx.bibPaperNames}

TOP 10 MOST CITED ${orgCtx.conference} PAPERS (CONVERTED TO TEXT — STYLE REFERENCE):
${corpusSame ? `[UNCHANGED — top ${orgCtx.corpusPaperCount} ${orgCtx.conference} papers corpus already provided earlier in this same chat window]` : orgCtx.corpusTextBlock}

ORIGINAL .TEX MANUSCRIPT (READ-ONLY REFERENCE FOR MACROS, NOTATION & CONTEXT — FOLLOW THE NEW ORDERED OUTLINE BELOW AND STRICTLY OMIT PUT-ASIDE BLOCKS):
${texSame ? '[UNCHANGED — exact original .tex manuscript already provided earlier in this same chat window]' : orgCtx.currentTex}

BLOCKS EXPLICITLY PUT ASIDE (DO NOT INCLUDE THESE IN THE REWRITTEN PAPER):
${asideList}

DIRECTED ONE-WAY SKIP CONNECTIONS TO WEAVE INTO SOURCE BLOCKS:
${skipEdgesSpec}

FINALIZED ORDERED ACTIVE OUTLINE BLOCKS (${activeBlocks.length} blocks — FOLLOW THIS EXACT ORDER):
${orderedOutlineSpec}

Rewrite the entire document body cleanly between <<<DOCUMENT_BODY_START>>> and <<<DOCUMENT_BODY_END>>>.`;

        return {
          systemInstruction,
          userPrompt,
          deltaStats: {
            unchangedTabsSkipped,
            unchangedPdfsSkipped: 0,
            charsSaved,
            pdfBytesSaved: 0,
          },
          commitToSession: (sess) => {
            sess.sentExtraBlocks.set('outline:corpus', {
              hash: corpusHash,
              label: `${orgCtx.conference} Top-10 Corpus`,
              chars: orgCtx.corpusTextBlock.length,
              sentTurn: sess.turnCount,
            });
            sess.sentExtraBlocks.set('outline:bib', {
              hash: bibHash,
              label: '.bib paper names',
              chars: orgCtx.bibPaperNames.length,
              sentTurn: sess.turnCount,
            });
            sess.sentExtraBlocks.set('outline:tex', {
              hash: texHash,
              label: mainFile,
              chars: orgCtx.currentTex.length,
              sentTurn: sess.turnCount,
            });
          },
        };
      },
    });

    if (!res.handoff && res.rawText) {
      const bodyMatch = res.rawText.match(
        /<<<DOCUMENT_BODY_START>>>\r?\n?([\s\S]*?)\r?\n?<<<DOCUMENT_BODY_END>>>/
      );
      let rewrittenBody = bodyMatch ? bodyMatch[1].trim() : stripOuterCodeFences(res.rawText);

      // Guardrail: strip accidental \begin{document}/\end{document} wrappers if Gemini included them
      rewrittenBody = rewrittenBody
        .replace(/^[\s\S]*?\\begin\{document\}\s*(?:\\maketitle\s*)?/i, '')
        .replace(/\s*\\end\{document\}[\s\S]*$/i, '')
        .trim();

      if (rewrittenBody.length >= 120) {
        const pre = outline?.preamble ? `${outline.preamble.replace(/\s+$/, '')}\n\n` : '';
        const post = outline?.postamble ? `\n\n${outline.postamble.replace(/^\s+/, '')}` : '\n';
        nextTex = `${pre}${rewrittenBody}${post}`;
        aiRewritten = true;
        aiModelUsed = res.model;
        aiEffortUsed = res.effort;
      }
    }
  }

  // Always snapshot & label the EXACT pre-rewrite manuscript into Overleaf-style History
  // BEFORE overwriting main.tex (using label so recordSnapshot always creates a restorable checkpoint!)
  const tsLabel = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const preLabel = `Before Outline Rewrite (${tsLabel})`;
  const preSnap = await recordSnapshot(projectDir, {
    message: `Before Outline ${aiRewritten ? 'AI Rewrite' : 'Reorder'} (${mainFile})`,
    author,
    source: 'checkpoint',
    label: preLabel,
  });
  if (preSnap?.hash) {
    saveOutlineSnapshotForCommit(projectDir, preSnap.hash, { ...outline, mainFile, blocks, edges });
  }

  // Save updated main.tex and re-sync outline blocks cleanly (keeping Put-Aside blocks safely preserved!)
  writeTextFile(projectDir, mainFile, nextTex);

  let reparsed = null;
  if (aiRewritten) {
    if (reparseWithAi) onStage?.('reparsing');
    reparsed = reparseWithAi
      ? await parseTexToOutlineBlocksWithGemini(nextTex, projectId)
      : parseTexToOutlineBlocks(nextTex);
  }
  const savedOutline = saveProjectOutline(
    projectDir,
    {
      ...(reparsed || outline),
      mainFile,
      blocks: reparsed
        ? [...reparsed.blocks, ...asideBlocks]
        : attachLineNumbersToBlocks(nextTex, blocks),
      edges: aiRewritten ? [] : edges,
    },
    { markCommitted: true }
  );

  saveProjectMeta(projectDir, {
    conference: conference || readProjectMeta(projectDir).conference,
    outlinedOnce: true,
  });

  const postLabel = aiRewritten
    ? `Outline AI Rewrite (${conference || 'Neon High'} · ${tsLabel})`
    : `Outline (${activeBlocks.length} blocks · ${tsLabel})`;
  const snap = await recordSnapshot(projectDir, {
    message: aiRewritten
      ? `Outline AI Rewrite (${conference || 'conference'} · Neon High · ${activeBlocks.length} blocks, ${asideBlocks.length} aside, ${activeEdges.length} skip links)`
      : `Organized outline (${activeBlocks.length} active, ${asideBlocks.length} aside)`,
    author,
    source: 'outline',
    label: postLabel,
  });
  if (snap?.hash) {
    saveOutlineSnapshotForCommit(projectDir, snap.hash, savedOutline);
  }

  return {
    mainFile,
    texContent: nextTex,
    outline: savedOutline,
    aiRewritten,
    model: aiModelUsed,
    effort: aiEffortUsed,
    corpusPaperCount,
    preRewriteCommit: preSnap?.hash || null,
    postRewriteCommit: snap?.hash || null,
    activeCount: activeBlocks.length,
    asideCount: asideBlocks.length,
    skipConnectionsCount: activeEdges.length,
  };
}
