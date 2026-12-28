#!/usr/bin/env node
/**
 * TexFlow Studio automated end-to-end regression smoke-test suite.
 * Run with: npm run verify (or: node scripts/verify.js --with-ai)
 */

const BASE = process.env.TEXFLOW_URL || 'http://localhost:3456';
const WITH_AI = process.argv.includes('--with-ai');
const PROJECT = process.env.TEXFLOW_PROJECT || 'demo-paper';

let passed = 0;
let failed = 0;

async function check(name, fn) {
  const t0 = Date.now();
  try {
    const detail = await fn();
    passed++;
    console.log(`  [PASS] ${name} (${Date.now() - t0}ms)${detail ? ` — ${detail}` : ''}`);
  } catch (err) {
    failed++;
    console.error(`  [FAIL] ${name} (${Date.now() - t0}ms) — ${err.message}`);
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'Assertion failed');
}

async function fetchJson(pathname, options = {}) {
  const res = await fetch(`${BASE}${pathname}`, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`Non-JSON response (${res.status}): ${text.slice(0, 160)}`);
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${data?.error || text.slice(0, 160)}`);
  }
  return data;
}

async function main() {
  console.log(`\n=== TexFlow Studio Automated Verification (${BASE}, project=${PROJECT}) ===\n`);

  let healthData = null;
  await check('Health & toolchain detection', async () => {
    healthData = await fetchJson('/api/health');
    assert(healthData.ok === true, 'ok !== true');
    assert((healthData.toolchain?.availableEngines || []).length > 0, 'No LaTeX engine detected');
    return `engines=${healthData.toolchain.availableEngines.join(',')} provider=${healthData.aiSettings?.provider}`;
  });

  let filesData = null;
  await check('Project files & separate reference-pdfs/ library', async () => {
    filesData = await fetchJson(`/api/files?project=${encodeURIComponent(PROJECT)}`);
    assert(Array.isArray(filesData.tree) && filesData.tree.length > 0, 'Empty file tree');
    assert(
      String(filesData.references?.refDirRelative || '').startsWith('reference-pdfs/'),
      'Reference PDFs not in separate reference-pdfs/ folder'
    );
    return `refDir=${filesData.references.refDirRelative}, refPdfs=${filesData.references.pdfs?.length || 0}`;
  });

  await check('One-click LaTeX compilation & live page-budget metrics', async () => {
    const res = await fetchJson('/api/compile', {
      method: 'POST',
      body: JSON.stringify({ project: PROJECT, mainFile: 'main.tex' }),
    });
    assert(res.success === true, `Compile failed: ${res.errors?.[0]?.message || 'unknown'}`);
    assert(res.pageMetrics && res.pageMetrics.totalPages >= 1, 'Missing pageMetrics');
    return `${res.engine} in ${(res.durationMs / 1000).toFixed(2)}s, body=${res.pageMetrics.bodyPages}p, total=${res.pageMetrics.totalPages}p`;
  });

  await check('SyncTeX forward (.tex -> PDF) & inverse (PDF -> .tex) round-trip', async () => {
    const fwd = await fetchJson('/api/synctex/view', {
      method: 'POST',
      body: JSON.stringify({ project: PROJECT, texFile: 'main.tex', line: 28, pdfFile: 'main.pdf' }),
    });
    assert(fwd.ok && fwd.page >= 1, 'Forward SyncTeX failed');
    const inv = await fetchJson('/api/synctex/edit', {
      method: 'POST',
      body: JSON.stringify({
        project: PROJECT,
        pdfFile: 'main.pdf',
        page: fwd.page,
        x: fwd.box.x + 20,
        y: fwd.box.y - 4,
      }),
    });
    assert(inv.ok && inv.file === 'main.tex' && Math.abs(inv.line - 28) <= 2, `Inverse mismatch: ${inv.file}:${inv.line}`);
    return `main.tex:28 -> p.${fwd.page} -> ${inv.file}:${inv.line}`;
  });

  await check('Export ZIP valid & strictly excludes reference PDFs', async () => {
    const res = await fetch(`${BASE}/api/export/zip?project=${encodeURIComponent(PROJECT)}`);
    assert(res.ok, `HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    assert(buf.length > 500 && buf[0] === 0x50 && buf[1] === 0x4b, 'Not a valid PK ZIP archive');
    const ascii = buf.toString('latin1');
    assert(!ascii.includes('references/'), 'ZIP leaked legacy references/ folder!');
    assert(!ascii.includes('reference-pdfs/'), 'ZIP leaked reference-pdfs/ folder!');
    return `${Math.round(buf.length / 1024)} KB, clean TeX-only archive`;
  });

  await check('Overleaf-style history export (JSON)', async () => {
    const res = await fetch(`${BASE}/api/history/export?project=${encodeURIComponent(PROJECT)}&format=json`);
    assert(res.ok, `HTTP ${res.status}`);
    const json = await res.json();
    const list = json.revisions || json.commits || [];
    assert(Array.isArray(list) && list.length >= 1, 'No revisions in history export');
    return `${list.length} revision(s)`;
  });

  await check('Local Reference PDF per-page indexer & Level-A instant paragraph match', async () => {
    const res = await fetchJson('/api/refs/match-paragraph', {
      method: 'POST',
      body: JSON.stringify({
        project: PROJECT,
        sectionTitle: 'Introduction',
        paragraphText:
          'Standard dense self-attention scales quadratically with sequence length, motivating sparse routing \\cite{vaswani2017attention}.',
        limit: 4,
        useAi: false,
      }),
    });
    assert(res.ok === true, 'match-paragraph failed');
    assert(res.chunkCount > 0 && res.matches.length > 0, 'No indexed chunks or matches returned');
    const top = res.matches[0];
    return `${res.pdfCount} PDFs / ${res.chunkCount} chunks -> top: ${top.citationKey} p.${top.pageNumber}`;
  });

  if (filesData?.references?.pdfs?.[0]) {
    const firstRef = filesData.references.pdfs[0];
    await check('Separate Reference PDF serving & text extraction', async () => {
      const pdfRes = await fetch(
        `${BASE}/api/pdf?project=${encodeURIComponent(PROJECT)}&path=${encodeURIComponent(firstRef.path)}`
      );
      assert(pdfRes.ok, `PDF HTTP ${pdfRes.status}`);
      const pdfBuf = Buffer.from(await pdfRes.arrayBuffer());
      assert(pdfBuf.subarray(0, 5).toString('latin1') === '%PDF-', 'Invalid PDF magic header');

      const txt = await fetchJson(
        `/api/pdf/text?project=${encodeURIComponent(PROJECT)}&path=${encodeURIComponent(firstRef.path)}`
      );
      assert(txt.charCount > 100, 'Text extraction returned too little text');
      return `${firstRef.name}: ${txt.pageCount}p, ${txt.charCount} chars`;
    });
  }

  if (WITH_AI) {
    await check('Gemini Direct chat (gemini-helium / low)', async () => {
      const res = await fetchJson('/api/ai/chat', {
        method: 'POST',
        body: JSON.stringify({
          project: PROJECT,
          openTabs: [],
          message: 'Reply with OK only.',
          model: 'gemini-helium',
          effort: 'low',
        }),
      });
      assert(!res.handoff && res.reply && res.reply.length > 0, 'No direct Gemini reply');
      return `${res.model} (${res.effort}): "${res.reply.slice(0, 32)}"`;
    });

    await check('Gemini Direct highlight-region raw LaTeX edit', async () => {
      const res = await fetchJson('/api/ai/edit-region', {
        method: 'POST',
        body: JSON.stringify({
          project: PROJECT,
          targetFile: 'main.tex',
          selectedText: 'Our method reduces memory by $64\\%$ using \\textbf{sparse routing}~\\cite{vaswani2017attention}.',
          startLine: 24,
          endLine: 24,
          instruction: 'Make it slightly more formal while keeping \\textbf, $64\\%$, and \\cite{vaswani2017attention}.',
          openTabs: [],
          model: 'gemini-helium',
          effort: 'low',
        }),
      });
      assert(res.parsed?.replacement?.includes('\\cite{vaswani2017attention}'), 'Citation lost in replacement');
      assert(!/[\b\f\r]/.test(res.parsed.replacement), 'Control-character backslash corruption detected');
      return `clean LaTeX replacement (${res.parsed.replacement.length} chars)`;
    });
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed.\n`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
