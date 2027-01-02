import React, { useEffect, useState, useRef, useCallback, useMemo } from 'react';
import {
  Play,
  History,
  SpellCheck,
  Download,
  Sparkles,
  Sun,
  Moon,
  FolderOpen,
  FileCode2,
  BookOpen,
  FilePlus,
  Upload,
  PanelLeftClose,
  PanelLeftOpen,
  Trash2,
  Loader2,
  FolderPlus,
  Terminal,
  FileText,
  MessageSquare,
  AlertTriangle,
  Layers,
  Settings,
  GitBranch,
} from 'lucide-react';
import { api } from './utils/api';
import {
  createInitialLayout,
  openTabInPane,
  removeTabFromLayout,
  activateTabInLayout,
  dropTabOnPane,
  updateSplitRatio,
  getAllOpenTabIds,
  findPaneById,
  findPaneContainingTab,
} from './utils/layoutTree';
import DockWorkspace from './components/DockWorkspace';
import TexEditorTab from './components/TexEditorTab';
import PdfTab from './components/PdfTab';
import CompileTab from './components/CompileTab';
import HistoryTab from './components/HistoryTab';
import AiChatTab from './components/AiChatTab';
import RefSnippetsTab from './components/RefSnippetsTab';
import GrammarPanel from './components/GrammarPanel';
import OutlineWorkspace from './components/OutlineWorkspace';
import { AiSettingsModal } from './components/Modals';
import { NewProjectModal, ConferenceSettingsModal } from './components/ProjectModals';
import GitSyncModal from './components/GitSyncModal';

function FileTreeNode({ node, depth = 0, project, activePath, onOpenFile, onOpenPdf, onDelete }) {
  const [expanded, setExpanded] = useState(true);
  if (node.type === 'directory') {
    return (
      <div>
        <div
          className="tree-row"
          style={{ paddingLeft: 8 + depth * 12 }}
          onClick={() => setExpanded((v) => !v)}
        >
          <FolderOpen size={13} style={{ color: 'var(--accent)', flexShrink: 0 }} />
          <span style={{ fontWeight: 600 }}>{node.name}</span>
        </div>
        {expanded &&
          (node.children || []).map((child) => (
            <FileTreeNode
              key={child.path}
              node={child}
              depth={depth + 1}
              project={project}
              activePath={activePath}
              onOpenFile={onOpenFile}
              onOpenPdf={onOpenPdf}
              onDelete={onDelete}
            />
          ))}
      </div>
    );
  }

  return (
    <div
      className={`tree-row ${activePath === node.path ? 'active' : ''}`}
      style={{ paddingLeft: 8 + depth * 12 }}
      onClick={() => (node.isPdf ? onOpenPdf(node.path, node.name) : onOpenFile(node.path))}
    >
      {node.isPdf ? (
        <BookOpen size={13} style={{ color: 'var(--warm)', flexShrink: 0 }} />
      ) : (
        <FileCode2 size={13} style={{ color: 'var(--text-secondary)', flexShrink: 0 }} />
      )}
      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {node.name}
      </span>
      <div className="tree-row-actions">
        <a
          className="tab-close-btn tree-download-btn"
          href={api.downloadFileUrl(project, node.path)}
          download={node.name}
          title={`Download ${node.name}`}
          onClick={(e) => e.stopPropagation()}
        >
          <Download size={11} />
        </a>
        {node.path !== 'main.tex' && (
          <button
            type="button"
            className="tab-close-btn tree-delete-btn"
            title={`Delete ${node.path}`}
            onClick={(e) => {
              e.stopPropagation();
              onDelete(node.path);
            }}
          >
            <Trash2 size={11} />
          </button>
        )}
      </div>
    </div>
  );
}

const PROJECT_WORKSPACE_STORAGE_PREFIX = 'texflow-workspace-v2:';

function flattenTreeFilePaths(nodes = [], out = new Set()) {
  for (const node of nodes || []) {
    if (node.type === 'directory') {
      flattenTreeFilePaths(node.children || [], out);
    } else if (node.path) {
      out.add(node.path);
    }
  }
  return out;
}

function createSystemTabsMeta() {
  return {
    'compiled-pdf': { id: 'compiled-pdf', type: 'compiled-pdf', title: 'Compiled PDF', path: 'main.pdf' },
    'ref-snippets': { id: 'ref-snippets', type: 'ref-snippets', title: 'Ref Snippets' },
    compile: { id: 'compile', type: 'compile', title: 'Compile & AI Fix' },
    'ai-chat': { id: 'ai-chat', type: 'ai-chat', title: 'Gemini Chat' },
    history: { id: 'history', type: 'history', title: 'History' },
  };
}

function buildDefaultWorkspaceForProject(projId, treeNodes = []) {
  const existingPaths = flattenTreeFilePaths(treeNodes);
  const tabsMeta = createSystemTabsMeta();
  const texTabIds = [];

  const addTextTab = (relPath) => {
    const id = `tex:${relPath}`;
    if (texTabIds.includes(id)) return;
    tabsMeta[id] = {
      id,
      type: relPath.endsWith('.bib') ? 'bib' : 'tex',
      title: relPath.split('/').pop(),
      path: relPath,
    };
    texTabIds.push(id);
  };

  if (existingPaths.size === 0 || existingPaths.has('main.tex')) {
    addTextTab('main.tex');
  } else {
    const firstTex = Array.from(existingPaths).find((p) => p.endsWith('.tex'));
    if (firstTex) addTextTab(firstTex);
    else addTextTab('main.tex');
  }

  if (existingPaths.has('references.bib')) {
    addTextTab('references.bib');
  }

  const activeTexPath = tabsMeta[texTabIds[0]]?.path || 'main.tex';
  const layout = createInitialLayout({
    texTabIds,
    pdfTabIds: ['compiled-pdf', 'ref-snippets'],
    compileTabIds: ['compile', 'ai-chat'],
  });

  return {
    layout,
    tabsMeta,
    focusedPaneId: 'pane-editor',
    activeTexPath,
  };
}

function saveProjectWorkspace(projId, ws) {
  if (!projId || !ws?.layout) return;
  try {
    localStorage.setItem(
      `${PROJECT_WORKSPACE_STORAGE_PREFIX}${projId}`,
      JSON.stringify({
        layout: ws.layout,
        tabsMeta: ws.tabsMeta,
        focusedPaneId: ws.focusedPaneId || 'pane-editor',
        activeTexPath: ws.activeTexPath || 'main.tex',
        workspaceMode: ws.workspaceMode === 'outline' ? 'outline' : 'edit',
      })
    );
  } catch {
    // ignore storage quota errors
  }
}

function loadSavedProjectWorkspace(projId, treeNodes = null, refPdfs = null) {
  try {
    const raw = localStorage.getItem(`${PROJECT_WORKSPACE_STORAGE_PREFIX}${projId}`);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed?.layout && parsed?.tabsMeta) {
        let layout = parsed.layout;
        const tabsMeta = { ...createSystemTabsMeta(), ...parsed.tabsMeta };

        // Prune any stale file/ref-pdf tabs that no longer exist in this project
        if (Array.isArray(treeNodes) && treeNodes.length > 0) {
          const existingFiles = flattenTreeFilePaths(treeNodes);
          const existingRefs = new Set((refPdfs || []).map((p) => p.path));
          for (const tabId of getAllOpenTabIds(layout)) {
            const meta = tabsMeta[tabId];
            if (!meta) {
              layout = removeTabFromLayout(layout, tabId);
            } else if ((meta.type === 'tex' || meta.type === 'bib') && meta.path && !existingFiles.has(meta.path)) {
              layout = removeTabFromLayout(layout, tabId);
              delete tabsMeta[tabId];
            } else if (meta.type === 'ref-pdf' && meta.path && Array.isArray(refPdfs) && !existingRefs.has(meta.path)) {
              layout = removeTabFromLayout(layout, tabId);
              delete tabsMeta[tabId];
            }
          }
        }

        if (layout && getAllOpenTabIds(layout).length > 0) {
          const activeTexPath =
            parsed.activeTexPath && tabsMeta[`tex:${parsed.activeTexPath}`]
              ? parsed.activeTexPath
              : Object.values(tabsMeta).find((t) => t.type === 'tex' || t.type === 'bib')?.path || 'main.tex';
          return {
            layout,
            tabsMeta,
            focusedPaneId: parsed.focusedPaneId || 'pane-editor',
            activeTexPath,
            workspaceMode: parsed.workspaceMode === 'outline' ? 'outline' : 'edit',
            hasSavedWorkspaceMode: parsed.workspaceMode === 'outline' || parsed.workspaceMode === 'edit',
          };
        }
      }
    }
  } catch {
    // fallback to clean default workspace
  }
  return {
    ...buildDefaultWorkspaceForProject(projId, treeNodes || []),
    workspaceMode: 'edit',
    hasSavedWorkspaceMode: false,
  };
}

