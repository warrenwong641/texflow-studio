import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { resolveSafePath, resolveSafeRefPath } from './projectService.js';

const execFileAsync = promisify(execFile);
const textCache = new Map();

/**
 * Extract plain text from a local PDF file (for multi-tab Gemini AI context).
 * Supports both TeX project PDFs and separate reference library PDFs ("ref:<filename>").
 */
export async function extractPdfText(projectDir, relPath, maxChars = 24000, projectId = null) {
  const isRef = String(relPath || '').startsWith('ref:');
  const resolvedProjectId = projectId || path.basename(projectDir);
  const fullPath = isRef
    ? resolveSafeRefPath(resolvedProjectId, relPath)
    : resolveSafePath(projectDir, relPath);

  if (!fs.existsSync(fullPath)) {
    return { path: relPath, text: '', charCount: 0, pageCount: 0, error: 'PDF file not found' };
  }

  const stat = fs.statSync(fullPath);
  const cacheKey = `${fullPath}:${stat.mtimeMs}:${stat.size}`;
  if (textCache.has(cacheKey)) {
    const cached = textCache.get(cacheKey);
    return {
      ...cached,
      text: cached.text.slice(0, maxChars),
      truncated: cached.text.length > maxChars,
    };
  }

  let extracted = '';
  let pageCount = 0;

  try {
    const { stdout } = await execFileAsync('pdftotext', ['-layout', fullPath, '-'], {
      maxBuffer: 20 * 1024 * 1024,
      timeout: 15000,
    });
    extracted = (stdout || '').replace(/\r\n/g, '\n').trim();
    pageCount = (stdout.match(/\f/g) || []).length + (extracted ? 1 : 0);
  } catch {
    // Fallback basic printable ASCII/UTF-8 extraction if pdftotext isn't installed on host
    try {
      const raw = fs.readFileSync(fullPath, 'latin1');
      const chunks = [];
      const rx = /\(([^()\\]{4,200})\)/g;
      let m;
      while ((m = rx.exec(raw)) !== null && chunks.length < 1000) {
        if (/[a-zA-Z]{3,}/.test(m[1])) chunks.push(m[1]);
      }
      extracted = chunks.join(' ').trim();
    } catch {
      extracted = '';
    }
  }

  const record = {
    path: relPath,
    text: extracted,
    charCount: extracted.length,
    pageCount: pageCount || 1,
  };
  textCache.set(cacheKey, record);

  return {
    ...record,
    text: extracted.slice(0, maxChars),
    truncated: extracted.length > maxChars,
  };
}
