import express from 'express';
import cors from 'cors';
import http from 'http';
import path from 'path';
import fs from 'fs';
import multer from 'multer';
import { WebSocketServer } from 'ws';

import {
  DEFAULT_PROJECT,
  getProjectDir,
  getRefLibraryDir,
  resolveSafePath,
  resolveSafeRefPath,
  listProjects,
  createProject,
  buildFileTree,
  readTextFile,
  writeTextFile,
  deleteFileOrDir,
  deleteRefPdf,
  renameFileOrDir,
  getReferencePapers,
  streamProjectZip,
} from './services/projectService.js';
import { extractPdfText } from './services/pdfService.js';
import { downloadAllReferencePdfs, getRefDownloadStatus, addPaperToBibAndPdf } from './services/refDownloaderService.js';
import {
  ensureProjectRefIndex,
  matchParagraphToRefs,
  labelProjectRefChunks,
  getRefLabelStatus,
} from './services/refIndexService.js';
import {
  recordPassiveSignals,
  getAdaptationSummary,
  resetAdaptationState,
} from './services/refAdaptationService.js';
import {
  POPULAR_CONFERENCES,
  ensureConferenceCorpus,
  getConferenceCorpusStatus,
} from './services/conferenceCorpusService.js';
import {
  readProjectMeta,
  saveProjectMeta,
  loadOrParseProjectOutline,
  saveProjectOutline,
  generateOutlineBlockWithGemini,
  applyOutlineToProject,
  restoreOutlineForHistoryCommit,
  discardOutlineDraft,
} from './services/outlineService.js';
import { inspectCompiledPdfBudget, synctexInverseJump, synctexForwardJump } from './services/synctexService.js';
import { detectTexToolchain, compileProject, autoInstallPackage } from './services/compilerService.js';
import {
  ensureHistoryInitialized,
  recordSnapshot,
  listHistory,
  setVersionLabel,
  getCommitDiff,
  restoreVersion,
  exportHistory,
} from './services/historyService.js';
import {
  getGitSyncStatus,
  configureGitSyncRemote,
  switchOrCreateCollaboratorBranch,
  syncProjectGit,
  getPullRequestDiff,
  createPullRequest,
  mergePullRequest,
  closePullRequest,
} from './services/gitSyncService.js';
import {
  getPublicAiSettings,
  saveAiSettings,
  getPiBridgeStatus,
  configurePiBridge,
  startGeminiWebLogin,
  getGeminiWebLoginState,
  submitGeminiWebLoginCallback,
  cancelGeminiWebLogin,
  getGeminiWebQuota,
  buildMultiTabContext,
  editHighlightRegion,
  fixCompileError,
  scanGrammar,
  checkParagraphIntegrity,
  parsePastedGeminiResponse,
  chatWithContext,
  verifyUploadedRefPdfWithGemini,
  getProjectChatSessionStatus,
  resetProjectChatSession,
} from './services/aiService.js';
import { CollabManager } from './services/collabService.js';

const PORT = parseInt(process.env.PORT || '3456', 10);
const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });
const collab = new CollabManager();

app.use(cors());
app.use(express.json({ limit: '25mb' }));

// File upload storage (PDFs go into separate reference-pdfs/<project>/ folder; other files go into workspace/<project>/)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 },
});

// Store latest compile state per project in memory
const compileStates = new Map();
const activeOutlineJobs = new Map(); // projectId -> { running, mode, stage, startedAt, conference }

function getProjectFromReq(req) {
  const projectId = req.query.project || req.body?.project || DEFAULT_PROJECT;
  const projectDir = getProjectDir(projectId);
  return { projectId, projectDir };
}

function triggerAutoRefDownload(projectId, projectDir, options = {}) {
  return downloadAllReferencePdfs(projectId, projectDir, options, (evt) => {
    collab.broadcast(evt);
    if (evt.type === 'ref-download-done' && evt.summary?.downloaded > 0) {
      collab.broadcast({ type: 'tree-changed', projectId });
    }
  });
}

// ---------- Health & Toolchain ----------
app.get('/api/health', async (_req, res) => {
  const toolchain = await detectTexToolchain();
  const piStatus = await getPiBridgeStatus();
  res.json({
    ok: true,
    port: PORT,
    toolchain,
    piStatus,
    aiSettings: getPublicAiSettings(),
    lanAddresses: collab.getLanAddresses(),
  });
});

// ---------- Projects & Files ----------
app.get('/api/projects', (_req, res) => {
  res.json({ projects: listProjects(), defaultProject: DEFAULT_PROJECT });
});