export default function App() {
  const [theme, setTheme] = useState(() => localStorage.getItem('texflow-theme') || 'light');
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [sidebarTab, setSidebarTab] = useState('files'); // 'files' | 'refs'

  const initialWs = useMemo(() => loadSavedProjectWorkspace('demo-paper'), []);
  const [projects, setProjects] = useState([]);
  const [project, setProject] = useState('demo-paper');
  const [workspaceMode, setWorkspaceMode] = useState(initialWs.workspaceMode || 'edit'); // 'outline' | 'edit'
  const [outlineHistorySignal, setOutlineHistorySignal] = useState(0);
  const [outlineJobsByProject, setOutlineJobsByProject] = useState({}); // projectId -> job
  const [outlineSyncPayload, setOutlineSyncPayload] = useState(null); // { projectId, outline, ts }
  const [projectMeta, setProjectMeta] = useState({ conference: '', outlinedOnce: true });
  const [conferenceCorpus, setConferenceCorpus] = useState(null);
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const [confSettingsOpen, setConfSettingsOpen] = useState(false);
  const [discardOutlineConfirmOpen, setDiscardOutlineConfirmOpen] = useState(false);
  const [discardingOutline, setDiscardingOutline] = useState(false);
  const [tree, setTree] = useState([]);
  const [references, setReferences] = useState({ citations: [], pdfs: [], missingBibKeys: [], refDirRelative: '' });
  const [refDownloading, setRefDownloading] = useState(false);
  const [refDownloadProgress, setRefDownloadProgress] = useState(null);
  const [verifyingUploadKey, setVerifyingUploadKey] = useState(null);
  const [refLabelProgress, setRefLabelProgress] = useState(null);
  const [adaptationSummary, setAdaptationSummary] = useState(null);
  const [activeParagraph, setActiveParagraph] = useState(null);
  const [addPaperQuery, setAddPaperQuery] = useState('');
  const [addingPaper, setAddingPaper] = useState(false);
  const [toolchain, setToolchain] = useState(null);
  const [aiSettings, setAiSettings] = useState(null);
  const [piStatus, setPiStatus] = useState(null);
  const [aiAttachments, setAiAttachments] = useState([]); // Cropped PDF snips attached to AI inputs

  // Open file contents & dirty flags (scoped to current project)
  const [fileContents, setFileContents] = useState({});
  const [dirtyFiles, setDirtyFiles] = useState({});

  // Dockable tab layout & tab metadata registry (saved & restored per project!)
  const [layout, setLayout] = useState(initialWs.layout);
  const [focusedPaneId, setFocusedPaneId] = useState(initialWs.focusedPaneId);
  const [tabsMeta, setTabsMeta] = useState(initialWs.tabsMeta);

  // Active editor tracking & jump target
  const [activeTexPath, setActiveTexPath] = useState(initialWs.activeTexPath);
  const [jumpTarget, setJumpTarget] = useState(null);
  const [pdfJumpTarget, setPdfJumpTarget] = useState(null); // { pdfPath, pageNumber, highlightText, section, synctexBox, ts }

  // Compilation state
  const [engine, setEngine] = useState('pdflatex');
  const [autoInstallPackages, setAutoInstallPackages] = useState(true);
  const [compiling, setCompiling] = useState(false);
  const [liveLog, setLiveLog] = useState('');
  const [compileState, setCompileState] = useState(null);
  const [pdfRefreshVersion, setPdfRefreshVersion] = useState(1);
  const [historyRefresh, setHistoryRefresh] = useState(1);

  // Whole-.tex Grammar Scan panel state
  const [grammarOpen, setGrammarOpen] = useState(false);
  const [grammarLoading, setGrammarLoading] = useState(false);
  const [grammarResult, setGrammarResult] = useState(null);
  const [grammarAutoInfo, setGrammarAutoInfo] = useState(null);
  const [grammarHandoff, setGrammarHandoff] = useState('');

  // Sync & Modals
  const [userName, setUserName] = useState(() => localStorage.getItem('texflow-author') || 'Local Author');
  const [gitSyncOpen, setGitSyncOpen] = useState(false);
  const [gitSyncStatus, setGitSyncStatus] = useState(null);
  const [aiSettingsOpen, setAiSettingsOpen] = useState(false);
  const [toasts, setToasts] = useState([]);

  const wsRef = useRef(null);
  const fileUploadRef = useRef(null);
  const uploadTargetCitRef = useRef(null); // When uploading via a specific Missing Ref PDF card
  const loadedWorkspaceProjectRef = useRef(null);
  const loadSeqRef = useRef(0);
  const dirtyFilesRef = useRef(dirtyFiles);
  const fileContentsRef = useRef(fileContents);
  const tabsMetaRef = useRef(tabsMeta);
  const layoutRef = useRef(layout);
  const focusedPaneIdRef = useRef(focusedPaneId);
  const activeTexPathRef = useRef(activeTexPath);
  const workspaceModeRef = useRef(workspaceMode);
  const activeParagraphRef = useRef(activeParagraph);
  const recentRefViewsRef = useRef([]); // Passive 5-min window: [{ pdfName, citationKey, title, anchorText, chunkId, sectionTitle, features, ts }]
  const emittedPostEditRef = useRef(new Map()); // dedupe key -> ts
  const projectRef = useRef(project);
  const userNameRef = useRef(userName);
  dirtyFilesRef.current = dirtyFiles;
  fileContentsRef.current = fileContents;
  tabsMetaRef.current = tabsMeta;
  layoutRef.current = layout;
  focusedPaneIdRef.current = focusedPaneId;
  activeTexPathRef.current = activeTexPath;
  workspaceModeRef.current = workspaceMode;
  activeParagraphRef.current = activeParagraph;
  projectRef.current = project;
  userNameRef.current = userName;

  // Persist open tabs, split layout & Edit/Outline mode per project whenever they change
  useEffect(() => {
    if (loadedWorkspaceProjectRef.current !== project) return;
    saveProjectWorkspace(project, { layout, tabsMeta, focusedPaneId, activeTexPath, workspaceMode });
  }, [project, layout, tabsMeta, focusedPaneId, activeTexPath, workspaceMode]);

  const notify = useCallback((text, kind = 'info') => {
    const id = `${Date.now()}-${Math.random()}`;
    setToasts((prev) => [...prev.slice(-3), { id, text, kind }]);
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 4500);
  }, []);

  useEffect(() => {
    api
      .getGitSyncStatus(project)
      .then((s) => setGitSyncStatus(s))
      .catch(() => setGitSyncStatus(null));
  }, [project]);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem('texflow-theme', theme);
  }, [theme]);

  useEffect(() => {
    localStorage.setItem('texflow-author', userName);
    if (wsRef.current?.readyState === 1) {
      wsRef.current.send(JSON.stringify({ type: 'presence-update', name: userName }));
    }
  }, [userName]);

  const emitPassiveSignals = useCallback(
    (events) => {
      const list = (Array.isArray(events) ? events : [events]).filter(Boolean);
      if (list.length === 0) return;
      const targetProj = projectRef.current;
      api
        .recordRefPassiveSignals(targetProj, list)
        .then((res) => {
          if (targetProj !== projectRef.current) return;
          if (res?.summary) setAdaptationSummary(res.summary);
          if (res?.updated && res?.batchUpdate) {
            notify(
              `Ref PDF ranking weights auto-updated (v${res.batchUpdate.version} · ${res.batchUpdate.appliedSignals} passive signals).`,
              'info'
            );
          }
        })
        .catch(() => {});
    },
    [notify]
  );

  const handleResetAdaptation = useCallback(async () => {
    try {
      const res = await api.resetRefAdaptation(projectRef.current);
      if (res?.summary) setAdaptationSummary(res.summary);
      notify('Reset learned passive reference weights to defaults.', 'info');
    } catch (err) {
      notify(err.message, 'error');
    }
  }, [notify]);

  const recordRecentRefView = useCallback((entry) => {
    if (!entry?.pdfName) return;
    const now = Date.now();
    const fresh = recentRefViewsRef.current.filter((r) => now - r.ts < 5 * 60 * 1000 && r.pdfName !== entry.pdfName);
    fresh.push({ ...entry, ts: now });
    recentRefViewsRef.current = fresh.slice(-8);
  }, []);

  // Load initial health, projects, and project files (restoring per-project tabs/layout cleanly)
  const loadProjectData = useCallback(async (projId) => {
    const seq = ++loadSeqRef.current;
    try {
      const [filesRes, healthRes, projsRes, adaptRes] = await Promise.all([
        api.getFiles(projId),
        api.health(),
        api.listProjects(),
        api.getRefAdaptation(projId).catch(() => null),
      ]);
      if (seq !== loadSeqRef.current) return;

      const treeNodes = filesRes.tree || [];
      const refsData = filesRes.references || { citations: [], pdfs: [], missingBibKeys: [] };
      setTree(treeNodes);
      setReferences(refsData);
      const meta = filesRes.projectMeta || { conference: '', outlinedOnce: true };
      setProjectMeta(meta);
      setConferenceCorpus(filesRes.conferenceCorpus || null);
      if (adaptRes?.summary) setAdaptationSummary(adaptRes.summary);
      setToolchain(healthRes.toolchain);
      setAiSettings(healthRes.aiSettings);
      setPiStatus(healthRes.piStatus || null);
      if (healthRes.toolchain?.defaultEngine) setEngine(healthRes.toolchain.defaultEngine);
      setProjects(projsRes.projects || []);
      setCompileState(filesRes.compileState || null);

      // Restore or create this project's own tab layout + Edit/Outline mode (never loses Organize Mode on project switch!)
      let activeWs;
      if (loadedWorkspaceProjectRef.current !== projId) {
        activeWs = loadSavedProjectWorkspace(projId, treeNodes, refsData.pdfs || []);
        const resolvedMode = activeWs.hasSavedWorkspaceMode
          ? activeWs.workspaceMode
          : meta.outlinedOnce === false
            ? 'outline'
            : 'edit';
        activeWs.workspaceMode = resolvedMode;
        setLayout(activeWs.layout);
        setTabsMeta(activeWs.tabsMeta);
        setFocusedPaneId(activeWs.focusedPaneId);
        setActiveTexPath(activeWs.activeTexPath);
        setWorkspaceMode(resolvedMode);
        loadedWorkspaceProjectRef.current = projId;
        saveProjectWorkspace(projId, activeWs);
      } else {
        activeWs = { layout: layoutRef.current, tabsMeta: tabsMetaRef.current };
      }

      // Automatically download any missing reference PDFs into the separate reference-pdfs/ folder
      const missingRefs = (refsData.citations || []).filter((c) => !c.pdfPath);
      if (missingRefs.length > 0 && !filesRes.refDownloadStatus?.running) {
        api.downloadAllRefPdfs(projId).catch(() => {});
      }

      // Preload all open .tex/.bib tabs belonging to this project
      const openTextPaths = new Set();
      for (const tabId of getAllOpenTabIds(activeWs.layout)) {
        const meta = activeWs.tabsMeta[tabId];
        if (meta && (meta.type === 'tex' || meta.type === 'bib') && meta.path) {
          openTextPaths.add(meta.path);
        }
      }
      if (flattenTreeFilePaths(treeNodes).has('main.tex')) {
        openTextPaths.add('main.tex');
      }

      const loaded = {};
      for (const p of openTextPaths) {
        try {
          const f = await api.readFile(projId, p);
          loaded[p] = f.content;
        } catch {
          // optional file
        }
      }
      if (seq !== loadSeqRef.current) return;
      setFileContents((prev) => ({ ...prev, ...loaded }));
    } catch (err) {
      notify(err.message, 'error');
    }
  }, [notify]);

  useEffect(() => {
    loadProjectData(project);
  }, [project, loadProjectData]);

  // WebSocket live updates & streaming compiler logs
  useEffect(() => {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${proto}//${window.location.host}/ws?name=${encodeURIComponent(userName)}`;
    const ws = new WebSocket(wsUrl);
    wsRef.current = ws;

    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === 'live-edit' && msg.path && msg.projectId === project) {
          setFileContents((prev) => ({ ...prev, [msg.path]: msg.content }));
        } else if (msg.type === 'file-updated' && msg.path && msg.projectId === project) {
          setFileContents((prev) => ({ ...prev, [msg.path]: msg.content }));
          setHistoryRefresh((v) => v + 1);
        } else if (msg.type === 'tree-changed' && msg.projectId === project) {
          api.getFiles(project).then((d) => {
            setTree(d.tree || []);
            setReferences(d.references || { citations: [], pdfs: [] });
          });
        } else if (msg.type === 'ref-download-progress' && msg.projectId === project) {
          setRefDownloading(Boolean(msg.running));
          setRefDownloadProgress(msg);
        } else if (msg.type === 'ref-download-done' && msg.projectId === project) {
          setRefDownloading(false);
          setRefDownloadProgress(null);
          api.getFiles(project).then((d) => {
            setReferences(d.references || { citations: [], pdfs: [] });
          });
          const s = msg.summary;
          if (s && s.downloaded > 0) {
            notify(`Auto-downloaded ${s.downloaded} reference PDF(s) to ${s.refDirRelative}/`, 'success');
          }
        } else if (msg.type === 'ref-label-progress' && msg.projectId === project) {
          setRefLabelProgress(msg);
        } else if (msg.type === 'ref-label-done' && msg.projectId === project) {
          setRefLabelProgress({ running: false, summary: msg.summary });
        } else if (msg.type === 'ref-adaptation-updated' && msg.projectId === project) {
          if (msg.summary) setAdaptationSummary(msg.summary);
        } else if (msg.type === 'project-meta-updated' && msg.projectId === project) {
          if (msg.projectMeta) setProjectMeta(msg.projectMeta);
          if (msg.conferenceCorpus) setConferenceCorpus(msg.conferenceCorpus);
        } else if (msg.type === 'conference-corpus-progress') {
          setConferenceCorpus((prev) =>
            prev && prev.slug === msg.slug
              ? { ...prev, running: Boolean(msg.running), progress: msg }
              : prev
          );
        } else if (msg.type === 'conference-corpus-done') {
          setConferenceCorpus((prev) =>
            !prev || prev.slug === msg.slug ? msg.status : prev
          );
        } else if (msg.type === 'outline-job-status' && msg.projectId) {
          setOutlineJobsByProject((prev) => {
            const next = { ...prev };
            if (msg.job?.running) next[msg.projectId] = msg.job;
            else delete next[msg.projectId];
            return next;
          });
          if (msg.job?.stage === 'error' && msg.job?.error) {
            notify(`Outline rewrite failed for "${msg.projectId}": ${msg.job.error}`, 'error');
          }
        } else if (msg.type === 'outline-rewrite-done' && msg.projectId) {
          setOutlineJobsByProject((prev) => {
            const next = { ...prev };
            delete next[msg.projectId];
            return next;
          });
          if (msg.projectId === projectRef.current) {
            if (msg.mainFile && msg.texContent !== undefined) {
              setFileContents((prev) => ({ ...prev, [msg.mainFile]: msg.texContent }));
              setDirtyFiles((prev) => ({ ...prev, [msg.mainFile]: false }));
            }
            if (msg.projectMeta) setProjectMeta(msg.projectMeta);
            if (msg.compileResult) setCompileState(msg.compileResult);
            if (msg.outline) {
              setOutlineSyncPayload({ projectId: msg.projectId, outline: msg.outline, ts: Date.now() });
            }
            setPdfRefreshVersion((v) => v + 1);
            setHistoryRefresh((v) => v + 1);
          } else {
            notify(
              `Background rewrite & PDF compile finished for "${msg.projectId}"! Switch back anytime to view updated blocks & PDF.`,
              'success'
            );
          }
        } else if (msg.type === 'compile-log') {
          setLiveLog((prev) => prev + (msg.chunk || ''));
        } else if (msg.type === 'compile-done' && msg.projectId === project) {
          setCompileState(msg.result);
          setCompiling(false);
          if (msg.result?.success) {
            setPdfRefreshVersion((v) => v + 1);
            setHistoryRefresh((v) => v + 1);
          }
        }
      } catch {
        // ignore
      }
    };

    return () => {
      ws.close();
    };
  }, [project]);

  // Helper: open any file tab (uses refs so callbacks like SyncTeX inverse jump never read stale project/file state)
  const openTexFile = useCallback(async (rawRelPath) => {
    const relPath = String(rawRelPath || '').replace(/\\/g, '/').replace(/^\.\//, '');
    if (!relPath) return;
    const tabId = `tex:${relPath}`;
    const targetProj = projectRef.current;

    if (fileContentsRef.current[relPath] === undefined) {
      try {
        const f = await api.readFile(targetProj, relPath);
        if (targetProj !== projectRef.current) return;
        setFileContents((prev) => ({ ...prev, [relPath]: f.content }));
      } catch (err) {
        notify(err.message, 'error');
        return;
      }
    }
    setTabsMeta((prev) => ({
      ...prev,
      [tabId]: {
        id: tabId,
        type: relPath.endsWith('.bib') ? 'bib' : 'tex',
        title: relPath.split('/').pop(),
        path: relPath,
      },
    }));
    setLayout((prev) => openTabInPane(prev, tabId, 'pane-editor'));
    setActiveTexPath(relPath);
  }, [notify]);

  // One-click open Reference Paper PDF in tab (with optional exact page + text highlight jump!)
  const openRefPdf = (pdfPath, labelTitle = null, jumpOpts = null) => {
    const tabId = `ref-pdf:${pdfPath}`;
    const shortName = String(pdfPath || '').replace(/^ref:/i, '').split('/').pop();
    setTabsMeta((prev) => ({
      ...prev,
      [tabId]: {
        id: tabId,
        type: 'ref-pdf',
        title: shortName,
        fullTitle: labelTitle || shortName,
        path: pdfPath,
      },
    }));
    setLayout((prev) => openTabInPane(prev, tabId, 'pane-pdf'));

    // Passive signal: user opened / expanded a Reference PDF while working in current section
    if (shortName) {
      recordRecentRefView({
        pdfName: shortName,
        citationKey: jumpOpts?.citationKey || '',
        title: labelTitle || shortName,
        anchorText: jumpOpts?.highlightText || '',
        chunkId: jumpOpts?.chunkId || null,
        sectionTitle: activeParagraphRef.current?.sectionTitle || '',
        features: jumpOpts?.features || null,
      });
      emitPassiveSignals([
        {
          type: 'pdf_expand',
          pdfName: shortName,
          role: activeParagraphRef.current?.sectionTitle || '',
          chunkId: jumpOpts?.chunkId || null,
          features: jumpOpts?.features || null,
        },
      ]);
    }

    if (jumpOpts?.pageNumber) {
      setPdfJumpTarget({
        pdfPath,
        pageNumber: jumpOpts.pageNumber,
        highlightText: jumpOpts.highlightText || '',
        section: jumpOpts.section || '',
        ts: Date.now(),
      });
      notify(`Jumped to ${shortName} p.${jumpOpts.pageNumber}${jumpOpts.section ? ` (${jumpOpts.section})` : ''}.`, 'info');
    } else {
      notify(`Opened reference paper "${shortName}" (automatically added to Gemini context).`, 'info');
    }
  };

  const handleDownloadAllRefs = useCallback(async (opts = {}) => {
    const targetProj = projectRef.current;
    setRefDownloading(true);
    try {
      const res = await api.downloadAllRefPdfs(targetProj, opts);
      if (targetProj === projectRef.current && res.references) setReferences(res.references);
      const s = res.summary;
      if (s.downloaded > 0) {
        notify(`Downloaded ${s.downloaded} reference PDF(s) into ${s.refDirRelative}/`, 'success');
      } else if (s.notFound > 0) {
        notify(`${s.existing} already saved; ${s.notFound} had no open-access PDF (upload manually if needed).`, 'info');
      } else {
        notify(`All ${s.existing} reference PDF(s) are already downloaded in ${s.refDirRelative}/`, 'success');
      }
    } catch (err) {
      notify(err.message, 'error');
    } finally {
      setRefDownloading(false);
      setRefDownloadProgress(null);
    }
  }, [notify]);

  const handleAddPaper = async () => {
    const q = addPaperQuery.trim();
    if (!q || addingPaper) return;
    setAddingPaper(true);
    try {
      const res = await api.addPaperToBibAndPdf(project, q, userName);
      if (res.references) setReferences(res.references);
      if (res.bibFile && res.bibContent !== undefined) {
        setFileContents((prev) => ({ ...prev, [res.bibFile]: res.bibContent }));
        setDirtyFiles((prev) => ({ ...prev, [res.bibFile]: false }));
        setHistoryRefresh((v) => v + 1);
      }
      setAddPaperQuery('');
      const pdfMsg =
        res.pdfResult?.status === 'downloaded'
          ? `and downloaded PDF (${res.pdfResult.source})`
          : res.pdfResult?.status === 'exists'
            ? '(PDF already in library)'
            : '(added to .bib; no open-access PDF found — upload manually if needed)';
      notify(
        `${res.addedToBib ? `Added \\cite{${res.key}} to ${res.bibFile}` : `Already in ${res.bibFile} as ${res.key}`} ${pdfMsg}`,
        'success'
      );
      if (res.pdfResult?.pdfPath) {
        openRefPdf(res.pdfResult.pdfPath, res.title);
      }
    } catch (err) {
      notify(err.message, 'error');
    } finally {
      setAddingPaper(false);
    }
  };

  const handleDeleteRefPdf = async (refPath, label) => {
    if (!window.confirm(`Remove reference PDF "${label}" from the separate reference library?`)) return;
    try {
      await api.deleteRefPdf(project, refPath);
      setLayout((prev) => removeTabFromLayout(prev, `ref-pdf:${refPath}`));
      const d = await api.getFiles(project);
      setReferences(d.references || { citations: [], pdfs: [] });
      notify(`Removed ${label}`, 'info');
    } catch (err) {
      notify(err.message, 'error');
    }
  };

  const openSystemTab = (tabId, preferredPane = 'pane-compile') => {
    setLayout((prev) => openTabInPane(prev, tabId, preferredPane));
  };

  // Collect ALL open tabs for Gemini Multi-Tab Context!
  const openTabIds = useMemo(() => getAllOpenTabIds(layout), [layout]);

  const openTabsSummary = useMemo(() => {
    return openTabIds
      .map((id) => tabsMeta[id])
      .filter(Boolean)
      .filter((t) => ['tex', 'bib', 'ref-pdf', 'compile', 'compiled-pdf'].includes(t.type));
  }, [openTabIds, tabsMeta]);

  const collectOpenTabs = useCallback(() => {
    return openTabIds
      .map((id) => tabsMeta[id])
      .filter(Boolean)
      .map((tab) => {
        if (tab.type === 'tex' || tab.type === 'bib') {
          return {
            id: tab.id,
            type: tab.type,
            title: tab.title,
            path: tab.path,
            content: fileContents[tab.path] ?? '',
            isActive: tab.path === activeTexPath,
          };
        }
        if (tab.type === 'ref-pdf' || tab.type === 'compiled-pdf') {
          return { id: tab.id, type: tab.type, title: tab.title, path: tab.path };
        }
        if (tab.type === 'compile') {
          return {
            id: tab.id,
            type: 'compile',
            title: tab.title,
            log: liveLog || compileState?.log || '',
            errors: compileState?.errors || [],
          };
        }
        return null;
      })
      .filter(Boolean);
  }, [openTabIds, tabsMeta, fileContents, activeTexPath, liveLog, compileState]);

  // Editor edits + WebSocket broadcast
  const handleEditorChange = (relPath, nextContent) => {
    setFileContents((prev) => ({ ...prev, [relPath]: nextContent }));
    setDirtyFiles((prev) => ({ ...prev, [relPath]: true }));
    if (wsRef.current?.readyState === 1) {
      wsRef.current.send(
        JSON.stringify({
          type: 'live-edit',
          projectId: project,
          path: relPath,
          content: nextContent,
        })
      );
    }
  };

  const handleSaveFile = useCallback(async (relPath, contentOverride = null, opts = {}) => {
    const contentToSave = contentOverride !== null ? contentOverride : fileContentsRef.current[relPath] ?? '';
    try {
      await api.saveFile(projectRef.current, {
        path: relPath,
        content: contentToSave,
        author: userNameRef.current,
        snapshot: true,
        snapshotMessage: opts.snapshotMessage,
        source: opts.source || 'edit',
      });
      setDirtyFiles((prev) => ({ ...prev, [relPath]: false }));
      setHistoryRefresh((v) => v + 1);

      // Passive post-view edit signal: if user edited & saved a .tex file within 5 minutes of viewing/snipping a Ref PDF
      if (relPath.endsWith('.tex') && opts.source !== 'autosave') {
        const now = Date.now();
        const activePara = activeParagraphRef.current;
        const paraText = String(activePara?.text || contentToSave || '').toLowerCase();
        const sectionTitle = activePara?.sectionTitle || '';
        const postEvents = [];

        for (const rv of recentRefViewsRef.current) {
          if (now - rv.ts > 5 * 60 * 1000) continue;
          const dedupeKey = `${rv.pdfName}|${sectionTitle}|${activePara?.startLine || 0}`;
          const lastSent = emittedPostEditRef.current.get(dedupeKey) || 0;
          if (now - lastSent < 5 * 60 * 1000) continue;

          // Compute lightweight lexical/citation overlap ratio (0..1)
          const refWords = String(`${rv.title || ''} ${rv.anchorText || ''}`)
            .toLowerCase()
            .replace(/[^a-z0-9\s]/g, ' ')
            .split(/\s+/)
            .filter((w) => w.length >= 4);
          const uniqueRefWords = Array.from(new Set(refWords)).slice(0, 30);
          let hits = 0;
          for (const w of uniqueRefWords) {
            if (paraText.includes(w)) hits++;
          }
          const citeBonus =
            rv.citationKey && paraText.includes(String(rv.citationKey).toLowerCase()) ? 0.35 : 0;
          const overlapRatio = Math.min(
            1,
            (uniqueRefWords.length > 0 ? hits / Math.min(uniqueRefWords.length, 10) : 0) + citeBonus
          );

          emittedPostEditRef.current.set(dedupeKey, now);
          postEvents.push({
            type: 'post_view_edit',
            pdfName: rv.pdfName,
            role: sectionTitle || rv.sectionTitle || '',
            chunkId: rv.chunkId || null,
            overlapRatio,
            features: rv.features || null,
          });
        }
        if (postEvents.length > 0) {
          emitPassiveSignals(postEvents);
        }
      }

      if (!opts.silent) notify(`Saved ${relPath} to history.`, 'success');
    } catch (err) {
      notify(err.message, 'error');
    }
  }, [notify]);

  // Auto-save when closing any tab with unsaved changes
  const handleCloseTab = useCallback(async (tabId) => {
    const meta = tabsMetaRef.current[tabId];
    if (meta && (meta.type === 'tex' || meta.type === 'bib') && meta.path && dirtyFilesRef.current[meta.path]) {
      await handleSaveFile(meta.path, fileContentsRef.current[meta.path], {
        silent: true,
        snapshotMessage: `Auto-saved on tab close: ${meta.path}`,
        source: 'autosave',
      });
      notify(`Auto-saved ${meta.path} before closing tab.`, 'info');
    }
    setLayout((prev) => removeTabFromLayout(prev, tabId));
  }, [handleSaveFile, notify]);

  // Auto-save every 30 minutes for all dirty files + flush on window unload
  useEffect(() => {
    const THIRTY_MIN_MS = 30 * 60 * 1000;
    const timer = setInterval(async () => {
      const dirtyPaths = Object.keys(dirtyFilesRef.current).filter((p) => dirtyFilesRef.current[p]);
      if (dirtyPaths.length === 0) return;
      for (const p of dirtyPaths) {
        await handleSaveFile(p, fileContentsRef.current[p], {
          silent: true,
          snapshotMessage: `Auto-save (30 min): ${p}`,
          source: 'autosave',
        });
      }
      notify(`Auto-saved ${dirtyPaths.length} file(s) (30-min backup).`, 'info');
    }, THIRTY_MIN_MS);

    const handleBeforeUnload = () => {
      const dirtyPaths = Object.keys(dirtyFilesRef.current).filter((p) => dirtyFilesRef.current[p]);
      for (const p of dirtyPaths) {
        fetch('/api/file', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          keepalive: true,
          body: JSON.stringify({
            project: projectRef.current,
            path: p,
            content: fileContentsRef.current[p] ?? '',
            author: userNameRef.current,
            snapshot: true,
            snapshotMessage: `Auto-saved on window close: ${p}`,
            source: 'autosave',
          }),
        }).catch(() => {});
      }
    };

    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => {
      clearInterval(timer);
      window.removeEventListener('beforeunload', handleBeforeUnload);
    };
  }, [handleSaveFile, notify]);

  // Ctrl+W (and Alt+W fallback) closes the active in-app tab instead of the browser tab
  useEffect(() => {
    const onKeyDown = (e) => {
      const isCtrlW = (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'w';
      const isAltW = e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.key.toLowerCase() === 'w';
      if (!isCtrlW && !isAltW) return;

      const pane = findPaneById(layoutRef.current, focusedPaneIdRef.current);
      if (pane?.activeTabId) {
        e.preventDefault();
        e.stopPropagation();
        handleCloseTab(pane.activeTabId);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [handleCloseTab]);

  // Save all dirty files before compiling:
  // Opens a Compile tab ONLY if none is currently open; if one already exists, does not steal focus to it.
  const handleCompile = useCallback(async (opts = {}) => {
    const backgroundForOutline = Boolean(opts?.backgroundForOutline);
    if (compiling) return;
    setCompiling(true);
    setLiveLog('');
    if (!backgroundForOutline && !findPaneContainingTab(layoutRef.current, 'compile')) {
      openSystemTab('compile', 'pane-compile');
    }

    try {
      const targetProj = projectRef.current;
      const dirtyPaths = Object.keys(dirtyFilesRef.current).filter((p) => dirtyFilesRef.current[p]);
      for (const p of dirtyPaths) {
        await handleSaveFile(p, fileContentsRef.current[p], {
          silent: true,
          snapshotMessage: `Pre-compile save: ${p}`,
        });
      }
      const res = await api.compile(targetProj, {
        mainFile: 'main.tex',
        engine,
        autoInstallPackages,
        runBibtex: true,
        author: userNameRef.current,
      });
      if (targetProj !== projectRef.current) return;
      setCompileState(res);
      setLiveLog(res.log || '');
      if (res.success) {
        setPdfRefreshVersion((v) => v + 1);
        setHistoryRefresh((v) => v + 1);
        if (!backgroundForOutline) {
          openSystemTab('compiled-pdf', 'pane-pdf');
          notify(`Compiled successfully in ${(res.durationMs / 1000).toFixed(2)}s!`, 'success');
        }
      } else {
        notify(`Compilation finished with ${res.errors?.length || 1} error(s). Use 1-Click AI Fix in Compile tab!`, 'error');
      }
    } catch (err) {
      notify(err.message, 'error');
    } finally {
      setCompiling(false);
    }
  }, [compiling, engine, autoInstallPackages, handleSaveFile, notify]);

  // Enter Outline Mode: compile main.tex + BibTeX first so the dockable Compiled PDF column is ready & SyncTeX-linked!
  const enterOutlineMode = useCallback(async () => {
    setWorkspaceMode('outline');
    await handleCompile({ backgroundForOutline: true });
  }, [handleCompile]);

  // Apply patches generated by One-Click AI Compile Fixer and immediately recompile
  const handleApplyAiPatches = async (patches, diagnosis) => {
    let appliedCount = 0;
    for (const p of patches) {
      const target = p.file || 'main.tex';
      let current = fileContents[target];
      if (current === undefined) {
        try {
          const loaded = await api.readFile(project, target);
          current = loaded.content;
        } catch {
          continue;
        }
      }
      if (p.originalSnippet && current.includes(p.originalSnippet)) {
        const updated = current.replace(p.originalSnippet, p.replacementSnippet ?? '');
        setFileContents((prev) => ({ ...prev, [target]: updated }));
        await handleSaveFile(target, updated, {
          silent: true,
          snapshotMessage: `AI Compile Fix: ${(diagnosis || target).slice(0, 60)}`,
          source: 'ai-fix',
        });
        appliedCount += 1;
      }
    }

    if (appliedCount > 0) {
      notify(`Applied ${appliedCount} AI patch(es). Recompiling now...`, 'success');
      handleCompile();
    } else {
      notify('Could not match patch snippet automatically; check the printed diff in Compile tab.', 'error');
    }
  };

  // Quick switch for Gemini Model & Thinking Effort (synced across topbar, chat, highlight edit, grammar scan)
  const handleUpdateModelEffort = useCallback(async ({ model, effort } = {}) => {
    const current = aiSettings || {};
    const isApi = current.provider === 'gemini-api';
    const patch = {};
    if (model) {
      if (isApi) patch.apiModel = model;
      else patch.piModel = model.startsWith('gemini-app/') ? model : `gemini-app/${model}`;
    }
    if (effort) {
      patch.reasoningEffort = effort;
    }
    try {
      const res = await api.saveAiSettings(patch);
      if (res?.settings) setAiSettings(res.settings);
      if (res?.piStatus) setPiStatus(res.piStatus);
    } catch (err) {
      notify(err.message, 'error');
    }
  }, [aiSettings, notify]);

  // Apply parsed grammar issues automatically into target .tex file and create a new labeled version in History
  const autoApplyGrammarAndVersion = useCallback(async (target, baseContent, parsed) => {
    const issues = parsed?.issues || [];
    let updated = baseContent;
    const appliedIds = [];

    for (const issue of issues) {
      if (issue.original && issue.replacement !== undefined && updated.includes(issue.original)) {
        updated = updated.replace(issue.original, issue.replacement);
        appliedIds.push(issue.id);
      }
    }

    if (appliedIds.length > 0 && updated !== baseContent) {
      // Save pre-scan baseline first if file had unsaved edits so History shows exact Grammar Scan diff
      if (dirtyFilesRef.current[target]) {
        await api.saveFile(projectRef.current, {
          path: target,
          content: baseContent,
          author: userNameRef.current,
          snapshot: true,
          snapshotMessage: `Pre-grammar scan: ${target}`,
          source: 'edit',
        });
      }

      const ts = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      const versionLabel = `Grammar Scan (${appliedIds.length} fixes · ${ts})`;

      setFileContents((prev) => ({ ...prev, [target]: updated }));
      const saveRes = await api.saveFile(projectRef.current, {
        path: target,
        content: updated,
        author: userNameRef.current,
        snapshot: true,
        snapshotMessage: `Grammar Scan auto-fixed ${appliedIds.length} issue(s) in ${target}`,
        source: 'grammar',
      });
      setDirtyFiles((prev) => ({ ...prev, [target]: false }));

      if (saveRes?.commit?.hash) {
        await api.labelVersion(projectRef.current, saveRes.commit.hash, versionLabel).catch(() => {});
      }
      setHistoryRefresh((v) => v + 1);

      setGrammarAutoInfo({
        targetFile: target,
        count: appliedIds.length,
        appliedIds,
        previousContent: baseContent,
        versionLabel,
      });
      notify(`Grammar Scan auto-applied ${appliedIds.length} fix(es) and created a new version of ${target}!`, 'success');
    } else {
      setGrammarAutoInfo({ targetFile: target, count: 0, appliedIds: [], previousContent: baseContent, versionLabel: '' });
      notify(
        issues.length === 0
          ? `Grammar Scan complete: ${target} looks clean!`
          : `Grammar Scan found ${issues.length} suggestion(s).`,
        'success'
      );
    }
  }, [notify]);

  // Whole-.tex Grammar Scan button handler (1-click automatic scan + apply + new version!)
  const handleGrammarScan = async () => {
    const target = activeTexPath || 'main.tex';
    let content = fileContents[target];
    if (content === undefined) {
      const loaded = await api.readFile(project, target);
      content = loaded.content;
      setFileContents((prev) => ({ ...prev, [target]: content }));
    }

    setGrammarOpen(true);
    setGrammarLoading(true);
    setGrammarResult(null);
    setGrammarAutoInfo(null);
    setGrammarHandoff('');

    try {
      const res = await api.scanGrammar(project, {
        openTabs: collectOpenTabs(),
        targetFile: target,
        content,
      });
      if (res.handoff) {
        setGrammarHandoff(res.readyPrompt);
        notify('Grammar scan prompt ready for Gemini Web!', 'info');
      } else {
        setGrammarResult(res.parsed);
        await autoApplyGrammarAndVersion(target, content, res.parsed);
      }
    } catch (err) {
      notify(err.message, 'error');
    } finally {
      setGrammarLoading(false);
    }
  };

  const handleRevertGrammarScan = async () => {
    if (!grammarAutoInfo?.previousContent || !grammarAutoInfo?.targetFile) return;
    const target = grammarAutoInfo.targetFile;
    const prevContent = grammarAutoInfo.previousContent;
    setFileContents((prev) => ({ ...prev, [target]: prevContent }));
    await handleSaveFile(target, prevContent, {
      silent: true,
      snapshotMessage: `Reverted Grammar Scan on ${target}`,
      source: 'edit',
    });
    setGrammarAutoInfo(null);
    notify(`Reverted ${target} to pre-scan version.`, 'info');
  };

  const applySingleGrammarIssue = (issue) => {
    const target = activeTexPath || 'main.tex';
    const current = fileContents[target] ?? '';
    if (!issue.original || !current.includes(issue.original)) {
      notify(`Could not locate exact text for issue on line ${issue.line}.`, 'error');
      return false;
    }
    const updated = current.replace(issue.original, issue.replacement);
    setFileContents((prev) => ({ ...prev, [target]: updated }));
    handleSaveFile(target, updated, {
      silent: true,
      snapshotMessage: `Grammar fix (${issue.category}) on ${target}:L${issue.line}`,
      source: 'grammar',
    });
    notify(`Applied grammar fix on line ${issue.line}.`, 'success');
    return true;
  };

  const applyAllGrammarIssues = (issues) => {
    const target = activeTexPath || 'main.tex';
    let updated = fileContents[target] ?? '';
    let count = 0;
    for (const issue of issues) {
      if (issue.original && updated.includes(issue.original)) {
        updated = updated.replace(issue.original, issue.replacement);
        count += 1;
      }
    }
    if (count > 0) {
      setFileContents((prev) => ({ ...prev, [target]: updated }));
      handleSaveFile(target, updated, {
        snapshotMessage: `Applied ${count} grammar scan fixes to ${target}`,
        source: 'grammar',
      });
      notify(`Applied ${count} grammar fixes to ${target}!`, 'success');
    }
  };

  // File creation & upload
  const handleNewFile = async () => {
    const name = window.prompt('New file path (e.g. sections/discussion.tex):');
    if (!name || !name.trim()) return;
    try {
      await api.createFile(project, { path: name.trim(), type: 'file', content: '% New LaTeX file\n', author: userName });
      await loadProjectData(project);
      openTexFile(name.trim());
    } catch (err) {
      notify(err.message, 'error');
    }
  };

  // Cleanly switch projects: persist old project's tabs/layout, auto-save dirty files, and isolate new project's tabs
  const handleSwitchProject = useCallback(async (nextProjId) => {
    if (!nextProjId || nextProjId === projectRef.current) return;
    const prevProjId = projectRef.current;

    // 1. Save outgoing project's open tabs, dock layout & Edit/Outline mode
    saveProjectWorkspace(prevProjId, {
      layout: layoutRef.current,
      tabsMeta: tabsMetaRef.current,
      focusedPaneId: focusedPaneIdRef.current,
      activeTexPath: activeTexPathRef.current,
      workspaceMode: workspaceModeRef.current,
    });

    // 2. Auto-save any unsaved files in outgoing project before switching
    const dirtyPaths = Object.keys(dirtyFilesRef.current).filter((p) => dirtyFilesRef.current[p]);
    for (const p of dirtyPaths) {
      await handleSaveFile(p, fileContentsRef.current[p], {
        silent: true,
        snapshotMessage: `Auto-saved before switching project: ${p}`,
        source: 'autosave',
      });
    }

    // 3. Reset project-scoped transient state and restore target project's own workspace + Edit/Outline mode
    loadedWorkspaceProjectRef.current = null;
    const nextWs = loadSavedProjectWorkspace(nextProjId);
    setLayout(nextWs.layout);
    setTabsMeta(nextWs.tabsMeta);
    setFocusedPaneId(nextWs.focusedPaneId);
    setActiveTexPath(nextWs.activeTexPath);
    setWorkspaceMode(nextWs.workspaceMode || 'edit');
    setOutlineHistorySignal(0);
    setFileContents({});
    setDirtyFiles({});
    setCompileState(null);
    setLiveLog('');
    setAiAttachments([]);
    setActiveParagraph(null);
    setPdfJumpTarget(null);
    setJumpTarget(null);
    setGrammarOpen(false);
    setGrammarResult(null);
    setGrammarAutoInfo(null);
    setGrammarHandoff('');
    setRefDownloadProgress(null);
    setRefLabelProgress(null);
    setAdaptationSummary(null);
    setProjectMeta({ conference: '', outlinedOnce: true });
    setConferenceCorpus(null);
    recentRefViewsRef.current = [];
    emittedPostEditRef.current.clear();
    setReferences({ citations: [], pdfs: [], missingBibKeys: [], refDirRelative: `reference-pdfs/${nextProjId}` });
    setPdfRefreshVersion((v) => v + 1);
    setHistoryRefresh((v) => v + 1);
    setProject(nextProjId);
  }, [handleSaveFile]);

  // Discard all unsaved Organize Mode edits and return cleanly to Edit Mode
  const handleConfirmDiscardOutline = useCallback(async () => {
    setDiscardingOutline(true);
    try {
      await api.discardOutlineDraft(projectRef.current);
      setDiscardOutlineConfirmOpen(false);
      setWorkspaceMode('edit');
      notify('Discarded unsaved Organize Mode changes and returned to Edit Mode.', 'info');
    } catch (err) {
      notify(err.message, 'error');
    } finally {
      setDiscardingOutline(false);
    }
  }, [notify]);

  const handleNewProject = () => {
    setNewProjectOpen(true);
  };

  const handleProjectCreated = async (createdProj, corpusStatus) => {
    if (!createdProj?.id) return;
    await handleSwitchProject(createdProj.id);
    setProjectMeta({ conference: createdProj.conference || '', outlinedOnce: false });
    if (corpusStatus) setConferenceCorpus(corpusStatus);
    setWorkspaceMode('outline');
    notify(
      `Created "${createdProj.id}" targeting ${createdProj.conference || 'your conference'}. Organize your outline first!`,
      'success'
    );
  };

  const triggerUploadForMissingRef = (cit) => {
    uploadTargetCitRef.current = cit || null;
    fileUploadRef.current?.click();
  };

  const handleUploadFile = async (e) => {
    const file = e.target.files?.[0];
    const targetCit = uploadTargetCitRef.current;
    uploadTargetCitRef.current = null;
    e.target.value = '';
    if (!file) return;

    const isPdf = file.name.toLowerCase().endsWith('.pdf');
    const folder = isPdf ? 'references' : '';
    const extraFields =
      isPdf && targetCit?.key
        ? {
            targetKey: targetCit.key,
            targetTitle: targetCit.title || '',
            targetAuthor: targetCit.author || '',
            targetYear: targetCit.year || '',
          }
        : {};

    try {
      if (extraFields.targetKey) {
        setVerifyingUploadKey(extraFields.targetKey);
        notify(`Verifying "${file.name}" against ${extraFields.targetKey} with Gemini Neon (Low)...`, 'info');
      }

      let res = await api.uploadFile(project, file, folder, extraFields);

      if (res?.mismatch && extraFields.targetKey) {
        const v = res.verification || {};
        const okAnyway = window.confirm(
          `Gemini Neon (Low) detected a possible mismatch!\n\n` +
            `Expected: "${targetCit.title}" (${targetCit.key})\n` +
            `Uploaded PDF looks like: "${v.detectedTitle || file.name}"${v.detectedAuthors ? ` by ${v.detectedAuthors}` : ''}\n` +
            `${v.reason ? `Reason: ${v.reason}\n` : ''}\n` +
            `Do you still want to integrate this PDF for ${targetCit.key} anyway?`
        );
        if (!okAnyway) {
          notify(`Upload canceled — "${file.name}" did not match ${targetCit.key}.`, 'info');
          return;
        }
        res = await api.uploadFile(project, file, folder, { ...extraFields, forceLink: 'true' });
      }

      if (res?.references) {
        setReferences(res.references);
      } else {
        await loadProjectData(project);
      }

      if (extraFields.targetKey && res?.ok) {
        const verifiedTag = res.verification && !res.verification.skipped ? ' (verified by Gemini Neon Low)' : '';
        notify(`Integrated "${res.filename}" into ${extraFields.targetKey}${verifiedTag}!`, 'success');
      } else {
        notify(`Uploaded ${res.path}`, 'success');
      }

      if (isPdf && res?.path) {
        openRefPdf(res.path, targetCit?.title || file.name, { citationKey: extraFields.targetKey || '' });
      }
    } catch (err) {
      notify(err.message, 'error');
    } finally {
      setVerifyingUploadKey(null);
    }
  };

  const handleDeleteFile = async (relPath) => {
    if (!window.confirm(`Delete "${relPath}"?`)) return;
    await api.deleteFile(project, relPath);
    setLayout((prev) => removeTabFromLayout(prev, `tex:${relPath}`));
    setLayout((prev) => removeTabFromLayout(prev, `ref-pdf:${relPath}`));
    loadProjectData(project);
  };

  const handleJumpToError = useCallback(async (file, line) => {
    const cleanFile = String(file || '').replace(/\\/g, '/').replace(/^\.\//, '');
    await openTexFile(cleanFile);
    setJumpTarget({ file: cleanFile, line, ts: Date.now() });
  }, [openTexFile]);

  // SyncTeX Inverse Jump: double-click (with Snip OFF) or Ctrl+Click Compiled PDF -> exact .tex line
  const handleSynctexInverse = useCallback(async ({ page, x, y, clickedText = '' }) => {
    try {
      const res = await api.synctexEdit(projectRef.current, { pdfFile: 'main.pdf', page, x, y, clickedText });
      if (res?.file && res?.line) {
        const cleanFile = String(res.file).replace(/\\/g, '/').replace(/^\.\//, '');
        setWorkspaceMode('edit');
        await openTexFile(cleanFile);
        setJumpTarget({ file: cleanFile, line: res.line, ts: Date.now() });
        const suffix = res.method === 'text-fallback' ? ' (text match)' : '';
        notify(`Jumped to ${cleanFile}:L${res.line}${suffix}`, 'info');
      }
    } catch (err) {
      notify(err.message, 'info');
    }
  }, [openTexFile, notify]);

  // Forward Jump (.tex cursor/selection content -> exact page & highlight in Compiled PDF, like Overleaf)
  const handleLocateInPdf = useCallback(async (arg1, arg2) => {
    const payload =
      typeof arg1 === 'object' && arg1 !== null
        ? arg1
        : { texFile: arg1 || 'main.tex', line: arg2 || 1, column: 1, texText: '', paragraphText: '', silent: false };
    const { texFile = 'main.tex', line = 1, column = 1, texText = '', paragraphText = '', silent = false } = payload;

    try {
      const res = await api.synctexView(projectRef.current, {
        texFile,
        line,
        column,
        pdfFile: 'main.pdf',
        texText,
        paragraphText,
      });
      if (res?.page) {
        openSystemTab('compiled-pdf', 'pane-pdf');
        setPdfJumpTarget({
          pdfPath: 'main.pdf',
          pageNumber: res.page,
          synctexBox: res.box || null,
          highlightText: res.highlightText || '',
          preferTextHighlight: Boolean(res.highlightText && !res.box),
          section: `${texFile}:L${line}`,
          ts: Date.now(),
        });
      }
    } catch (err) {
      if (!silent) notify(err.message, 'info');
    }
  }, [notify]);

  const handleRefDwell = useCallback(
    (pdfPath) => {
      const shortName = String(pdfPath || '').replace(/^ref:/i, '').split('/').pop();
      if (!shortName) return;
      recordRecentRefView({
        pdfName: shortName,
        title: shortName,
        sectionTitle: activeParagraphRef.current?.sectionTitle || '',
      });
      emitPassiveSignals([
        {
          type: 'pdf_dwell',
          pdfName: shortName,
          role: activeParagraphRef.current?.sectionTitle || '',
        },
      ]);
    },
    [emitPassiveSignals, recordRecentRefView]
  );

  const handleAddAiSnip = useCallback(
    (snip, opts = {}) => {
      setAiAttachments((prev) => [...prev.slice(-5), snip]);
      if (opts.openChat) {
        openSystemTab('ai-chat', 'pane-compile');
      }

      // Passive signal: +AI Snip (from Ref Snippets card OR rectangle snip in a Reference PDF tab)
      const isRefSnip =
        snip?.isRefPdf === true ||
        String(snip?.pdfPath || '').startsWith('ref:') ||
        (snip?.pdfName && String(snip.pdfName).toLowerCase() !== 'main.pdf');
      if (isRefSnip && snip?.pdfName) {
        const shortName = String(snip.pdfName).replace(/^ref:/i, '').split('/').pop();
        recordRecentRefView({
          pdfName: shortName,
          title: snip.label || shortName,
          chunkId: snip.chunkId || null,
          sectionTitle: activeParagraphRef.current?.sectionTitle || '',
          features: snip.features || null,
        });
        emitPassiveSignals([
          {
            type: 'pdf_snip',
            pdfName: shortName,
            role: activeParagraphRef.current?.sectionTitle || '',
            chunkId: snip.chunkId || null,
            features: snip.features || null,
          },
        ]);
      }

      notify(`Added "${snip.label}" snip to Gemini AI input (Chat & Highlight Editor).`, 'success');
    },
    [emitPassiveSignals, notify, recordRecentRefView]
  );

  const handleRemoveAttachment = useCallback((id) => {
    setAiAttachments((prev) => prev.filter((a) => a.id !== id));
  }, []);

  const handleClearAttachments = useCallback(() => {
    setAiAttachments([]);
  }, []);

  const handleFetchMissingRef = useCallback(
    (cit) => {
      setSidebarOpen(true);
      setSidebarTab('refs');
      if (cit?.missingFromBib) {
        setAddPaperQuery(cit.key);
        notify(`"${cit.key}" is cited in your .tex file but missing from .bib. Use Add Paper to .bib + PDF in the sidebar.`, 'info');
      } else if (cit?.key) {
        handleDownloadAllRefs({ keys: [cit.key], force: true });
      }
    },
    [handleDownloadAllRefs, notify]
  );

  const missingCitations = useMemo(
    () => (references.citations || []).filter((c) => !c.pdfPath),
    [references.citations]
  );
  const downloadedCitations = useMemo(
    () => (references.citations || []).filter((c) => Boolean(c.pdfPath)),
    [references.citations]
  );
  const missingBibKeys = useMemo(
    () => references.missingBibKeys || [],
    [references.missingBibKeys]
  );
  const unlinkedRefPdfs = useMemo(
    () => (references.pdfs || []).filter((p) => !p.linkedCitation),
    [references.pdfs]
  );
  const totalMissingRefs = missingCitations.length + missingBibKeys.length;

  // Build tabsMap with live dirty flags for DockWorkspace
  const tabsMapWithDirty = useMemo(() => {
    const out = {};
    for (const [id, meta] of Object.entries(tabsMeta)) {
      out[id] = {
        ...meta,
        dirty: meta.path ? Boolean(dirtyFiles[meta.path]) : false,
      };
    }
    return out;
  }, [tabsMeta, dirtyFiles]);

  const renderTabContent = (tab) => {
    if (tab.type === 'tex' || tab.type === 'bib') {
      return (
        <TexEditorTab
          key={`${project}:${tab.path}`}
          project={project}
          tab={tab}
          content={fileContents[tab.path] ?? ''}
          dirty={Boolean(dirtyFiles[tab.path])}
          compileErrors={compileState?.errors || []}
          references={references}
          jumpTarget={jumpTarget}
          onClearJump={() => setJumpTarget(null)}
          onChange={handleEditorChange}
          onSave={handleSaveFile}
          onCompile={handleCompile}
          onCloseTab={handleCloseTab}
          onOpenRefPdf={openRefPdf}
          onFetchMissingRef={handleFetchMissingRef}
          onOpenRefSnippets={() => openSystemTab('ref-snippets', 'pane-pdf')}
          onActiveParagraphChange={setActiveParagraph}
          onLocateInPdf={handleLocateInPdf}
          onOpenAiSettings={() => setAiSettingsOpen(true)}
          aiSettings={aiSettings}
          aiAttachments={aiAttachments}
          onRemoveAttachment={handleRemoveAttachment}
          onClearAttachments={handleClearAttachments}
          onUpdateModelEffort={handleUpdateModelEffort}
          collectOpenTabs={collectOpenTabs}
          onNotify={notify}
          onCursorLineChange={(filePath, lineNum) => {
            if (wsRef.current?.readyState === 1) {
              wsRef.current.send(
                JSON.stringify({ type: 'presence-update', activeFile: filePath, cursorLine: lineNum })
              );
            }
          }}
        />
      );
    }

    if (tab.type === 'compiled-pdf') {
      return (
        <PdfTab
          key={`${project}:compiled-pdf`}
          project={project}
          pdfPath="main.pdf"
          isCompiledOutput
          refreshVersion={pdfRefreshVersion}
          pdfJumpTarget={pdfJumpTarget}
          onCompile={handleCompile}
          onAddAiSnip={handleAddAiSnip}
          onSynctexClick={handleSynctexInverse}
        />
      );
    }

    if (tab.type === 'ref-snippets') {
      return (
        <RefSnippetsTab
          key={`${project}:ref-snippets`}
          project={project}
          activeParagraph={activeParagraph}
          references={references}
          labelProgress={refLabelProgress}
          adaptationSummary={adaptationSummary}
          onOpenRefPdf={openRefPdf}
          onAddAiSnip={handleAddAiSnip}
          onPassiveSignals={emitPassiveSignals}
          onResetAdaptation={handleResetAdaptation}
          onNotify={notify}
        />
      );
    }

    if (tab.type === 'ref-pdf') {
      return (
        <PdfTab
          key={`${project}:${tab.path}`}
          project={project}
          pdfPath={tab.path}
          isCompiledOutput={false}
          refreshVersion={1}
          pdfJumpTarget={pdfJumpTarget}
          onAddAiSnip={handleAddAiSnip}
          onRefDwell={handleRefDwell}
        />
      );
    }

    if (tab.type === 'compile') {
      return (
        <CompileTab
          key={`${project}:compile`}
          project={project}
          toolchain={toolchain}
          compileState={compileState}
          compiling={compiling}
          liveLog={liveLog}
          engine={engine}
          setEngine={setEngine}
          autoInstallPackages={autoInstallPackages}
          setAutoInstallPackages={setAutoInstallPackages}
          onCompile={handleCompile}
          onJumpToError={handleJumpToError}
          collectOpenTabs={collectOpenTabs}
          onApplyAiPatches={handleApplyAiPatches}
          onNotify={notify}
        />
      );
    }

    if (tab.type === 'history') {
      return (
        <HistoryTab
          key={`${project}:history`}
          project={project}
          refreshTrigger={historyRefresh}
          authorName={userName}
          onRestored={async () => {
            // Reload open text files from disk after restore
            const reloaded = {};
            for (const p of Object.keys(fileContents)) {
              try {
                const f = await api.readFile(project, p);
                reloaded[p] = f.content;
              } catch {
                // ignore
              }
            }
            setFileContents((prev) => ({ ...prev, ...reloaded }));
            setDirtyFiles({});
            loadProjectData(project);
          }}
          onNotify={notify}
        />
      );
    }

    if (tab.type === 'ai-chat') {
      return (
        <AiChatTab
          key={`${project}:ai-chat`}
          project={project}
          openTabsSummary={openTabsSummary}
          aiSettings={aiSettings}
          aiAttachments={aiAttachments}
          onRemoveAttachment={handleRemoveAttachment}
          onClearAttachments={handleClearAttachments}
          onUpdateModelEffort={handleUpdateModelEffort}
          collectOpenTabs={collectOpenTabs}
          onNotify={notify}
        />
      );
    }

    return null;
  };

  return (
    <div className="app-shell">
      {/* Top Action Bar */}
      <header className="topbar">
        <div className="topbar-left">
          {workspaceMode !== 'outline' && (
            <button
              type="button"
              className="btn btn-ghost btn-icon"
              title="Toggle Sidebar"
              onClick={() => setSidebarOpen((v) => !v)}
            >
              {sidebarOpen ? <PanelLeftClose size={16} /> : <PanelLeftOpen size={16} />}
            </button>
          )}

          <div className="brand">
            <div className="brand-mark">TeX</div>
            <h1 className="brand-title">TexFlow Studio</h1>
          </div>

          <select
            className="project-select"
            value={project}
            onChange={(e) => handleSwitchProject(e.target.value)}
            title="Switch local LaTeX project"
          >
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>

          <button type="button" className="btn btn-ghost btn-icon" title="New project" onClick={handleNewProject}>
            <FolderPlus size={14} />
          </button>

          <button
            type="button"
            className="btn btn-ghost btn-icon"
            style={{ opacity: 0.45 }}
            title={`Target Conference (${projectMeta?.conference || 'Not set'}) — click to change`}
            onClick={() => setConfSettingsOpen(true)}
          >
            <Settings size={13} />
          </button>
        </div>

        <div className="topbar-center">
          <button
            id="btn-outline-mode"
            type="button"
            className={`btn ${workspaceMode === 'outline' ? 'btn-soft' : ''}`}
            onClick={() => {
              if (workspaceMode === 'outline') setDiscardOutlineConfirmOpen(true);
              else enterOutlineMode();
            }}
            title={
              workspaceMode === 'outline'
                ? 'Discard unsaved Organize Mode changes and return to Edit Mode'
                : 'Enter Outline / Organize Mode (auto-compiles PDF first)'
            }
          >
            <Layers size={14} style={{ color: 'var(--accent)' }} />
            {workspaceMode === 'outline' ? 'Edit Mode' : 'Outline'}
          </button>

          {workspaceMode !== 'outline' && (
            <>
              <button
                id="btn-compile-main"
                type="button"
                className="btn btn-primary"
                disabled={compiling}
                onClick={handleCompile}
                title="Compile LaTeX project in one press (Ctrl+Enter)"
              >
                {compiling ? <Loader2 size={14} className="spin" /> : <Play size={14} />}
                {compiling ? 'Compiling...' : 'Compile'}
                <span className="kbd-hint">Ctrl+↵</span>
              </button>

              <button
                id="btn-grammar-scan"
                type="button"
                className="btn"
                onClick={handleGrammarScan}
                title={`Run whole-file grammar & academic style scan on ${activeTexPath}`}
              >
                <SpellCheck size={14} style={{ color: 'var(--accent)' }} />
                Grammar Scan
              </button>
            </>
          )}

          <button
            id="btn-history"
            type="button"
            className="btn"
            onClick={() => {
              if (workspaceMode === 'outline') {
                setOutlineHistorySignal((v) => v + 1);
              } else {
                openSystemTab('history', 'pane-pdf');
              }
            }}
            title="Open Overleaf-style Version History & Diff Viewer"
          >
            <History size={14} />
            History
          </button>

          {workspaceMode !== 'outline' && (
            <>
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => openSystemTab('compile', 'pane-compile')}
                title="Focus Compile & AI Fix Tab"
              >
                <Terminal size={13} />
              </button>

              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => openSystemTab('compiled-pdf', 'pane-pdf')}
                title="Focus Compiled PDF Tab"
              >
                <FileText size={13} />
              </button>

              <button
                id="btn-open-chat"
                type="button"
                className="btn"
                onClick={() => openSystemTab('ai-chat', 'pane-compile')}
                title="Open / Focus Gemini Chat Tab"
              >
                <MessageSquare size={13} style={{ color: 'var(--accent)' }} />
                Chat
              </button>
            </>
          )}
        </div>

        <div className="topbar-right">
          <button
            id="btn-git-sync"
            type="button"
            className="btn"
            onClick={() => setGitSyncOpen(true)}
            title="GitHub-style Branch & Pull Request Sync (each collaborator works on their own branch and opens PRs to main)"
          >
            <GitBranch size={13} style={{ color: 'var(--accent)' }} />
            <span className="mono" style={{ fontSize: 11.5 }}>
              {gitSyncStatus?.currentBranch || 'main'}
            </span>
            {(gitSyncStatus?.pullRequests || []).filter((p) => p.state === 'open').length > 0 && (
              <span className="badge badge-accent" style={{ fontSize: 10, padding: '0 5px', lineHeight: '15px' }}>
                {(gitSyncStatus?.pullRequests || []).filter((p) => p.state === 'open').length} PR
              </span>
            )}
          </button>

          <a
            id="btn-export-zip"
            className="btn"
            href={api.exportZipUrl(project, false)}
            download={`${project}.zip`}
            style={{ textDecoration: 'none' }}
            title="Export whole LaTeX project as ZIP archive (reference PDFs are excluded)"
          >
            <Download size={13} /> Export ZIP
          </a>

          <select
            className="project-select mono"
            style={{ height: 28, fontSize: 11.5, padding: '0 6px' }}
            title="Gemini Model"
            value={
              aiSettings?.provider === 'gemini-api'
                ? aiSettings?.apiModel || 'gemini-helium'
                : (aiSettings?.piModel || 'gemini-app/gemini-neon').replace(/^gemini-app\//, '')
            }
            onChange={(e) => handleUpdateModelEffort({ model: e.target.value })}
          >
            {aiSettings?.provider === 'gemini-api' ? (
              <>
                <option value="gemini-helium">Helium</option>
                <option value="gemini-4-neon">4-Neon</option>
                <option value="gemini-4-carbon">4-Carbon</option>
              </>
            ) : (
              <>
                <option value="gemini-neon">Neon</option>
                <option value="gemini-helium">Helium</option>
                <option value="gemini-carbon">Carbon</option>
                <option value="gemini-auto">Auto</option>
              </>
            )}
          </select>

          <select
            className="project-select mono"
            style={{ height: 28, fontSize: 11.5, padding: '0 6px' }}
            title="Gemini Thinking Effort"
            value={aiSettings?.reasoningEffort || 'medium'}
            disabled={
              aiSettings?.provider !== 'gemini-api' &&
              (aiSettings?.piModel || '').replace(/^gemini-app\//, '') === 'gemini-auto'
            }
            onChange={(e) => handleUpdateModelEffort({ effort: e.target.value })}
          >
            <option value="none">Off</option>
            <option value="minimal">Min</option>
            <option value="low">Low</option>
            <option value="medium">Med</option>
            <option value="high">High</option>
          </select>

          <button
            id="btn-ai-settings"
            type="button"
            className="btn btn-soft"
            onClick={() => setAiSettingsOpen(true)}
            title="Configure Gemini Web Direct (Pi + pi-gemini-app), Official Gemini API, or Manual Web Handoff"
          >
            <Sparkles size={13} />
            {aiSettings?.provider === 'pi-gemini-app'
              ? piStatus?.authenticated
                ? 'Gemini Direct'
                : 'Gemini (Sign In)'
              : aiSettings?.provider === 'gemini-api'
                ? 'Gemini API'
                : 'Gemini Web'}
          </button>

          <button
            type="button"
            className="btn btn-ghost btn-icon"
            title="Switch light/dark theme"
            onClick={() => setTheme((t) => (t === 'light' ? 'dark' : 'light'))}
          >
            {theme === 'light' ? <Moon size={15} /> : <Sun size={15} />}
          </button>
        </div>
      </header>

      {/* Main Studio Body */}
      <div className="workspace-body">
        {/* Left Explorer & One-Click Reference PDFs Sidebar (hidden in Outline Mode for full-width organizing canvas) */}
        {workspaceMode !== 'outline' && (
        <aside className={`sidebar ${sidebarOpen ? '' : 'collapsed'}`}>
          <div className="sidebar-tabs">
            <button
              type="button"
              className={`sidebar-tab-btn ${sidebarTab === 'files' ? 'active' : ''}`}
              onClick={() => setSidebarTab('files')}
            >
              <FolderOpen size={12} /> Files
            </button>
            <button
              type="button"
              className={`sidebar-tab-btn ${sidebarTab === 'refs' ? 'active' : ''}`}
              onClick={() => setSidebarTab('refs')}
              title={
                totalMissingRefs > 0
                  ? `${references.pdfs?.length || 0} downloaded · ${totalMissingRefs} missing reference PDF(s)`
                  : `${references.pdfs?.length || 0} reference PDF(s)`
              }
            >
              <BookOpen size={12} /> Ref PDFs ({references.pdfs?.length || 0})
              {totalMissingRefs > 0 && (
                <span
                  className="badge badge-warning"
                  style={{ fontSize: 9.5, padding: '0 5px', marginLeft: 3, lineHeight: '15px' }}
                >
                  {totalMissingRefs} missing
                </span>
              )}
            </button>
          </div>

          <div className="sidebar-content">
            {sidebarTab === 'files' ? (
              <>
                <div className="sidebar-section-header">
                  <span>Project Files</span>
                  <div style={{ display: 'flex', gap: 3 }}>
                    <button type="button" className="tab-close-btn" title="New file" onClick={handleNewFile}>
                      <FilePlus size={13} />
                    </button>
                    <button
                      type="button"
                      className="tab-close-btn"
                      title="Upload .tex, image, or reference .pdf"
                      onClick={() => fileUploadRef.current?.click()}
                    >
                      <Upload size={13} />
                    </button>
                  </div>
                </div>
                {tree.map((node) => (
                  <FileTreeNode
                    key={node.path}
                    node={node}
                    project={project}
                    activePath={activeTexPath}
                    onOpenFile={openTexFile}
                    onOpenPdf={openRefPdf}
                    onDelete={handleDeleteFile}
                  />
                ))}
              </>
            ) : (
              <>
                <div className="sidebar-section-header">
                  <span>Reference Papers</span>
                  <div style={{ display: 'flex', gap: 4 }}>
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      style={{ height: 22, padding: '0 6px', fontSize: 10.5 }}
                      disabled={refDownloading}
                      title="Automatically search arXiv, OpenAlex, Unpaywall & Semantic Scholar and download all missing reference PDFs"
                      onClick={() => handleDownloadAllRefs({ force: false })}
                    >
                      {refDownloading ? <Loader2 size={10} className="spin" /> : <Download size={10} />}
                      {refDownloading ? 'Fetching...' : 'Auto-Fetch All'}
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      style={{ height: 22, padding: '0 6px', fontSize: 10.5 }}
                      onClick={() => fileUploadRef.current?.click()}
                    >
                      <Upload size={10} /> Add
                    </button>
                  </div>
                </div>

                <div
                  className="ref-card"
                  style={{ padding: 7, marginBottom: 8, background: 'var(--bg-surface)' }}
                >
                  <div style={{ fontSize: 11, fontWeight: 700, marginBottom: 5 }}>
                    Add Paper to .bib + PDF
                  </div>
                  <div style={{ display: 'flex', gap: 4 }}>
                    <input
                      className="input"
                      style={{ height: 26, fontSize: 11.5, padding: '0 7px' }}
                      placeholder="Title, arXiv ID, or DOI..."
                      value={addPaperQuery}
                      disabled={addingPaper}
                      onChange={(e) => setAddPaperQuery(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') handleAddPaper();
                      }}
                    />
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      style={{ height: 26, padding: '0 8px', flexShrink: 0 }}
                      disabled={addingPaper || !addPaperQuery.trim()}
                      onClick={handleAddPaper}
                    >
                      {addingPaper ? <Loader2 size={11} className="spin" /> : 'Add'}
                    </button>
                  </div>
                </div>

                <div
                  className="info-banner"
                  style={{ fontSize: 10.5, padding: '6px 8px', marginBottom: 8, lineHeight: 1.35 }}
                >
                  <strong>Separate folder:</strong>{' '}
                  <code className="mono">{references.refDirRelative || `reference-pdfs/${project}`}</code>
                  <br />
                  Automatically excluded when you click <strong>Export ZIP</strong>.
                </div>

                {refDownloading && refDownloadProgress && (
                  <div className="info-banner" style={{ fontSize: 11, padding: '6px 8px', marginBottom: 8 }}>
                    <Loader2 size={11} className="spin" style={{ verticalAlign: 'middle', marginRight: 5 }} />
                    Downloading ({refDownloadProgress.completed || 0}/{refDownloadProgress.total || 0})
                    {refDownloadProgress.currentKey ? `: ${refDownloadProgress.currentKey}` : '...'}
                  </div>
                )}

                {totalMissingRefs > 0 ? (
                  <div
                    className="warning-banner"
                    style={{ padding: '7px 8px', marginBottom: 8, fontSize: 11 }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, marginBottom: 5 }}>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontWeight: 700 }}>
                        <AlertTriangle size={12} />
                        Missing Ref PDFs ({totalMissingRefs})
                      </span>
                      {missingCitations.length > 0 && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          style={{ height: 20, padding: '0 6px', fontSize: 10 }}
                          disabled={refDownloading}
                          onClick={() =>
                            handleDownloadAllRefs({
                              keys: missingCitations.map((c) => c.key),
                              force: true,
                            })
                          }
                        >
                          <Download size={10} /> Retry Missing
                        </button>
                      )}
                    </div>

                    {missingCitations.map((cit) => (
                      <div
                        key={`missing-${cit.key}`}
                        className="ref-card"
                        style={{
                          marginBottom: 6,
                          borderColor: 'var(--warning, #d97706)',
                          background: 'var(--bg-surface)',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 4, marginBottom: 3 }}>
                          <span className="badge badge-warning" style={{ fontSize: 9.5 }}>
                            Missing PDF
                          </span>
                          <span className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                            {cit.key}
                            {cit.year ? ` · ${cit.year}` : ''}
                          </span>
                        </div>
                        <div className="ref-title" style={{ marginBottom: 5 }}>{cit.title}</div>
                        <div style={{ display: 'flex', gap: 4 }}>
                          <button
                            type="button"
                            className="btn btn-sm btn-primary"
                            style={{ flex: 1, height: 22, fontSize: 10.5 }}
                            disabled={refDownloading}
                            onClick={() => handleDownloadAllRefs({ keys: [cit.key], force: true })}
                          >
                            <Download size={10} /> Fetch PDF
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm"
                            style={{ height: 22, fontSize: 10.5, padding: '0 7px' }}
                            disabled={verifyingUploadKey === cit.key}
                            title={`Upload local PDF for ${cit.key} — verified by Gemini Neon (Low) and linked automatically`}
                            onClick={() => triggerUploadForMissingRef(cit)}
                          >
                            {verifyingUploadKey === cit.key ? (
                              <Loader2 size={10} className="spin" />
                            ) : (
                              <Upload size={10} />
                            )}
                            {verifyingUploadKey === cit.key ? 'Checking...' : 'Upload'}
                          </button>
                        </div>
                      </div>
                    ))}

                    {missingBibKeys.map((key) => (
                      <div
                        key={`missing-bib-${key}`}
                        className="ref-card"
                        style={{
                          marginBottom: 6,
                          borderColor: 'var(--danger, #dc2626)',
                          background: 'var(--bg-surface)',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 4, marginBottom: 4 }}>
                          <span className="badge badge-danger" style={{ fontSize: 9.5 }}>
                            Not in .bib
                          </span>
                          <span className="mono" style={{ fontSize: 10.5, fontWeight: 600 }}>
                            \cite{'{'}{key}{'}'}
                          </span>
                        </div>
                        <button
                          type="button"
                          className="btn btn-sm"
                          style={{ width: '100%', height: 22, fontSize: 10.5 }}
                          onClick={() => setAddPaperQuery(key)}
                        >
                          Search & Add to .bib + PDF
                        </button>
                      </div>
                    ))}
                  </div>
                ) : (references.citations || []).length > 0 ? (
                  <div
                    className="badge badge-success"
                    style={{ display: 'block', textAlign: 'center', padding: '4px 8px', marginBottom: 8, fontSize: 10.5 }}
                  >
                    All {references.citations.length} cited reference PDFs downloaded
                  </div>
                ) : null}

                {downloadedCitations.map((cit) => (
                  <div key={cit.key} className="ref-card">
                    <div className="ref-title">{cit.title}</div>
                    <div className="ref-meta" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 4 }}>
                      <span>
                        <span className="mono">{cit.key}</span>
                        {cit.year ? ` · ${cit.year}` : ''}
                        {cit.arxivId ? ` · arXiv:${cit.arxivId}` : ''}
                      </span>
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost mono"
                        style={{ height: 18, padding: '0 4px', fontSize: 10 }}
                        title={`Copy \\cite{${cit.key}}`}
                        onClick={() => {
                          navigator.clipboard.writeText(`\\cite{${cit.key}}`);
                          notify(`Copied \\cite{${cit.key}}`, 'info');
                        }}
                      >
                        \cite
                      </button>
                    </div>
                    {adaptationSummary?.pdfSummaries?.[cit.pdfName]?.positiveUses > 0 && (
                      <div style={{ fontSize: 10, color: 'var(--accent)', marginBottom: 4 }}>
                        Adapted {adaptationSummary.pdfSummaries[cit.pdfName].positiveUses}×
                        {adaptationSummary.pdfSummaries[cit.pdfName].topRoles?.length
                          ? ` · ${adaptationSummary.pdfSummaries[cit.pdfName].topRoles.join(', ')}`
                          : ''}
                      </div>
                    )}
                    <div style={{ display: 'flex', gap: 4 }}>
                      <button
                        type="button"
                        className="btn btn-sm btn-soft"
                        style={{ flex: 1 }}
                        onClick={() => openRefPdf(cit.pdfPath, cit.title, { citationKey: cit.key })}
                      >
                        <BookOpen size={11} /> Open PDF Tab
                      </button>
                      <a
                        className="btn btn-sm btn-ghost btn-icon"
                        href={api.downloadFileUrl(project, cit.pdfPath)}
                        download={cit.pdfName || `${cit.key}.pdf`}
                        title={`Download ${cit.pdfName || `${cit.key}.pdf`}`}
                        style={{ textDecoration: 'none' }}
                      >
                        <Download size={11} />
                      </a>
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost btn-icon"
                        title={`Remove ${cit.pdfName}`}
                        onClick={() => handleDeleteRefPdf(cit.pdfPath, cit.pdfName || cit.key)}
                      >
                        <Trash2 size={11} />
                      </button>
                    </div>
                  </div>
                ))}

                {unlinkedRefPdfs.map((p) => (
                  <div key={p.path} className="ref-card">
                    <div className="ref-title mono">{p.name}</div>
                    <div style={{ display: 'flex', gap: 4 }}>
                      <button
                        type="button"
                        className="btn btn-sm btn-soft"
                        style={{ flex: 1 }}
                        onClick={() => openRefPdf(p.path, p.name)}
                      >
                        <BookOpen size={11} /> Open PDF Tab
                      </button>
                      <a
                        className="btn btn-sm btn-ghost btn-icon"
                        href={api.downloadFileUrl(project, p.path)}
                        download={p.name}
                        title={`Download ${p.name}`}
                        style={{ textDecoration: 'none' }}
                      >
                        <Download size={11} />
                      </a>
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost btn-icon"
                        title={`Remove ${p.name}`}
                        onClick={() => handleDeleteRefPdf(p.path, p.name)}
                      >
                        <Trash2 size={11} />
                      </button>
                    </div>
                  </div>
                ))}
              </>
            )}
          </div>

          <input
            ref={fileUploadRef}
            type="file"
            style={{ display: 'none' }}
            onChange={handleUploadFile}
          />
        </aside>
        )}

        {/* Main Workspace: Outline / Organize Mode OR Normal Dockable Edit Mode */}
        {workspaceMode === 'outline' ? (
          <OutlineWorkspace
            key={`outline:${project}`}
            project={project}
            projectMeta={projectMeta}
            conferenceCorpus={conferenceCorpus}
            authorName={userName}
            compiling={compiling}
            pdfRefreshVersion={pdfRefreshVersion}
            historyRefresh={historyRefresh}
            openHistorySignal={outlineHistorySignal}
            activeRewriteJob={outlineJobsByProject[project] || null}
            outlineSyncPayload={outlineSyncPayload?.projectId === project ? outlineSyncPayload : null}
            onCompile={handleCompile}
            onAddAiSnip={handleAddAiSnip}
            onSynctexClick={handleSynctexInverse}
            onOpenConferenceSettings={() => setConfSettingsOpen(true)}
            onCancelToEdit={() => setDiscardOutlineConfirmOpen(true)}
            onOutlineRewrittenInPlace={(res) => {
              if (res?.mainFile && res?.texContent !== undefined) {
                setFileContents((prev) => ({ ...prev, [res.mainFile]: res.texContent }));
                setDirtyFiles((prev) => ({ ...prev, [res.mainFile]: false }));
              }
              if (res?.projectMeta) setProjectMeta(res.projectMeta);
              if (res?.compileResult) setCompileState(res.compileResult);
              setPdfRefreshVersion((v) => v + 1);
              setHistoryRefresh((v) => v + 1);
            }}
            onHistoryRestoredInOutline={(res) => {
              if (res?.mainFile && res?.texContent !== undefined) {
                setFileContents((prev) => ({ ...prev, [res.mainFile]: res.texContent }));
                setDirtyFiles((prev) => ({ ...prev, [res.mainFile]: false }));
              }
              setHistoryRefresh((v) => v + 1);
              setTimeout(() => {
                handleCompile({ backgroundForOutline: true });
              }, 120);
            }}
            onFinishedOutline={(res) => {
              if (res?.mainFile && res?.texContent !== undefined) {
                setFileContents((prev) => ({ ...prev, [res.mainFile]: res.texContent }));
                setDirtyFiles((prev) => ({ ...prev, [res.mainFile]: false }));
              }
              if (res?.projectMeta) setProjectMeta(res.projectMeta);
              if (res?.compileResult) setCompileState(res.compileResult);
              setPdfRefreshVersion((v) => v + 1);
              setHistoryRefresh((v) => v + 1);
              setWorkspaceMode('edit');
            }}
            onNotify={notify}
          />
        ) : (
          <DockWorkspace
            layout={layout}
            tabsMap={tabsMapWithDirty}
            focusedPaneId={focusedPaneId}
            onFocusPane={setFocusedPaneId}
            onActivateTab={(tabId, paneId) => {
              setFocusedPaneId(paneId);
              setLayout((prev) => activateTabInLayout(prev, tabId));
              const meta = tabsMeta[tabId];
              if (meta && (meta.type === 'tex' || meta.type === 'bib')) {
                setActiveTexPath(meta.path);
              }
            }}
            onCloseTab={handleCloseTab}
            onDropTab={(draggedTabId, targetPaneId, zone, insertIndex) => {
              setLayout((prev) => dropTabOnPane(prev, draggedTabId, targetPaneId, zone, insertIndex));
            }}
            onSplitTab={(tabId, paneId, dir) => {
              setLayout((prev) => dropTabOnPane(prev, tabId, paneId, dir, null));
            }}
            onResizeSplit={(splitId, ratio) => {
              setLayout((prev) => updateSplitRatio(prev, splitId, ratio));
            }}
            renderTabContent={renderTabContent}
          />
        )}

        {/* Slide-over Whole-.tex Grammar Scan Panel */}
        {grammarOpen && (
          <GrammarPanel
            targetFile={activeTexPath}
            loading={grammarLoading}
            scanResult={grammarResult}
            autoAppliedInfo={grammarAutoInfo}
            handoffPrompt={grammarHandoff}
            onClose={() => setGrammarOpen(false)}
            onRescan={handleGrammarScan}
            onJumpToLine={handleJumpToError}
            onApplyIssue={applySingleGrammarIssue}
            onApplyAllIssues={applyAllGrammarIssues}
            onRevertAutoScan={handleRevertGrammarScan}
            onOpenHistory={() => openSystemTab('history', 'pane-pdf')}
            onLoadHandoffResult={async (parsed) => {
              setGrammarResult(parsed);
              setGrammarHandoff('');
              const target = activeTexPath || 'main.tex';
              await autoApplyGrammarAndVersion(target, fileContents[target] ?? '', parsed);
            }}
            onNotify={notify}
          />
        )}
      </div>

      {/* Modals */}
      <GitSyncModal
        open={gitSyncOpen}
        onClose={() => setGitSyncOpen(false)}
        project={project}
        userName={userName}
        setUserName={setUserName}
        onStatusUpdated={(s) => setGitSyncStatus(s)}
        onFilesChanged={() => {
          loadProjectData(project);
          setHistoryRefresh((v) => v + 1);
          setPdfRefreshVersion((v) => v + 1);
        }}
        onNotify={notify}
      />

      <AiSettingsModal
        open={aiSettingsOpen}
        onClose={() => setAiSettingsOpen(false)}
        onSaved={(s, ps) => {
          setAiSettings(s);
          if (ps) setPiStatus(ps);
        }}
        onNotify={notify}
      />

      <NewProjectModal
        open={newProjectOpen}
        onClose={() => setNewProjectOpen(false)}
        onCreated={handleProjectCreated}
        onNotify={notify}
      />

      <ConferenceSettingsModal
        open={confSettingsOpen}
        onClose={() => setConfSettingsOpen(false)}
        project={project}
        currentConference={projectMeta?.conference || ''}
        conferenceCorpus={conferenceCorpus}
        onUpdated={(meta, corpus) => {
          if (meta) setProjectMeta(meta);
          if (corpus) setConferenceCorpus(corpus);
        }}
        onNotify={notify}
      />

      {discardOutlineConfirmOpen && (
        <div className="modal-backdrop" onClick={() => !discardingOutline && setDiscardOutlineConfirmOpen(false)}>
          <div className="modal-card" style={{ width: 460, maxWidth: '92vw' }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <AlertTriangle size={16} style={{ color: 'var(--warm)' }} />
                <strong>Discard Organize Mode Changes?</strong>
              </div>
            </div>
            <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div style={{ fontSize: 12.5, lineHeight: 1.5, color: 'var(--text-primary)' }}>
                Returning to <strong>Edit Mode</strong> will discard all unsaved changes in Organize Mode (block order,
                Put-Aside moves, added blocks, inline TeX edits, and skip connections) without modifying{' '}
                <code>main.tex</code>.
              </div>
              <div className="info-banner" style={{ fontSize: 11.5 }}>
                Tip: If you want to save your new block order without AI rewrite, click <strong>Order Only</strong>{' '}
                instead.
              </div>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                <button
                  type="button"
                  className="btn"
                  disabled={discardingOutline}
                  onClick={() => setDiscardOutlineConfirmOpen(false)}
                >
                  Stay in Organize Mode
                </button>
                <button
                  type="button"
                  className="btn btn-warm"
                  disabled={discardingOutline}
                  onClick={handleConfirmDiscardOutline}
                >
                  {discardingOutline ? <Loader2 size={13} className="spin" /> : null}
                  Discard & Return to Edit Mode
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Toast Notifications */}
      <div className="toast-stack">
        {toasts.map((t) => (
          <div key={t.id} className={`toast ${t.kind}`}>
            {t.text}
          </div>
        ))}
      </div>
    </div>
  );
}
