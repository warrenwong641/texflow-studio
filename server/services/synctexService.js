import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { resolveSafePath } from './projectService.js';

const execFileAsync = promisify(execFile);

/**
 * Inspect compiled PDF for exact total pages, References start page,
 * and estimated body page usage (e.g. for conference page budgets).
 */
export async function inspectCompiledPdfBudget(projectDir, pdfRelPath = 'main.pdf') {
  const fullPdf = resolveSafePath(projectDir, pdfRelPath);
  if (!fs.existsSync(fullPdf)) return null;

  let totalPages = 0;
  try {
    const { stdout } = await execFileAsync('pdfinfo', [fullPdf], { timeout: 8000 });
    const m = String(stdout || '').match(/^Pages:\s*(\d+)/m);
    if (m) totalPages = parseInt(m[1], 10);
  } catch {
    // fallback via pdftotext form-feeds below
  }

  let pages = [];
  try {
    const { stdout } = await execFileAsync('pdftotext', ['-enc', 'UTF-8', fullPdf, '-'], {
      maxBuffer: 15 * 1024 * 1024,
      timeout: 12000,
    });
    const raw = String(stdout || '').split('\f');
    for (let i = 0; i < raw.length; i++) {
      const txt = raw[i].replace(/\r\n/g, '\n').trim();
      if (!txt && i === raw.length - 1) continue;
      pages.push({ pageNumber: i + 1, text: txt, chars: txt.length });
    }
  } catch {
    pages = [];
  }

  if (!totalPages) totalPages = pages.length || 1;

  let referencesStartPage = null;
  let charsBeforeRefsOnSplitPage = 0;
  for (const p of pages) {
    const m = p.text.match(/^\s*(?:R\s*EFERENCES|REFERENCES|References|Bibliography)\s*$/m);
    if (m && m.index !== undefined) {
      referencesStartPage = p.pageNumber;
      charsBeforeRefsOnSplitPage = p.text.slice(0, m.index).trim().length;
      break;
    }
  }

  // Estimate average characters per full body page to compute fractional fill of last body page
  const fullBodyPages = pages.filter((p) => {
    if (referencesStartPage && p.pageNumber >= referencesStartPage) return false;
    if (!referencesStartPage && p.pageNumber === totalPages && totalPages > 1) return false;
    return p.chars > 500;
  });
  const avgChars =
    fullBodyPages.length > 0
      ? fullBodyPages.reduce((s, p) => s + p.chars, 0) / fullBodyPages.length
      : Math.max(2500, pages[0]?.chars || 2500);

  let bodyPages = totalPages;
  let refPages = 0;
  if (referencesStartPage !== null) {
    const fracOnSplit = Math.min(0.95, +(charsBeforeRefsOnSplitPage / Math.max(1200, avgChars)).toFixed(2));
    bodyPages = +((referencesStartPage - 1) + (charsBeforeRefsOnSplitPage > 120 ? fracOnSplit : 0)).toFixed(2);
    refPages = totalPages - referencesStartPage + 1;
  } else if (pages.length > 0) {
    const last = pages[pages.length - 1];
    const frac = Math.min(1, Math.max(0.08, +(last.chars / Math.max(1200, avgChars)).toFixed(2)));
    bodyPages = +((totalPages - 1) + frac).toFixed(2);
  }

  return {
    totalPages,
    bodyPages,
    refPages,
    referencesStartPage,
    updatedAt: Date.now(),
  };
}

function collectTexFiles(projectDir, relDir = '', out = []) {
  const skip = new Set(['.git', '.texflow', 'node_modules', 'reference-pdfs', 'references']);
  const dir = relDir ? path.join(projectDir, relDir) : projectDir;
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (skip.has(entry.name)) continue;
    const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      collectTexFiles(projectDir, rel, out);
    } else if (entry.name.toLowerCase().endsWith('.tex')) {
      out.push(rel);
    }
  }
  return out;
}

function normalizeTexForMatch(str) {
  return String(str || '')
    .replace(/%.*$/gm, ' ')
    .replace(/\\(?:cite|ref|eqref|label|usepackage|input|include)\*?\{[^}]*\}/g, ' ')
    .replace(/\\[a-zA-Z@]+\*?/g, ' ')
    .replace(/[^a-zA-Z0-9]+/g, ' ')
    .toLowerCase()
    .trim();
}

