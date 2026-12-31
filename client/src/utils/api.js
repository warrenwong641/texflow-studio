async function request(url, options = {}) {
  const res = await fetch(url, {
    headers: options.body instanceof FormData ? undefined : { 'Content-Type': 'application/json' },
    ...options,
  });
  if (!res.ok) {
    let msg = `Request failed (${res.status})`;
    try {
      const data = await res.json();
      if (data?.error) msg = data.error;
    } catch {
      // ignore
    }
    throw new Error(msg);
  }
  return res.json();
}

export const api = {
  health: () => request('/api/health'),
  listProjects: () => request('/api/projects'),
  createProject: (payload) =>
    request('/api/projects', {
      method: 'POST',
      body: JSON.stringify(typeof payload === 'string' ? { name: payload } : payload),
    }),
  listConferences: () => request('/api/conferences'),
  updateProjectConference: (project, conference, force = false) =>
    request('/api/project/conference', {
      method: 'PUT',
      body: JSON.stringify({ project, conference, force }),
    }),
  getConferenceCorpus: (conference) =>
    request(`/api/conference/corpus?conference=${encodeURIComponent(conference || '')}`),
  fetchConferenceCorpus: (conference, force = false) =>
    request('/api/conference/corpus/fetch', {
      method: 'POST',
      body: JSON.stringify({ conference, force }),
    }),
  getOutline: (project, reparse = false) =>
    request(`/api/outline?project=${encodeURIComponent(project)}&reparse=${reparse}`),
  saveOutline: (project, outline) =>
    request('/api/outline', {
      method: 'PUT',
      body: JSON.stringify({ project, outline }),
    }),
  generateOutlineBlock: (project, payload) =>
    request('/api/outline/generate-block', {
      method: 'POST',
      body: JSON.stringify({ project, ...payload }),
    }),
  applyOutline: (project, payload) =>
    request('/api/outline/apply', {
      method: 'POST',
      body: JSON.stringify({ project, ...payload }),
    }),
  restoreOutlineHistory: (project, payload) =>
    request('/api/outline/restore-history', {
      method: 'POST',
      body: JSON.stringify({ project, ...payload }),
    }),
  discardOutlineDraft: (project) =>
    request('/api/outline/discard', {
      method: 'POST',
      body: JSON.stringify({ project }),
    }),

  getFiles: (project) => request(`/api/files?project=${encodeURIComponent(project)}`),
  readFile: (project, filePath) =>
    request(`/api/file?project=${encodeURIComponent(project)}&path=${encodeURIComponent(filePath)}`),
  saveFile: (project, payload) =>
    request('/api/file', { method: 'PUT', body: JSON.stringify({ project, ...payload }) }),
  createFile: (project, payload) =>
    request('/api/file/create', { method: 'POST', body: JSON.stringify({ project, ...payload }) }),
  renameFile: (project, oldPath, newPath) =>
    request('/api/file/rename', { method: 'POST', body: JSON.stringify({ project, oldPath, newPath }) }),
  deleteFile: (project, filePath) =>
    request(`/api/file?project=${encodeURIComponent(project)}&path=${encodeURIComponent(filePath)}`, {
      method: 'DELETE',
    }),
  deleteRefPdf: (project, refPath) =>
    request(`/api/ref-pdf?project=${encodeURIComponent(project)}&path=${encodeURIComponent(refPath)}`, {
      method: 'DELETE',
    }),
  downloadAllRefPdfs: (project, options = {}) =>
    request('/api/refs/download', { method: 'POST', body: JSON.stringify({ project, ...options }) }),
  addPaperToBibAndPdf: (project, query, author = 'Local Author') =>
    request('/api/refs/add-paper', { method: 'POST', body: JSON.stringify({ project, query, author }) }),
  matchParagraphRefs: (project, payload) =>
    request('/api/refs/match-paragraph', { method: 'POST', body: JSON.stringify({ project, ...payload }) }),
  reindexRefs: (project, force = false) =>
    request('/api/refs/reindex', { method: 'POST', body: JSON.stringify({ project, force }) }),
  labelRefChunks: (project, options = {}) =>
    request('/api/refs/label-chunks', { method: 'POST', body: JSON.stringify({ project, ...options }) }),
  getRefLabelStatus: (project) =>
    request(`/api/refs/label-status?project=${encodeURIComponent(project)}`),
  getRefAdaptation: (project) =>
    request(`/api/refs/adaptation?project=${encodeURIComponent(project)}`),
  recordRefPassiveSignals: (project, events) =>
    request('/api/refs/adaptation/signal', {
      method: 'POST',
      body: JSON.stringify({ project, events: Array.isArray(events) ? events : [events] }),
    }),
  resetRefAdaptation: (project) =>
    request('/api/refs/adaptation/reset', {
      method: 'POST',
      body: JSON.stringify({ project }),
    }),
  getRefDownloadStatus: (project) =>
    request(`/api/refs/download-status?project=${encodeURIComponent(project)}`),
  uploadFile: (project, file, folder = '', extraFields = {}) => {
    const fd = new FormData();
    fd.append('file', file);
    fd.append('project', project);
    if (folder) fd.append('folder', folder);
    for (const [k, v] of Object.entries(extraFields || {})) {
      if (v !== undefined && v !== null && v !== '') fd.append(k, String(v));
    }
    return request(`/api/upload?project=${encodeURIComponent(project)}`, { method: 'POST', body: fd });
  },

  pdfUrl: (project, filePath, bust = '') =>
    `/api/pdf?project=${encodeURIComponent(project)}&path=${encodeURIComponent(filePath)}${bust ? `&t=${bust}` : ''}`,
  extractPdfText: (project, filePath) =>
    request(`/api/pdf/text?project=${encodeURIComponent(project)}&path=${encodeURIComponent(filePath)}`),
  exportZipUrl: (project, includeHistory = false) =>
    `/api/export/zip?project=${encodeURIComponent(project)}&includeHistory=${includeHistory}`,

  compile: (project, options) =>
    request('/api/compile', { method: 'POST', body: JSON.stringify({ project, ...options }) }),
  installPackage: (packageFile) =>
    request('/api/compiler/install-package', { method: 'POST', body: JSON.stringify({ packageFile }) }),
  synctexEdit: (project, payload) =>
    request('/api/synctex/edit', { method: 'POST', body: JSON.stringify({ project, ...payload }) }),
  synctexView: (project, payload) =>
    request('/api/synctex/view', { method: 'POST', body: JSON.stringify({ project, ...payload }) }),

  getHistory: (project) => request(`/api/history?project=${encodeURIComponent(project)}`),
  getCommitDiff: (project, hash, compareTo = '') =>
    request(
      `/api/history/${encodeURIComponent(hash)}/diff?project=${encodeURIComponent(project)}${
        compareTo ? `&compareTo=${encodeURIComponent(compareTo)}` : ''
      }`
    ),
  createCheckpoint: (project, payload) =>
    request('/api/history/checkpoint', { method: 'POST', body: JSON.stringify({ project, ...payload }) }),
  labelVersion: (project, hash, label) =>
    request(`/api/history/${encodeURIComponent(hash)}/label`, {
      method: 'POST',
      body: JSON.stringify({ project, label }),
    }),
  restoreVersion: (project, hash, filePath = null, author = 'Local Author') =>
    request(`/api/history/${encodeURIComponent(hash)}/restore`, {
      method: 'POST',
      body: JSON.stringify({ project, filePath, author }),
    }),
  exportHistoryUrl: (project, format = 'json') =>
    `/api/history/export?project=${encodeURIComponent(project)}&format=${encodeURIComponent(format)}`,

  getAiSettings: () => request('/api/ai/settings'),
  saveAiSettings: (patch) => request('/api/ai/settings', { method: 'PUT', body: JSON.stringify(patch) }),
  configurePiBridge: (payload) => request('/api/ai/pi-configure', { method: 'POST', body: JSON.stringify(payload) }),
  startGeminiWebLogin: () => request('/api/ai/gemini-web/login/start', { method: 'POST' }),
  getGeminiWebLoginStatus: () => request('/api/ai/gemini-web/login/status'),
  submitGeminiWebLoginCallback: (callbackUrl) =>
    request('/api/ai/gemini-web/login/callback', { method: 'POST', body: JSON.stringify({ callbackUrl }) }),
  cancelGeminiWebLogin: () => request('/api/ai/gemini-web/login/cancel', { method: 'POST' }),
  getGeminiWebQuota: () => request('/api/ai/gemini-web/quota'),
  getAiSession: (project) =>
    request(`/api/ai/session?project=${encodeURIComponent(project)}`),
  resetAiSession: (project, scope = 'all') =>
    request('/api/ai/session/reset', { method: 'POST', body: JSON.stringify({ project, scope }) }),
  previewContext: (project, openTabs) =>
    request('/api/ai/context-preview', { method: 'POST', body: JSON.stringify({ project, openTabs }) }),
  editHighlightRegion: (project, payload) =>
    request('/api/ai/edit-region', { method: 'POST', body: JSON.stringify({ project, ...payload }) }),
  fixCompileError: (project, payload) =>
    request('/api/ai/fix-compile', { method: 'POST', body: JSON.stringify({ project, ...payload }) }),
  scanGrammar: (project, payload) =>
    request('/api/ai/grammar-scan', { method: 'POST', body: JSON.stringify({ project, ...payload }) }),
  checkIntegrity: (project, payload) =>
    request('/api/ai/check-integrity', { method: 'POST', body: JSON.stringify({ project, ...payload }) }),
  chatWithContext: (project, payload) =>
    request('/api/ai/chat', { method: 'POST', body: JSON.stringify({ project, ...payload }) }),
  parseHandoff: (rawText) =>
    request('/api/ai/parse-handoff', { method: 'POST', body: JSON.stringify({ rawText }) }),

  getCollabInfo: () => request('/api/collab/info'),
  createInvite: (payload) => request('/api/collab/invites', { method: 'POST', body: JSON.stringify(payload) }),
  revokeInvite: (token) => request(`/api/collab/invites/${encodeURIComponent(token)}`, { method: 'DELETE' }),
  startTunnel: () => request('/api/collab/tunnel/start', { method: 'POST' }),
  stopTunnel: () => request('/api/collab/tunnel/stop', { method: 'POST' }),

  getGitSyncStatus: (project) =>
    request(`/api/git/status?project=${encodeURIComponent(project)}`),
  configureGitRemote: (project, payload) =>
    request('/api/git/remote', { method: 'POST', body: JSON.stringify({ project, ...payload }) }),
  switchGitBranch: (project, payload) =>
    request('/api/git/branch', { method: 'POST', body: JSON.stringify({ project, ...payload }) }),
  syncGit: (project, payload) =>
    request('/api/git/sync', { method: 'POST', body: JSON.stringify({ project, ...payload }) }),
  getGitPrDiff: (project, headBranch, baseBranch = 'main') =>
    request(
      `/api/git/pr/diff?project=${encodeURIComponent(project)}&headBranch=${encodeURIComponent(headBranch)}&baseBranch=${encodeURIComponent(baseBranch)}`
    ),
  createGitPr: (project, payload) =>
    request('/api/git/pr', { method: 'POST', body: JSON.stringify({ project, ...payload }) }),
  mergeGitPr: (project, payload) =>
    request('/api/git/pr/merge', { method: 'POST', body: JSON.stringify({ project, ...payload }) }),
  closeGitPr: (project, payload) =>
    request('/api/git/pr/close', { method: 'POST', body: JSON.stringify({ project, ...payload }) }),
};
