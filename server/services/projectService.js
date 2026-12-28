import fs from 'fs';
import path from 'path';
import archiver from 'archiver';

export const WORKSPACE_ROOT = path.resolve(process.cwd(), 'workspace');
export const REF_LIBRARY_ROOT = path.resolve(process.cwd(), 'reference-pdfs');
export const DEFAULT_PROJECT = 'demo-paper';

const IGNORED_NAMES = new Set(['.git', '.gitignore', '.texflow', 'node_modules', '.DS_Store']);
const AUX_EXTENSIONS = new Set(['.aux', '.log', '.out', '.toc', '.bbl', '.blg', '.fls', '.fdb_latexmk', '.synctex.gz', '.nav', '.snm', '.vrb']);

export function sanitizeProjectId(projectId = DEFAULT_PROJECT) {
  return String(projectId || DEFAULT_PROJECT).replace(/[^a-zA-Z0-9._-]/g, '') || DEFAULT_PROJECT;
}

export function getProjectDir(projectId = DEFAULT_PROJECT) {
  const safeId = sanitizeProjectId(projectId);
  const dir = path.join(WORKSPACE_ROOT, safeId);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

/**
 * Separate folder outside the TeX project workspace for Reference Paper PDFs.
 * Keeps reference PDFs completely excluded when exporting the TeX project as ZIP.
 */
export function getRefLibraryDir(projectId = DEFAULT_PROJECT) {
  const safeId = sanitizeProjectId(projectId);
  const dir = path.join(REF_LIBRARY_ROOT, safeId);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

export function resolveSafePath(projectDir, relPath) {
  const normalized = path.normalize(relPath || '').replace(/^(\.\.[/\\])+/, '');
  const full = path.resolve(projectDir, normalized);
  if (!full.startsWith(path.resolve(projectDir))) {
    throw new Error('Path traversal rejected');
  }
  return full;
}

export function resolveSafeRefPath(projectId, refPath) {
  const refDir = getRefLibraryDir(projectId);
  const cleaned = String(refPath || '').replace(/^ref:/i, '').replace(/^references[/\\]/i, '');
  return resolveSafePath(refDir, cleaned);
}

/**
 * One-time migration: move any legacy PDFs out of workspace/<project>/references/
 * into the separate reference-pdfs/<project>/ folder so TeX projects stay clean.
 */
export function migrateLegacyProjectRefs(projectId, projectDir) {
  const legacyDir = path.join(projectDir, 'references');
  if (!fs.existsSync(legacyDir) || !fs.statSync(legacyDir).isDirectory()) return;

  const refDir = getRefLibraryDir(projectId);
  const entries = fs.readdirSync(legacyDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile() || path.extname(entry.name).toLowerCase() !== '.pdf') continue;
    const src = path.join(legacyDir, entry.name);
    const dst = path.join(refDir, entry.name);
    if (!fs.existsSync(dst)) {
      fs.copyFileSync(src, dst);
    }
    try {
      fs.unlinkSync(src);
    } catch {
      // ignore if locked
    }
  }

  try {
    if (fs.readdirSync(legacyDir).length === 0) {
      fs.rmdirSync(legacyDir);
    }
  } catch {
    // ignore if non-empty
  }
}

export function listProjects() {
  if (!fs.existsSync(WORKSPACE_ROOT)) fs.mkdirSync(WORKSPACE_ROOT, { recursive: true });
  return fs
    .readdirSync(WORKSPACE_ROOT, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
    .map((d) => {
      const projPath = path.join(WORKSPACE_ROOT, d.name);
      let meta = { conference: '', outlinedOnce: true };
      try {
        const metaFile = path.join(projPath, '.texflow', 'project-meta.json');
        if (fs.existsSync(metaFile)) {
          meta = { ...meta, ...JSON.parse(fs.readFileSync(metaFile, 'utf8')) };
        }
      } catch {
        // ignore
      }
      return {
        id: d.name,
        name: d.name,
        path: projPath,
        conference: meta.conference || '',
        outlinedOnce: meta.outlinedOnce !== false,
      };
    });
}

export function createProject(projectName, options = {}) {
  const { conference = '', texContent = '', bibContent = '', bibFilename = 'references.bib' } = options;
  const safeId = projectName.trim().toLowerCase().replace(/[^a-z0-9-_]+/g, '-') || `project-${Date.now()}`;
  const dir = path.join(WORKSPACE_ROOT, safeId);
  const alreadyExists = fs.existsSync(dir);
  if (!alreadyExists) {
    fs.mkdirSync(dir, { recursive: true });
    const initialTex =
      String(texContent || '').trim() ||
      `\\documentclass[11pt,a4paper]{article}\n\\usepackage[utf8]{inputenc}\n\\usepackage{amsmath,amssymb}\n\\usepackage{hyperref}\n\\title{${projectName.replace(/[\\{}]/g, '')}}\n\\author{Author Name}\n\\date{\\today}\n\\begin{document}\n\\maketitle\n\\section{Introduction}\nStart writing your manuscript here.\n\\end{document}\n`;
    fs.writeFileSync(path.join(dir, 'main.tex'), initialTex, 'utf8');
    if (String(bibContent || '').trim()) {
      const safeBib = path.basename(bibFilename || 'references.bib').endsWith('.bib')
        ? path.basename(bibFilename || 'references.bib')
        : 'references.bib';
      fs.writeFileSync(path.join(dir, safeBib), String(bibContent), 'utf8');
    }
  }
  const texflowDir = path.join(dir, '.texflow');
  fs.mkdirSync(texflowDir, { recursive: true });
  const meta = {
    conference: String(conference || '').trim(),
    outlinedOnce: false,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  fs.writeFileSync(path.join(texflowDir, 'project-meta.json'), JSON.stringify(meta, null, 2), 'utf8');
  getRefLibraryDir(safeId);
  return { id: safeId, name: safeId, path: dir, conference: meta.conference, outlinedOnce: false };
}

export function buildFileTree(projectDir, relDir = '', includeAux = false) {
  const fullDir = relDir ? path.join(projectDir, relDir) : projectDir;
  if (!fs.existsSync(fullDir)) return [];
  const entries = fs.readdirSync(fullDir, { withFileTypes: true });
  const result = [];

  for (const entry of entries) {
    if (IGNORED_NAMES.has(entry.name)) continue;
    if (!includeAux && entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (AUX_EXTENSIONS.has(ext) || entry.name.endsWith('.synctex.gz')) continue;
    }
    const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
    const fullPath = path.join(fullDir, entry.name);
    if (entry.isDirectory()) {
      result.push({
        name: entry.name,
        path: relPath,
        type: 'directory',
        children: buildFileTree(projectDir, relPath, includeAux),
      });
    } else {
      const stat = fs.statSync(fullPath);
      const ext = path.extname(entry.name).toLowerCase();
      result.push({
        name: entry.name,
        path: relPath,
        type: 'file',
        ext,
        size: stat.size,
        mtime: stat.mtimeMs,
        isPdf: ext === '.pdf',
        isTex: ext === '.tex' || ext === '.bib' || ext === '.sty' || ext === '.cls' || ext === '.txt' || ext === '.md',
      });
    }
  }

  result.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return result;
}

export function listAllFilesFlat(projectDir, relDir = '') {
  const tree = buildFileTree(projectDir, relDir, false);
  const flat = [];
  const walk = (nodes) => {
    for (const node of nodes) {
      if (node.type === 'directory') walk(node.children || []);
      else flat.push(node);
    }
  };
  walk(tree);
  return flat;
}

export function readTextFile(projectDir, relPath) {
  const full = resolveSafePath(projectDir, relPath);
  if (!fs.existsSync(full)) throw new Error(`File not found: ${relPath}`);
  const stat = fs.statSync(full);
  return {
    path: relPath,
    content: fs.readFileSync(full, 'utf8'),
    mtime: stat.mtimeMs,
    size: stat.size,
  };
}

export function writeTextFile(projectDir, relPath, content) {
  const full = resolveSafePath(projectDir, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  const stat = fs.statSync(full);
  return { path: relPath, mtime: stat.mtimeMs, size: stat.size };
}

export function deleteFileOrDir(projectDir, relPath) {
  const full = resolveSafePath(projectDir, relPath);
  if (!fs.existsSync(full)) return false;
  fs.rmSync(full, { recursive: true, force: true });
  return true;
}

export function deleteRefPdf(projectId, refPath) {
  const full = resolveSafeRefPath(projectId, refPath);
  if (!fs.existsSync(full)) return false;
  fs.rmSync(full, { force: true });
  return true;
}

export function renameFileOrDir(projectDir, oldRelPath, newRelPath) {
  const oldFull = resolveSafePath(projectDir, oldRelPath);
  const newFull = resolveSafePath(projectDir, newRelPath);
  if (!fs.existsSync(oldFull)) throw new Error(`Source not found: ${oldRelPath}`);
  fs.mkdirSync(path.dirname(newFull), { recursive: true });
  fs.renameSync(oldFull, newFull);
  return { oldPath: oldRelPath, newPath: newRelPath };
}

/**
 * Parse BibTeX entries with brace-depth awareness so nested LaTeX accents
 * like {\L}ukasz or {Attention Is All You Need} parse cleanly.
 */
function parseBibtexEntries(text) {
  const entries = [];
  let i = 0;
  const len = text.length;

  while (i < len) {
    const at = text.indexOf('@', i);
    if (at === -1) break;
    const headerMatch = text.slice(at).match(/^@([a-zA-Z]+)\s*\{\s*([^,\s]+)\s*,/);
    if (!headerMatch) {
      i = at + 1;
      continue;
    }

    const entryType = headerMatch[1].toLowerCase();
    const key = headerMatch[2].trim();
    const braceStart = text.indexOf('{', at);
    let depth = 0;
    let end = braceStart;
    for (; end < len; end++) {
      if (text[end] === '{') depth++;
      else if (text[end] === '}') {
        depth--;
        if (depth === 0) break;
      }
    }

    if (depth !== 0) break;
    const bodyStart = at + headerMatch[0].length;
    const body = text.slice(bodyStart, end);
    i = end + 1;

    if (entryType === 'comment' || entryType === 'preamble' || entryType === 'string') continue;

    const fields = {};
    let p = 0;
    while (p < body.length) {
      while (p < body.length && /[\s,]/.test(body[p])) p++;
      const nameMatch = body.slice(p).match(/^([a-zA-Z0-9_-]+)\s*=\s*/);
      if (!nameMatch) {
        const nextComma = body.indexOf(',', p);
        if (nextComma === -1) break;
        p = nextComma + 1;
        continue;
      }
      const fieldName = nameMatch[1].toLowerCase();
      p += nameMatch[0].length;

      let val = '';
      if (body[p] === '{') {
        let d = 0;
        const vStart = p + 1;
        for (; p < body.length; p++) {
          if (body[p] === '{') d++;
          else if (body[p] === '}') {
            d--;
            if (d === 0) {
              val = body.slice(vStart, p);
              p++;
              break;
            }
          }
        }
      } else if (body[p] === '"') {
        const vStart = p + 1;
        p++;
        while (p < body.length && !(body[p] === '"' && body[p - 1] !== '\\')) p++;
        val = body.slice(vStart, p);
        p++;
      } else {
        const vStart = p;
        while (p < body.length && body[p] !== ',' && body[p] !== '\n') p++;
        val = body.slice(vStart, p);
      }
      fields[fieldName] = val.replace(/\s+/g, ' ').trim();
    }

    entries.push({ entryType, key, fields });
  }

  return entries;
}

function extractArxivId(fields) {
  const candidates = [
    fields.eprint,
    fields.arxivid,
    fields.arxiv,
    fields.url,
    fields.doi,
    fields.journal,
    fields.note,
    fields.howpublished,
  ].filter(Boolean);

  for (const raw of candidates) {
    const str = String(raw);
    const m1 = str.match(/(?:arxiv\.org\/(?:abs|pdf)\/|arXiv:|10\.48550\/arXiv\.)([0-9]{4}\.[0-9]{4,5}(?:v\d+)?)/i);
    if (m1) return m1[1];
    const m2 = str.match(/(?:arxiv\.org\/(?:abs|pdf)\/|arXiv:)([a-z-]+(?:\.[A-Z]{2})?\/[0-9]{7}(?:v\d+)?)/i);
    if (m2) return m2[1];
    if (fields.eprint === raw && /^[0-9]{4}\.[0-9]{4,5}(?:v\d+)?$/.test(str.trim())) {
      return str.trim();
    }
  }
  return '';
}

function cleanBibLatexText(raw) {
  return String(raw || '')
    .replace(/\\['"`^~=.uvHcdbtr]\{?([a-zA-Z])\}?/g, '$1')
    .replace(/\{\\([a-zA-Z]+)\}/g, '$1')
    .replace(/[{}]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * List all PDFs in the separate reference-pdfs/<projectId>/ folder.
 */
export function listRefLibraryPdfs(projectId) {
  const refDir = getRefLibraryDir(projectId);
  if (!fs.existsSync(refDir)) return [];
  return fs
    .readdirSync(refDir, { withFileTypes: true })
    .filter((d) => d.isFile() && path.extname(d.name).toLowerCase() === '.pdf')
    .map((d) => {
      const full = path.join(refDir, d.name);
      const stat = fs.statSync(full);
      return {
        name: d.name,
        path: `ref:${d.name}`,
        fullPath: full,
        size: stat.size,
        mtime: stat.mtimeMs,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Parse .bib files in the TeX project and link citation keys to PDFs stored
 * in the SEPARATE reference-pdfs/<project>/ folder.
 */
export function getReferencePapers(projectId, projectDir) {
  const safeId = sanitizeProjectId(projectId);
  migrateLegacyProjectRefs(safeId, projectDir);

  const flat = listAllFilesFlat(projectDir);
  const bibFiles = flat.filter((f) => f.ext === '.bib');
  const pdfFiles = listRefLibraryPdfs(safeId);

  const citations = [];
  const pdfByBase = new Map();
  for (const pdf of pdfFiles) {
    pdfByBase.set(pdf.name.toLowerCase(), pdf);
  }

  for (const bib of bibFiles) {
    try {
      const text = fs.readFileSync(path.join(projectDir, bib.path), 'utf8');
      const parsedEntries = parseBibtexEntries(text);

      for (const { entryType, key, fields } of parsedEntries) {
        const title = cleanBibLatexText(fields.title) || key;
        const author = cleanBibLatexText(fields.author);
        const year = cleanBibLatexText(fields.year);
        const doi = (fields.doi || '').replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '').trim();
        const arxivId = extractArxivId(fields);
        const url = (fields.url || '').trim();
        const pdfUrl = (fields.pdf || '').trim();
        const explicitFile = (fields.file || '').trim();

        let matchedPdf = null;
        if (explicitFile) {
          const cleaned = explicitFile.replace(/^:+|:pdf$/gi, '').trim();
          const base = path.basename(cleaned).toLowerCase();
          if (pdfByBase.has(base)) {
            matchedPdf = pdfByBase.get(base);
          }
        }
        if (!matchedPdf) {
          const cleanKey = key.toLowerCase().replace(/[^a-z0-9]/g, '');
          const cleanArxiv = arxivId.toLowerCase().replace(/[^a-z0-9]/g, '');
          const titleStop = new Set(['the', 'and', 'for', 'with', 'from', 'over', 'into', 'via', 'using', 'based', 'of', 'in', 'on', 'to', 'by', 'an']);
          const titleWords = title
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, ' ')
            .trim()
            .split(/\s+/)
            .filter((w) => (w.length >= 3 || /^\d+$/.test(w)) && !titleStop.has(w));
          const titleNorm = title.toLowerCase().replace(/[^a-z0-9]/g, '');

          matchedPdf = pdfFiles.find((p) => {
            const baseRaw = path.basename(p.name, '.pdf');
            const base = baseRaw.toLowerCase().replace(/[^a-z0-9]/g, '');
            if (base === cleanKey) return true;
            if (cleanArxiv && base.includes(cleanArxiv)) return true;
            if (base.length >= 6 && (base.includes(cleanKey) || cleanKey.includes(base))) return true;
            if (titleNorm.length >= 10 && (base.includes(titleNorm) || titleNorm.includes(base))) return true;
            if (titleWords.length >= 2) {
              const fileWords = new Set(
                baseRaw
                  .toLowerCase()
                  .replace(/[^a-z0-9]+/g, ' ')
                  .trim()
                  .split(/\s+/)
                  .filter((w) => (w.length >= 3 || /^\d+$/.test(w)) && !titleStop.has(w))
              );
              if (fileWords.size >= 2) {
                let hits = 0;
                for (const w of titleWords) {
                  if (fileWords.has(w)) hits++;
                }
                const ratio = hits / Math.min(titleWords.length, fileWords.size);
                if (hits >= Math.min(3, titleWords.length) && ratio >= 0.72) return true;
              }
            }
            return false;
          });
        }

        citations.push({
          key,
          entryType,
          title,
          author,
          year,
          doi,
          arxivId,
          url,
          pdfUrl,
          bibFile: bib.path,
          pdfPath: matchedPdf ? matchedPdf.path : null,
          pdfName: matchedPdf ? matchedPdf.name : null,
          pdfSize: matchedPdf ? matchedPdf.size : 0,
        });
      }
    } catch {
      // ignore malformed bib
    }
  }

  // Also scan .tex files for \cite{...} keys that are not defined in any .bib file
  const bibKeySet = new Set(citations.map((c) => c.key.toLowerCase()));
  const missingBibKeysSet = new Set();
  const texFiles = flat.filter((f) => f.ext === '.tex');
  const citeRx = /\\cite[a-zA-Z]*(?:\[[^\]]*\])?\{([^}]+)\}/g;
  for (const tf of texFiles) {
    try {
      const tex = fs.readFileSync(path.join(projectDir, tf.path), 'utf8');
      let m;
      while ((m = citeRx.exec(tex)) !== null) {
        m[1]
          .split(',')
          .map((k) => k.trim())
          .filter(Boolean)
          .forEach((k) => {
            if (!bibKeySet.has(k.toLowerCase())) {
              missingBibKeysSet.add(k);
            }
          });
      }
    } catch {
      // ignore unreadable tex
    }
  }
  const missingBibKeys = Array.from(missingBibKeysSet).sort((a, b) => a.localeCompare(b));
  const missingCitationsCount = citations.filter((c) => !c.pdfPath).length;

  return {
    refDir: getRefLibraryDir(safeId),
    refDirRelative: `reference-pdfs/${safeId}`,
    citations,
    missingBibKeys,
    missingCount: missingCitationsCount + missingBibKeys.length,
    pdfs: pdfFiles.map((p) => ({
      name: p.name,
      path: p.path,
      size: p.size,
      mtime: p.mtime,
      linkedCitation: citations.find((c) => c.pdfPath === p.path)?.key || null,
    })),
  };
}

/**
 * Stream the entire TeX project as a ZIP archive to an Express response.
 * Reference PDFs live in a separate folder (reference-pdfs/<project>/) and are NEVER included.
 */
export function streamProjectZip(projectDir, projectName, res, options = {}) {
  const { includeHistory = false, includeCompiledPdf = true } = options;
  const archive = archiver('zip', { zlib: { level: 9 } });

  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${projectName}.zip"`);

  archive.on('error', (err) => {
    if (!res.headersSent) res.status(500).json({ error: err.message });
    else res.end();
  });

  archive.pipe(res);

  const addDir = (dirPath, zipPrefix = '') => {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === '.DS_Store') continue;
      if (entry.name === '.git' && !includeHistory) continue;
      if (entry.name === '.texflow' && !includeHistory) continue;
      // Never include reference PDFs in the exported TeX project ZIP
      if (entry.isDirectory() && entry.name.toLowerCase() === 'references' && zipPrefix === '') continue;

      const full = path.join(dirPath, entry.name);
      const rel = zipPrefix ? `${zipPrefix}/${entry.name}` : entry.name;

      if (entry.isDirectory()) {
        addDir(full, rel);
      } else {
        const ext = path.extname(entry.name).toLowerCase();
        if (AUX_EXTENSIONS.has(ext)) continue;
        if (!includeCompiledPdf && rel === 'main.pdf') continue;
        archive.file(full, { name: rel });
      }
    }
  };

  addDir(projectDir, '');
  archive.finalize();
}