function fallbackFindTexLocationByText(projectDir, clickedText) {
  const queryNorm = normalizeTexForMatch(clickedText);
  const queryWords = queryNorm.split(/\s+/).filter((w) => w.length >= 3);
  if (queryWords.length === 0) return null;

  const querySet = new Set(queryWords);
  const texFiles = collectTexFiles(projectDir);
  let best = null;

  for (const relFile of texFiles) {
    let lines;
    try {
      lines = fs.readFileSync(path.join(projectDir, relFile), 'utf8').split(/\r?\n/);
    } catch {
      continue;
    }

    for (let i = 0; i < lines.length; i++) {
      const rawLine = lines[i];
      if (!rawLine || rawLine.trim().startsWith('%')) continue;
      const winText = [rawLine, lines[i + 1] || ''].join(' ');
      const lineNorm = normalizeTexForMatch(rawLine);
      const winNorm = normalizeTexForMatch(winText);
      if (!winNorm) continue;

      const winWords = new Set(winNorm.split(/\s+/).filter((w) => w.length >= 3));
      const lineWords = new Set(lineNorm.split(/\s+/).filter((w) => w.length >= 3));

      let lineHits = 0;
      let winHits = 0;
      for (const w of querySet) {
        if (lineWords.has(w)) lineHits++;
        if (winWords.has(w)) winHits++;
      }

      if (winHits === 0) continue;
      const exactBonus = queryNorm.length >= 10 && winNorm.includes(queryNorm.slice(0, 32)) ? 5 : 0;
      const score = lineHits * 1.4 + winHits * 0.8 + (winHits / querySet.size) * 2.5 + exactBonus;
      if (!best || score > best.score) {
        best = { file: relFile, line: i + 1, score, winHits };
      }
    }
  }

  if (!best || best.winHits < Math.min(2, querySet.size)) return null;
  return {
    ok: true,
    file: best.file,
    line: best.line,
    column: 1,
    method: 'text-fallback',
  };
}

/**
 * Inverse SyncTeX: PDF (page, x, y in PDF points) -> exact .tex file & line number.
 * Falls back to matching clicked PDF text against project .tex files if SyncTeX is unavailable.
 */