app.post('/api/projects', async (req, res) => {
  try {
    const { name, conference = '', texContent = '', bibContent = '', bibFilename = 'references.bib' } = req.body || {};
    if (!String(name || '').trim()) {
      return res.status(400).json({ error: 'Project name is required.' });
    }
    if (!String(conference || '').trim()) {
      return res.status(400).json({ error: 'Please select or enter a target conference.' });
    }
    if (!String(texContent || '').trim()) {
      return res.status(400).json({ error: 'Please provide your initial .tex file content.' });
    }
    if (!String(bibContent || '').trim()) {
      return res.status(400).json({ error: 'Please provide your initial .bib file content.' });
    }

    const project = createProject(name, { conference, texContent, bibContent, bibFilename });
    await ensureHistoryInitialized(project.path);

    // Kick off background Neon High outline concept parsing so Outline Mode opens ready
    loadOrParseProjectOutline(project.path, 'main.tex', true).catch(() => {});

    // Start background download & text conversion of the conference's top 10 cited papers (past 3 years)
    ensureConferenceCorpus(conference, {}, (evt) => collab.broadcast(evt)).catch(() => {});

    // Also start auto-fetching the project's cited reference PDFs into separate reference-pdfs/
    triggerAutoRefDownload(project.id, project.path).catch(() => {});

    // Auto-compile initial .tex + .bib in background so Outline Mode's Compiled PDF tab is ready
    compileProject(project.path, {
      mainFile: 'main.tex',
      engine: 'pdflatex',
      autoInstallPackages: true,
      runBibtex: true,
    })
      .then((compileResult) => {
        compileStates.set(project.id, compileResult);
        collab.broadcast({ type: 'compile-done', projectId: project.id, result: compileResult });
      })
      .catch(() => {});

    res.json({
      project,
      conferenceCorpus: getConferenceCorpusStatus(conference),
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/files', async (req, res) => {
  try {
    const { projectId, projectDir } = getProjectFromReq(req);
    await ensureHistoryInitialized(projectDir);
    const references = getReferencePapers(projectId, projectDir);
    const tree = buildFileTree(projectDir);
    const mainPdfExists = fs.existsSync(path.join(projectDir, 'main.pdf'));
    const pageMetrics = mainPdfExists ? await inspectCompiledPdfBudget(projectDir, 'main.pdf').catch(() => null) : null;
    const projectMeta = readProjectMeta(projectDir);
    const conferenceCorpus = projectMeta.conference
      ? getConferenceCorpusStatus(projectMeta.conference)
      : null;
    res.json({
      projectId,
      tree,
      references,
      mainPdfExists,
      pageMetrics,
      projectMeta,
      conferenceCorpus,
      compileState: compileStates.get(projectId) || null,
      refDownloadStatus: getRefDownloadStatus(projectId),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------- Target Conference & Top-10 Conference Reference Corpus (Organize Mode ONLY) ----------
app.get('/api/conferences', (_req, res) => {
  res.json({ conferences: POPULAR_CONFERENCES });
});

app.put('/api/project/conference', async (req, res) => {
  try {
    const { projectId, projectDir } = getProjectFromReq(req);
    const conference = String(req.body?.conference || '').trim();
    if (!conference) return res.status(400).json({ error: 'Conference name is required.' });
    const projectMeta = saveProjectMeta(projectDir, { conference });
    // Fetch top 10 most cited papers of that conference in background (converted to text for Organize Mode)
    ensureConferenceCorpus(conference, { force: Boolean(req.body?.force) }, (evt) => collab.broadcast(evt)).catch(
      () => {}
    );
    const conferenceCorpus = getConferenceCorpusStatus(conference);
    collab.broadcast({ type: 'project-meta-updated', projectId, projectMeta, conferenceCorpus });
    res.json({ ok: true, projectMeta, conferenceCorpus });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/conference/corpus', (req, res) => {
  const conference = String(req.query.conference || '').trim();
  res.json({ ok: true, status: getConferenceCorpusStatus(conference) });
});

app.post('/api/conference/corpus/fetch', async (req, res) => {
  try {
    const conference = String(req.body?.conference || '').trim();
    if (!conference) return res.status(400).json({ error: 'Conference name is required.' });
    const force = Boolean(req.body?.force);
    const wait = Boolean(req.body?.wait);
    const promise = ensureConferenceCorpus(conference, { force }, (evt) => collab.broadcast(evt));
    if (wait) {
      const status = await promise;
      return res.json({ ok: true, status });
    }
    promise.catch(() => {});
    res.json({ ok: true, status: getConferenceCorpusStatus(conference) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------- Outline / Organize Mode (Blocks, Put Aside, One-Way Skip Connections, Conference-Styled AI) ----------
app.get('/api/outline', async (req, res) => {
  try {
    const { projectId, projectDir } = getProjectFromReq(req);
    const mainFile = String(req.query.mainFile || 'main.tex');
    const forceReparse = req.query.reparse === 'true';
    const outline = await loadOrParseProjectOutline(projectDir, mainFile, forceReparse, projectId);
    const projectMeta = readProjectMeta(projectDir);
    const conferenceCorpus = projectMeta.conference
      ? getConferenceCorpusStatus(projectMeta.conference)
      : null;
    if (projectMeta.conference && !conferenceCorpus?.ready && !conferenceCorpus?.running) {
      ensureConferenceCorpus(projectMeta.conference, {}, (evt) => collab.broadcast(evt)).catch(() => {});
    }
    res.json({
      ok: true,
      outline,
      projectMeta,
      conferenceCorpus,
      rewriteJob: activeOutlineJobs.get(projectId) || null,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/outline', (req, res) => {
  try {
    const { projectDir } = getProjectFromReq(req);
    const { outline } = req.body || {};
    if (!outline || !Array.isArray(outline.blocks)) {
      return res.status(400).json({ error: 'Invalid outline payload.' });
    }
    const saved = saveProjectOutline(projectDir, outline);
    res.json({ ok: true, outline: saved });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/outline/generate-block', async (req, res) => {
  try {
    const { projectId, projectDir } = getProjectFromReq(req);
    const { description, kind = 'section', mainFile = 'main.tex', existingBlocks = [], edges = [], model, effort } =
      req.body || {};
    const projectMeta = readProjectMeta(projectDir);
    const conference = String(req.body?.conference || projectMeta.conference || '').trim();
    const result = await generateOutlineBlockWithGemini({
      projectId,
      projectDir,
      conference,
      mainFile,
      description,
      kind,
      existingBlocks,
      edges,
      model,
      effort,
    });
    res.json({ ok: true, ...result });
  } catch (err) {
    console.error('[Outline generate-block error]', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/outline/apply', async (req, res) => {
  const { projectId, projectDir } = getProjectFromReq(req);
  if (activeOutlineJobs.get(projectId)?.running) {
    return res.status(409).json({
      error: `An outline rewrite is already running for "${projectId}". Wait for it to finish.`,
    });
  }

  const {
    outline,
    rewriteWholePaper = true,
    reparseWithAi = false,
    weaveSkipConnections,
    engine = 'pdflatex',
    author = 'Local Author',
  } = req.body || {};
  const projectMeta = readProjectMeta(projectDir);
  const conference = String(req.body?.conference || projectMeta.conference || '').trim();
  const shouldRewrite =
    rewriteWholePaper !== undefined ? Boolean(rewriteWholePaper) : Boolean(weaveSkipConnections ?? true);

  const job = {
    running: true,
    projectId,
    mode: shouldRewrite ? (reparseWithAi ? 'rewrite-stay' : 'rewrite-exit') : 'order-only',
    stage: shouldRewrite ? 'rewriting' : 'applying',
    conference,
    startedAt: Date.now(),
  };
  activeOutlineJobs.set(projectId, job);
  collab.broadcast({ type: 'outline-job-status', projectId, job });

  try {
    const result = await applyOutlineToProject({
      projectId,
      projectDir,
      conference,
      outline,
      rewriteWholePaper: shouldRewrite,
      reparseWithAi: Boolean(reparseWithAi),
      author,
      onStage: (stage) => {
        job.stage = stage;
        collab.broadcast({ type: 'outline-job-status', projectId, job: { ...job } });
      },
    });

    // Always recompile THIS exact project's .tex + .bib right on the server so Compiled PDF
    // refreshes reliably even if the user switched to another project mid-rewrite!
    job.stage = 'compiling';
    collab.broadcast({ type: 'outline-job-status', projectId, job: { ...job } });

    let compileResult = null;
    try {
      compileResult = await compileProject(projectDir, {
        mainFile: result.mainFile,
        engine,
        autoInstallPackages: true,
        runBibtex: true,
      });
      compileStates.set(projectId, compileResult);
      collab.broadcast({ type: 'compile-done', projectId, result: compileResult });
    } catch {
      // non-fatal compile failure; still return rewritten tex & outline
    }

    const updatedMeta = readProjectMeta(projectDir);
    activeOutlineJobs.delete(projectId);

    collab.broadcast({
      type: 'file-updated',
      projectId,
      path: result.mainFile,
      content: result.texContent,
      author,
      mtime: Date.now(),
    });
    collab.broadcast({
      type: 'outline-rewrite-done',
      projectId,
      mainFile: result.mainFile,
      texContent: result.texContent,
      outline: result.outline,
      projectMeta: updatedMeta,
      compileResult,
      aiRewritten: result.aiRewritten,
      activeCount: result.activeCount,
      asideCount: result.asideCount,
      corpusPaperCount: result.corpusPaperCount,
    });

    res.json({ ok: true, ...result, compileResult, projectMeta: updatedMeta });
  } catch (err) {
    activeOutlineJobs.delete(projectId);
    collab.broadcast({
      type: 'outline-job-status',
      projectId,
      job: { running: false, projectId, stage: 'error', error: err.message },
    });
    console.error('[Outline apply error]', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/outline/discard', (req, res) => {
  try {
    const { projectDir } = getProjectFromReq(req);
    const result = discardOutlineDraft(projectDir);
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/outline/restore-history', async (req, res) => {
  try {
    const { projectId, projectDir } = getProjectFromReq(req);
    const { targetHash, filePath = null, currentOutline = null, author = 'Local Author' } = req.body || {};
    if (!targetHash) return res.status(400).json({ error: 'Missing targetHash' });
    const result = await restoreOutlineForHistoryCommit({
      projectId,
      projectDir,
      targetHash,
      currentOutline,
      filePath,
      author,
    });
    collab.broadcast({
      type: 'file-updated',
      projectId,
      path: result.mainFile,
      content: result.texContent,
      author,
      mtime: Date.now(),
    });
    res.json({ ok: true, ...result });
  } catch (err) {
    console.error('[Outline restore-history error]', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/file', (req, res) => {
  try {
    const { projectDir } = getProjectFromReq(req);
    const relPath = String(req.query.path || '');
    const data = readTextFile(projectDir, relPath);
    res.json(data);
  } catch (err) {
    res.status(404).json({ error: err.message });
  }
});

app.put('/api/file', async (req, res) => {
  try {
    const { projectId, projectDir } = getProjectFromReq(req);
    const { path: relPath, content, author = 'Local Author', snapshot = true, snapshotMessage, source = 'edit' } =
      req.body || {};
    if (!relPath) return res.status(400).json({ error: 'Missing file path' });

    const saved = writeTextFile(projectDir, relPath, content ?? '');
    let commit = null;
    if (snapshot) {
      commit = await recordSnapshot(projectDir, {
        message: snapshotMessage || `Updated ${relPath}`,
        author,
        source,
      });
    }

    collab.broadcast({
      type: 'file-updated',
      projectId,
      path: relPath,
      content,
      author,
      mtime: saved.mtime,
    });

    // Automatically download missing reference PDFs into separate folder whenever a .bib file is saved
    if (relPath.toLowerCase().endsWith('.bib')) {
      triggerAutoRefDownload(projectId, projectDir).catch(() => {});
    }

    res.json({ saved, commit });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/file/create', async (req, res) => {
  try {
    const { projectId, projectDir } = getProjectFromReq(req);
    const { path: relPath, type = 'file', content = '', author = 'Local Author' } = req.body || {};
    if (!relPath) return res.status(400).json({ error: 'Missing path' });
    const full = resolveSafePath(projectDir, relPath);
    if (type === 'directory') {
      fs.mkdirSync(full, { recursive: true });
    } else {
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    }
    await recordSnapshot(projectDir, { message: `Created ${relPath}`, author, source: 'edit' });
    collab.broadcast({ type: 'tree-changed', projectId });
    res.json({ ok: true, path: relPath });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/file/rename', async (req, res) => {
  try {
    const { projectId, projectDir } = getProjectFromReq(req);
    const { oldPath, newPath, author = 'Local Author' } = req.body || {};
    const result = renameFileOrDir(projectDir, oldPath, newPath);
    await recordSnapshot(projectDir, { message: `Renamed ${oldPath} -> ${newPath}`, author, source: 'edit' });
    collab.broadcast({ type: 'tree-changed', projectId });
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/file', async (req, res) => {
  try {
    const { projectId, projectDir } = getProjectFromReq(req);
    const relPath = String(req.query.path || '');
    const ok = relPath.startsWith('ref:')
      ? deleteRefPdf(projectId, relPath)
      : deleteFileOrDir(projectDir, relPath);
    if (ok) {
      if (!relPath.startsWith('ref:')) {
        await recordSnapshot(projectDir, { message: `Deleted ${relPath}`, author: 'Local Author', source: 'edit' });
      }
      collab.broadcast({ type: 'tree-changed', projectId });
    }
    res.json({ ok });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/upload', upload.single('file'), async (req, res) => {
  try {
    const { projectId, projectDir } = getProjectFromReq(req);
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    const safeName = req.file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
    const isPdf = safeName.toLowerCase().endsWith('.pdf');
    const targetFolder = req.body?.folder || '';

    // Reference PDFs ALWAYS go into the separate reference-pdfs/<project>/ folder (never inside the TeX project!)
    if (isPdf && (!targetFolder || targetFolder === 'references' || targetFolder === 'ref-library')) {
      const targetKey = String(req.body?.targetKey || '').trim();
      const targetTitle = String(req.body?.targetTitle || '').trim();
      const targetAuthor = String(req.body?.targetAuthor || '').trim();
      const targetYear = String(req.body?.targetYear || '').trim();
      const forceLink = String(req.body?.forceLink || '') === 'true';

      let verification = null;
      if (targetKey && !forceLink) {
        verification = await verifyUploadedRefPdfWithGemini({
          projectId,
          pdfBuffer: req.file.buffer,
          originalFilename: req.file.originalname,
          expectedKey: targetKey,
          expectedTitle: targetTitle,
          expectedAuthor: targetAuthor,
          expectedYear: targetYear,
        });

        if (verification && verification.skipped === false && verification.matches === false) {
          return res.json({
            ok: false,
            mismatch: true,
            targetKey,
            targetTitle,
            verification,
          });
        }
      }

      const refDir = getRefLibraryDir(projectId);
      // When uploading for a specific missing citation, save using the citation key so it ALWAYS links cleanly!
      const finalName = targetKey
        ? `${targetKey.replace(/[^a-zA-Z0-9._-]/g, '_')}.pdf`
        : safeName;
      const full = resolveSafePath(refDir, finalName);
      fs.writeFileSync(full, req.file.buffer);

      // Refresh local per-page Ref PDF index in background so Ref Snippets & AI Match pick it up immediately
      ensureProjectRefIndex(projectId, projectDir, { force: true }).catch(() => {});

      collab.broadcast({ type: 'tree-changed', projectId });
      const references = getReferencePapers(projectId, projectDir);
      return res.json({
        ok: true,
        path: `ref:${finalName}`,
        filename: finalName,
        linkedKey: targetKey || null,
        verification,
        references,
        refLibrary: true,
        size: req.file.size,
      });
    }

    const relPath = targetFolder ? `${targetFolder}/${safeName}` : safeName;
    const full = resolveSafePath(projectDir, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, req.file.buffer);
    await recordSnapshot(projectDir, { message: `Uploaded ${relPath}`, author: 'Local Author', source: 'upload' });
    collab.broadcast({ type: 'tree-changed', projectId });
    res.json({ ok: true, path: relPath, size: req.file.size });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------- Automatic Reference PDF Downloader (Separate Library Folder) ----------
app.post('/api/refs/add-paper', async (req, res) => {
  try {
    const { projectId, projectDir } = getProjectFromReq(req);
    const { query, author = 'Local Author' } = req.body || {};
    const result = await addPaperToBibAndPdf(projectId, projectDir, query);

    if (result.addedToBib) {
      await recordSnapshot(projectDir, {
        message: `Added citation ${result.key} to ${result.bibFile}`,
        author,
        source: 'edit',
      });
      collab.broadcast({
        type: 'file-updated',
        projectId,
        path: result.bibFile,
        content: result.bibContent,
        author,
        mtime: Date.now(),
      });
    }
    collab.broadcast({ type: 'tree-changed', projectId });
    res.json({ ok: true, ...result });
  } catch (err) {
    console.error('[Add paper error]', err);
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/refs/download', async (req, res) => {
  try {
    const { projectId, projectDir } = getProjectFromReq(req);
    const { force = false, keys = null } = req.body || {};
    const summary = await triggerAutoRefDownload(projectId, projectDir, {
      force: Boolean(force),
      onlyKeys: Array.isArray(keys) ? keys : null,
    });
    const references = getReferencePapers(projectId, projectDir);
    res.json({ ok: true, summary, references });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/refs/download-status', (req, res) => {
  const { projectId } = getProjectFromReq(req);
  res.json(getRefDownloadStatus(projectId));
});

app.post('/api/refs/reindex', async (req, res) => {
  try {
    const { projectId, projectDir } = getProjectFromReq(req);
    const idx = await ensureProjectRefIndex(projectId, projectDir, { force: Boolean(req.body?.force) });
    res.json({ ok: true, pdfCount: idx.pdfCount, chunkCount: idx.chunkCount });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/refs/match-paragraph', async (req, res) => {
  try {
    const { projectId, projectDir } = getProjectFromReq(req);
    const { paragraphText = '', sectionTitle = '', citedKeys = [], limit = 6, useAi = false, citedOnly = false } =
      req.body || {};
    const result = await matchParagraphToRefs(projectId, projectDir, {
      paragraphText,
      sectionTitle,
      citedKeys,
      limit,
      useAi: Boolean(useAi),
      citedOnly: Boolean(citedOnly),
    });
    res.json({ ok: true, ...result });
  } catch (err) {
    console.error('[Ref match error]', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/refs/label-chunks', async (req, res) => {
  try {
    const { projectId, projectDir } = getProjectFromReq(req);
    const { priorityKeys = [], maxChunks = 300 } = req.body || {};
    const summary = await labelProjectRefChunks(
      projectId,
      projectDir,
      { priorityKeys, maxChunks },
      (evt) => collab.broadcast(evt)
    );
    res.json({ ok: true, summary });
  } catch (err) {
    console.error('[Ref label error]', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/refs/label-status', (req, res) => {
  const { projectId } = getProjectFromReq(req);
  res.json(getRefLabelStatus(projectId));
});

// ---------- Passive Reference Adaptation Tracker (Batch-updates weights every 15 passive signals) ----------
app.get('/api/refs/adaptation', (req, res) => {
  try {
    const { projectId } = getProjectFromReq(req);
    res.json({ ok: true, summary: getAdaptationSummary(projectId) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/refs/adaptation/signal', (req, res) => {
  try {
    const { projectId } = getProjectFromReq(req);
    const { events, event } = req.body || {};
    const payload = Array.isArray(events) ? events : event ? [event] : [];
    const result = recordPassiveSignals(projectId, payload);
    if (result.updated) {
      collab.broadcast({
        type: 'ref-adaptation-updated',
        projectId,
        summary: result.summary,
        batchUpdate: result.batchUpdate,
      });
    }
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/refs/adaptation/reset', (req, res) => {
  try {
    const { projectId } = getProjectFromReq(req);
    const summary = resetAdaptationState(projectId);
    collab.broadcast({ type: 'ref-adaptation-updated', projectId, summary });
    res.json({ ok: true, summary });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/ref-pdf', (req, res) => {
  try {
    const { projectId } = getProjectFromReq(req);
    const refPath = String(req.query.path || '');
    const ok = deleteRefPdf(projectId, refPath);
    if (ok) collab.broadcast({ type: 'tree-changed', projectId });
    res.json({ ok });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ---------- PDF Serving & Text Extraction ----------
app.get('/api/pdf', (req, res) => {
  try {
    const { projectId, projectDir } = getProjectFromReq(req);
    const relPath = String(req.query.path || 'main.pdf');
    const full = relPath.startsWith('ref:')
      ? resolveSafeRefPath(projectId, relPath)
      : resolveSafePath(projectDir, relPath);
    if (!fs.existsSync(full)) return res.status(404).json({ error: `PDF not found: ${relPath}` });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Cache-Control', 'no-store');
    fs.createReadStream(full).pipe(res);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/pdf/text', async (req, res) => {
  try {
    const { projectId, projectDir } = getProjectFromReq(req);
    const relPath = String(req.query.path || '');
    const extracted = await extractPdfText(projectDir, relPath, 24000, projectId);
    res.json(extracted);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ---------- Whole Project Export as ZIP (Excludes Reference PDFs) ----------
app.get('/api/export/zip', (req, res) => {
  try {
    const { projectId, projectDir } = getProjectFromReq(req);
    const includeHistory = req.query.includeHistory === 'true';
    const includeCompiledPdf = req.query.includeCompiledPdf !== 'false';
    streamProjectZip(projectDir, projectId, res, { includeHistory, includeCompiledPdf });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------- One-Click LaTeX Compiler & Auto-Package Installer ----------
app.post('/api/compile', async (req, res) => {
  try {
    const { projectId, projectDir } = getProjectFromReq(req);
    const {
      mainFile = 'main.tex',
      engine = 'pdflatex',
      autoInstallPackages = true,
      runBibtex = true,
      author = 'Local Author',
    } = req.body || {};

    collab.broadcast({ type: 'compile-start', projectId, mainFile, engine });

    const result = await compileProject(
      projectDir,
      { mainFile, engine, autoInstallPackages, runBibtex },
      (chunk) => {
        collab.broadcast({ type: 'compile-log', projectId, chunk });
      }
    );

    if (result.success && result.pdfPath) {
      result.pageMetrics = await inspectCompiledPdfBudget(projectDir, result.pdfPath).catch(() => null);
    }

    compileStates.set(projectId, result);

    if (result.success) {
      await recordSnapshot(projectDir, {
        message: `Compiled ${mainFile} (${result.engine})`,
        author,
        source: 'compile',
      });
    }

    collab.broadcast({ type: 'compile-done', projectId, result });
    res.json(result);
  } catch (err) {
    console.error('[API error]', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/compiler/install-package', async (req, res) => {
  try {
    const { packageFile } = req.body || {};
    if (!packageFile) return res.status(400).json({ error: 'Missing packageFile' });
    let log = '';
    const result = await autoInstallPackage(packageFile, (chunk) => {
      log += chunk;
      collab.broadcast({ type: 'compile-log', chunk });
    });
    res.json({ ...result, log });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------- SyncTeX Bidirectional Jump (Compiled PDF <-> .tex) ----------
app.post('/api/synctex/edit', async (req, res) => {
  try {
    const { projectDir } = getProjectFromReq(req);
    const { pdfFile = 'main.pdf', page = 1, x = 72, y = 72, clickedText = '' } = req.body || {};
    const loc = await synctexInverseJump(projectDir, { pdfFile, page, x, y, clickedText });
    res.json(loc);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/synctex/view', async (req, res) => {
  try {
    const { projectDir } = getProjectFromReq(req);
    const {
      texFile = 'main.tex',
      line = 1,
      column = 1,
      pdfFile = 'main.pdf',
      texText = '',
      paragraphText = '',
    } = req.body || {};
    const loc = await synctexForwardJump(projectDir, {
      texFile,
      line,
      column,
      pdfFile,
      texText,
      paragraphText,
    });
    res.json(loc);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ---------- Overleaf-Style Edit History & History Export ----------
app.get('/api/history', async (req, res) => {
  try {
    const { projectDir } = getProjectFromReq(req);
    const commits = await listHistory(projectDir, parseInt(req.query.limit || '100', 10));
    res.json({ commits });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/history/:hash/diff', async (req, res) => {
  try {
    const { projectDir } = getProjectFromReq(req);
    const compareTo = req.query.compareTo ? String(req.query.compareTo) : null;
    const diff = await getCommitDiff(projectDir, req.params.hash, compareTo);
    res.json(diff);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/history/checkpoint', async (req, res) => {
  try {
    const { projectDir } = getProjectFromReq(req);
    const { label, message, author = 'Local Author' } = req.body || {};
    const snap = await recordSnapshot(projectDir, {
      message: message || label || 'Manual checkpoint',
      author,
      source: 'checkpoint',
      label: label || null,
    });
    res.json(snap);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/history/:hash/label', async (req, res) => {
  try {
    const { projectDir } = getProjectFromReq(req);
    const updated = await setVersionLabel(projectDir, req.params.hash, req.body?.label || '');
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/history/:hash/restore', async (req, res) => {
  try {
    const { projectId, projectDir } = getProjectFromReq(req);
    const { filePath = null, author = 'Local Author' } = req.body || {};
    const result = await restoreVersion(projectDir, req.params.hash, filePath, author);
    collab.broadcast({ type: 'tree-changed', projectId });
    res.json(result);
  } catch (err) {
    console.error('[API error]', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/history/export', async (req, res) => {
  try {
    const { projectDir } = getProjectFromReq(req);
    const format = String(req.query.format || 'json');
    const out = await exportHistory(projectDir, format);
    res.setHeader('Content-Type', out.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${out.filename}"`);
    res.send(out.data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------- Gemini AI Settings, Direct Gemini Web OAuth, Multi-Tab Context, Region Edit, Compile Fix, Grammar Scan ----------
app.get('/api/ai/settings', async (_req, res) => {
  res.json({
    settings: getPublicAiSettings(),
    piStatus: await getPiBridgeStatus(),
  });
});

app.put('/api/ai/settings', async (req, res) => {
  try {
    saveAiSettings(req.body || {});
    res.json({
      settings: getPublicAiSettings(),
      piStatus: await getPiBridgeStatus(),
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/ai/pi-configure', async (req, res) => {
  try {
    const result = configurePiBridge(req.body || {});
    res.json({ ok: true, ...result, piStatus: await getPiBridgeStatus() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/ai/gemini-web/login/start', async (_req, res) => {
  try {
    const login = await startGeminiWebLogin();
    res.json({ ok: true, login });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/ai/gemini-web/login/status', async (_req, res) => {
  res.json({
    login: getGeminiWebLoginState(),
    piStatus: await getPiBridgeStatus(),
    settings: getPublicAiSettings(),
  });
});

app.post('/api/ai/gemini-web/login/callback', (req, res) => {
  try {
    const login = submitGeminiWebLoginCallback(req.body?.callbackUrl || '');
    res.json({ ok: true, login });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/ai/gemini-web/login/cancel', (_req, res) => {
  res.json({ ok: true, login: cancelGeminiWebLogin() });
});

app.get('/api/ai/gemini-web/quota', async (_req, res) => {
  try {
    const quota = await getGeminiWebQuota();
    res.json({ ok: true, quota });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/ai/session', (req, res) => {
  try {
    const { projectId } = getProjectFromReq(req);
    res.json({ ok: true, projectId, sessions: getProjectChatSessionStatus(projectId) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/ai/session/reset', async (req, res) => {
  try {
    const { projectId } = getProjectFromReq(req);
    const scope = String(req.body?.scope || 'all');
    const reset = await resetProjectChatSession(projectId, scope);
    res.json({ ok: true, projectId, reset, sessions: getProjectChatSessionStatus(projectId) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/ai/context-preview', async (req, res) => {
  try {
    const { projectId, projectDir } = getProjectFromReq(req);
    const { openTabs = [] } = req.body || {};
    const ctx = await buildMultiTabContext(projectDir, openTabs, compileStates.get(projectId) || null, projectId);
    res.json({ summaryTabs: ctx.summaryTabs, estimatedTokens: ctx.estimatedTokens });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/ai/edit-region', async (req, res) => {
  try {
    const { projectId, projectDir } = getProjectFromReq(req);
    const { openTabs = [], targetFile, selectedText, startLine, endLine, instruction, attachments = [], model, effort, previewOnly } = req.body || {};
    const result = await editHighlightRegion({
      projectId,
      projectDir,
      openTabs,
      compileState: compileStates.get(projectId) || null,
      targetFile,
      selectedText,
      startLine,
      endLine,
      instruction,
      attachments,
      model,
      effort,
      previewOnly: Boolean(previewOnly),
    });
    res.json(result);
  } catch (err) {
    console.error('[API error]', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/ai/fix-compile', async (req, res) => {
  try {
    const { projectId, projectDir } = getProjectFromReq(req);
    const { openTabs = [], compileState, mode = 'options', selectedOption = null, userNote = '', model, effort } = req.body || {};
    const activeCompile = compileState || compileStates.get(projectId) || null;
    const result = await fixCompileError({
      projectId,
      projectDir,
      openTabs,
      compileState: activeCompile,
      mode,
      selectedOption,
      userNote,
      model,
      effort,
    });
    res.json(result);
  } catch (err) {
    console.error('[API error]', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/ai/grammar-scan', async (req, res) => {
  try {
    const { projectId, projectDir } = getProjectFromReq(req);
    const { openTabs = [], targetFile, content, model, effort } = req.body || {};
    const result = await scanGrammar({
      projectId,
      projectDir,
      openTabs,
      compileState: compileStates.get(projectId) || null,
      targetFile,
      content,
      model,
      effort,
    });
    res.json(result);
  } catch (err) {
    console.error('[API error]', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/ai/check-integrity', async (req, res) => {
  try {
    const { projectId, projectDir } = getProjectFromReq(req);
    const { openTabs = [], targetFile, selectedText, startLine, endLine, model, effort } = req.body || {};
    const result = await checkParagraphIntegrity({
      projectId,
      projectDir,
      openTabs,
      compileState: compileStates.get(projectId) || null,
      targetFile,
      selectedText,
      startLine,
      endLine,
      model,
      effort,
    });
    res.json(result);
  } catch (err) {
    console.error('[API error]', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/ai/chat', async (req, res) => {
  try {
    const { projectId, projectDir } = getProjectFromReq(req);
    const { openTabs = [], message, history = [], attachments = [], model, effort } = req.body || {};
    const result = await chatWithContext({
      projectId,
      projectDir,
      openTabs,
      compileState: compileStates.get(projectId) || null,
      message,
      history,
      attachments,
      model,
      effort,
    });
    res.json(result);
  } catch (err) {
    console.error('[API error]', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/ai/parse-handoff', (req, res) => {
  try {
    const parsed = parsePastedGeminiResponse(req.body?.rawText || '');
    res.json({ ok: true, parsed });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ---------- Collaboration, Invites & Tunnel ----------
app.get('/api/collab/info', async (_req, res) => {
  res.json({
    port: PORT,
    lanAddresses: collab.getLanAddresses(),
    collaborators: collab.getCollaborators(),
    invites: collab.listInvites(),
    tunnel: collab.getTunnelStatus(),
    tunnelTools: await collab.detectTunnelTools(),
  });
});

app.post('/api/collab/invites', (req, res) => {
  const invite = collab.createInvite(req.body || {});
  res.json({ invite });
});

app.delete('/api/collab/invites/:token', (req, res) => {
  res.json({ ok: collab.revokeInvite(req.params.token) });
});

app.post('/api/collab/tunnel/start', async (_req, res) => {
  const status = await collab.startTunnel(PORT);
  res.json({ tunnel: status });
});

app.post('/api/collab/tunnel/stop', (_req, res) => {
  const status = collab.stopTunnel();
  res.json({ tunnel: status });
});

// ---------- GitHub-Style Collaborator Branch & Pull Request Sync ----------
app.get('/api/git/status', async (req, res) => {
  try {
    const { projectDir } = getProjectFromReq(req);
    const status = await getGitSyncStatus(projectDir);
    res.json({ ok: true, ...status });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/git/remote', async (req, res) => {
  try {
    const { projectDir } = getProjectFromReq(req);
    const result = await configureGitSyncRemote(projectDir, req.body || {});
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/git/branch', async (req, res) => {
  try {
    const { projectId, projectDir } = getProjectFromReq(req);
    const result = await switchOrCreateCollaboratorBranch(projectDir, req.body || {});
    collab.broadcast({ type: 'tree-changed', projectId, branch: result.branch });
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/git/sync', async (req, res) => {
  try {
    const { projectId, projectDir } = getProjectFromReq(req);
    const result = await syncProjectGit(projectDir, req.body || {});
    if (result.filesChanged) {
      collab.broadcast({ type: 'tree-changed', projectId });
    }
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/git/pr/diff', async (req, res) => {
  try {
    const { projectDir } = getProjectFromReq(req);
    const headBranch = String(req.query.headBranch || '');
    const baseBranch = String(req.query.baseBranch || 'main');
    const diff = await getPullRequestDiff(projectDir, { headBranch, baseBranch });
    res.json({ ok: true, ...diff });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/git/pr', async (req, res) => {
  try {
    const { projectDir } = getProjectFromReq(req);
    const result = await createPullRequest(projectDir, req.body || {});
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/git/pr/merge', async (req, res) => {
  try {
    const { projectId, projectDir } = getProjectFromReq(req);
    const result = await mergePullRequest(projectDir, req.body || {});
    collab.broadcast({ type: 'tree-changed', projectId, branch: result.branch });
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/git/pr/close', async (req, res) => {
  try {
    const { projectDir } = getProjectFromReq(req);
    const result = await closePullRequest(projectDir, req.body || {});
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ---------- WebSocket Real-Time Collaboration ----------
wss.on('connection', (ws, req) => {
  const urlObj = new URL(req.url, `http://localhost:${PORT}`);
  const inviteToken = urlObj.searchParams.get('invite') || '';
  const name = urlObj.searchParams.get('name') || '';

  const clientInfo = collab.registerClient(ws, { name, inviteToken });
  ws.send(JSON.stringify({ type: 'welcome', me: clientInfo, collaborators: collab.getCollaborators() }));

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'presence-update') {
        collab.updateClient(ws, msg);
      } else if (msg.type === 'live-edit') {
        const sender = collab.clients.get(ws);
        if (sender?.role === 'viewer') return;
        collab.broadcast(
          {
            type: 'live-edit',
            projectId: msg.projectId || DEFAULT_PROJECT,
            path: msg.path,
            content: msg.content,
            author: sender?.name || 'Collaborator',
            senderId: sender?.id,
          },
          ws
        );
      }
    } catch {
      // ignore malformed ws message
    }
  });

  ws.on('close', () => {
    collab.removeClient(ws);
  });
});

// ---------- Serve Built Frontend (Production / Single-Command Start) ----------
const distDir = path.resolve(process.cwd(), 'dist');
if (fs.existsSync(distDir)) {
  app.use(express.static(distDir));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api/') || req.path.startsWith('/ws')) return next();
    res.sendFile(path.join(distDir, 'index.html'));
  });
}

// Initialize starter demo project git history and separate reference library on boot
ensureHistoryInitialized(getProjectDir(DEFAULT_PROJECT)).catch(() => {});
getReferencePapers(DEFAULT_PROJECT, getProjectDir(DEFAULT_PROJECT));

server.listen(PORT, '0.0.0.0', () => {
  console.log(`\n  TexFlow Studio local server running at http://localhost:${PORT}`);
  const lans = collab.getLanAddresses();
  if (lans.length) {
    console.log(`  LAN access for collaborators: http://${lans[0].address}:${PORT}`);
  }
  console.log(`  Reference PDF library (excluded from ZIP exports): ${getRefLibraryDir(DEFAULT_PROJECT)}`);
  console.log('');
});