export async function synctexInverseJump(projectDir, { pdfFile = 'main.pdf', page = 1, x = 72, y = 72, clickedText = '' }) {
  const fullPdf = resolveSafePath(projectDir, pdfFile);
  if (!fs.existsSync(fullPdf)) {
    throw new Error(`Compiled PDF not found: ${pdfFile}`);
  }
  const synctexGz = fullPdf.replace(/\.pdf$/i, '.synctex.gz');

  let synctexErr = null;
  if (fs.existsSync(synctexGz)) {
    try {
      const arg = `${Math.max(1, Math.round(page))}:${Math.round(x)}:${Math.round(y)}:${fullPdf}`;
      const { stdout } = await execFileAsync('synctex', ['edit', '-o', arg], {
        cwd: projectDir,
        timeout: 8000,
      });

      const text = String(stdout || '');
      const inputMatch = text.match(/^Input:(.+)$/m);
      const lineMatch = text.match(/^Line:(\d+)$/m);
      const colMatch = text.match(/^Column:(-?\d+)$/m);

      if (inputMatch && lineMatch) {
        const rawInput = inputMatch[1].trim();
        const absInput = path.resolve(projectDir, rawInput);
        const absProj = path.resolve(projectDir);
        let relFile = path.relative(absProj, absInput).replace(/\\/g, '/');
        if (relFile.startsWith('..')) {
          relFile = rawInput.replace(/\\/g, '/').replace(/^\.\//, '');
        }
        // Only accept if file actually exists inside project
        if (fs.existsSync(path.join(projectDir, relFile))) {
          return {
            ok: true,
            file: relFile,
            line: Math.max(1, parseInt(lineMatch[1], 10)),
            column: colMatch ? parseInt(colMatch[1], 10) : 1,
            method: 'synctex',
          };
        }
      }
      synctexErr = 'Could not resolve SyncTeX source location for that click.';
    } catch (err) {
      synctexErr = err.message;
    }
  } else {
    synctexErr = 'SyncTeX file (.synctex.gz) not found yet. Compile once to generate SyncTeX data.';
  }

  // Fallback: match clicked PDF text against project .tex source files
  if (clickedText && clickedText.trim()) {
    const matched = fallbackFindTexLocationByText(projectDir, clickedText);
    if (matched) return matched;
  }

  throw new Error(synctexErr || 'Could not locate matching .tex source for that click.');
}

/**
 * Fallback Forward Jump: match current .tex line/selection/paragraph content directly
 * against every page of the compiled PDF via `pdftotext` (works even without .synctex.gz
 * or when .tex has been edited since the last compile!).
 */
async function fallbackFindPdfPageByTexText(projectDir, pdfFile = 'main.pdf', texText = '', paragraphText = '') {
  const fullPdf = resolveSafePath(projectDir, pdfFile);
  if (!fs.existsSync(fullPdf)) return null;

  const primaryNorm = normalizeTexForMatch(texText);
  const paraNorm = normalizeTexForMatch(paragraphText);
  const primaryWords = primaryNorm.split(/\s+/).filter((w) => w.length >= 3);
  const paraWords = paraNorm.split(/\s+/).filter((w) => w.length >= 3);
  const queryWords = primaryWords.length >= 3 ? primaryWords : paraWords;
  if (queryWords.length === 0) return null;

  let stdout = '';
  try {
    const res = await execFileAsync('pdftotext', ['-enc', 'UTF-8', fullPdf, '-'], {
      maxBuffer: 20 * 1024 * 1024,
      timeout: 12000,
    });
    stdout = res.stdout || '';
  } catch {
    return null;
  }

  const rawPages = String(stdout).split('\f');
  const primarySet = new Set(primaryWords);
  const querySet = new Set(queryWords);
  const exactNeedle = primaryNorm.length >= 12 ? primaryNorm.slice(0, 48) : paraNorm.slice(0, 48);

  let best = null;
  for (let i = 0; i < rawPages.length; i++) {
    const pageText = rawPages[i];
    if (!pageText || !pageText.trim()) continue;
    const pageNorm = normalizeTexForMatch(pageText);
    if (!pageNorm) continue;
    const pageWords = new Set(pageNorm.split(/\s+/).filter((w) => w.length >= 3));

    let hits = 0;
    for (const w of querySet) {
      if (pageWords.has(w)) hits++;
    }
    let primaryHits = 0;
    for (const w of primarySet) {
      if (pageWords.has(w)) primaryHits++;
    }
    if (hits === 0) continue;

    const exactBonus = exactNeedle.length >= 12 && pageNorm.includes(exactNeedle) ? 10 : 0;
    const score =
      primaryHits * 1.6 +
      hits * 0.9 +
      (hits / Math.max(1, querySet.size)) * 3.0 +
      exactBonus;

    if (!best || score > best.score) {
      best = { page: i + 1, score, hits };
    }
  }

  if (!best || best.hits < Math.min(2, querySet.size)) return null;

  // Build a crisp plain-text anchor for canvas highlighting on that page
  const cleanHighlight = (primaryNorm.length >= 8 ? primaryNorm : paraNorm).slice(0, 140);
  return {
    ok: true,
    page: best.page,
    box: null,
    highlightText: cleanHighlight,
    method: 'text-fallback',
  };
}

/**
 * Forward SyncTeX + Content Fallback:
 * .tex (file, line, current text/paragraph) -> exact PDF page, bounding box, and highlight anchor.
 */
export async function synctexForwardJump(
  projectDir,
  { texFile = 'main.tex', line = 1, column = 1, pdfFile = 'main.pdf', texText = '', paragraphText = '' }
) {
  const fullTex = resolveSafePath(projectDir, texFile);
  const fullPdf = resolveSafePath(projectDir, pdfFile);
  if (!fs.existsSync(fullPdf)) {
    throw new Error(`Compiled PDF not found: ${pdfFile}. Compile once first.`);
  }

  const cleanHighlight = normalizeTexForMatch(texText || paragraphText).slice(0, 140);
  const synctexGz = fullPdf.replace(/\.pdf$/i, '.synctex.gz');

  let synctexErr = null;
  if (fs.existsSync(synctexGz)) {
    // Try both absolute path and project-relative path (handles Windows TeX Live path formatting differences)
    const candidates = [fullTex, texFile.replace(/\\/g, '/'), `./${texFile.replace(/\\/g, '/').replace(/^\.\//, '')}`];
    for (const texArg of candidates) {
      try {
        const inArg = `${Math.max(1, Math.round(line))}:${Math.max(1, Math.round(column))}:${texArg}`;
        const { stdout } = await execFileAsync('synctex', ['view', '-i', inArg, '-o', fullPdf], {
          cwd: projectDir,
          timeout: 8000,
        });

        const text = String(stdout || '');
        const pageMatch = text.match(/^Page:(\d+)$/m);
        const hMatch = text.match(/^h:([\d.-]+)$/m);
        const vMatch = text.match(/^v:([\d.-]+)$/m);
        const wMatch = text.match(/^W:([\d.-]+)$/m);
        const heightMatch = text.match(/^H:([\d.-]+)$/m);

        if (pageMatch) {
          return {
            ok: true,
            page: parseInt(pageMatch[1], 10),
            box: {
              x: hMatch ? parseFloat(hMatch[1]) : 72,
              y: vMatch ? parseFloat(vMatch[1]) : 120,
              width: wMatch ? Math.max(80, parseFloat(wMatch[1])) : 360,
              height: heightMatch ? Math.max(14, parseFloat(heightMatch[1])) : 20,
            },
            highlightText: cleanHighlight,
            method: 'synctex',
          };
        }
      } catch (err) {
        synctexErr = err.message;
      }
    }
  } else {
    synctexErr = 'SyncTeX file (.synctex.gz) not found yet.';
  }

  // Fallback: match the current .tex line/selection/paragraph content directly against compiled PDF pages!
  if (texText || paragraphText) {
    const matched = await fallbackFindPdfPageByTexText(projectDir, pdfFile, texText, paragraphText);
    if (matched) return matched;
  }

  throw new Error(synctexErr || `Could not locate ${texFile}:${line} in ${pdfFile}.`);
}
