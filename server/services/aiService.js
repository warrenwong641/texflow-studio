import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { pathToFileURL } from 'url';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { GoogleGenAI } from '@google/genai';
import { extractPdfText } from './pdfService.js';
import { resolveSafePath, resolveSafeRefPath } from './projectService.js';

const MAX_NATIVE_PDF_BYTES = 19 * 1024 * 1024; // 19 MB per PDF (under pi-gemini-app's 20 MB cap)
const MAX_TOTAL_PDF_BYTES_PER_TURN = 40 * 1024 * 1024; // 40 MB combined per turn for snappy uploads
const PROJECT_SESSION_IDLE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours idle TTL before automatic fresh start

// Persistent per-project Gemini Web chat sessions:
// key = `${projectId}::${scope}` ('main' for Edit Mode & all project tools; 'outline' for Organize Mode)
const projectChatSessions = new Map();

function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function createEmptySession(key, projectId, scope) {
  return {
    key,
    projectId,
    scope,
    conversationId: null,
    continuationBytes: null,
    turnCount: 0,
    createdAt: Date.now(),
    lastUsedAt: Date.now(),
    lastModel: null,
    lastEffort: null,
    modelsUsed: [],
    sentTabs: new Map(), // tabKey -> { hash, type, title, path, chars, sizeBytes, isNativePdf, filename, sentTurn }
    sentExtraBlocks: new Map(), // blockKey -> { hash, label, chars, sentTurn }
    totalCharsSaved: 0,
    totalPdfBytesSaved: 0,
    lastTurnStats: null,
    queue: Promise.resolve(),
  };
}

function clearSessionConversationState(session) {
  session.conversationId = null;
  session.continuationBytes = null;
  session.turnCount = 0;
  session.lastModel = null;
  session.lastEffort = null;
  session.modelsUsed = [];
  session.sentTabs.clear();
  session.sentExtraBlocks.clear();
  session.lastTurnStats = null;
}

function getOrCreateProjectChatSession(projectId, scope = 'main') {
  const safeProject = String(projectId || '').trim();
  const safeScope = String(scope || 'main').trim() || 'main';
  if (!safeProject) return null;
  const key = `${safeProject}::${safeScope}`;
  let session = projectChatSessions.get(key);
  if (!session) {
    session = createEmptySession(key, safeProject, safeScope);
    projectChatSessions.set(key, session);
  } else if (
    session.conversationId &&
    Date.now() - session.lastUsedAt > PROJECT_SESSION_IDLE_TTL_MS
  ) {
    clearSessionConversationState(session);
  }
  return session;
}

function enqueueSessionTurn(session, taskFn) {
  const run = session.queue.then(taskFn, taskFn);
  session.queue = run.catch(() => {});
  return run;
}

function isRecoverableContinuationError(err) {
  const code = String(err?.code || '');
  const msg = String(err?.message || '');
  return (
    code === 'CONTINUATION_STALE_HANDLE' ||
    code === 'NATIVE_PRECONDITION_REQUIRED' ||
    code === 'NATIVE_TURN_FAILED' ||
    code === 'INVALID_NATIVE_RESPONSE' ||
    code === 'NATIVE_RESPONSE_LIMIT' ||
    code === 'UNSUPPORTED_CONTINUATION_MEDIA' ||
    /CONTINUATION_STALE_HANDLE|NATIVE_PRECONDITION_REQUIRED|UNSUPPORTED_CONTINUATION_MEDIA/i.test(msg)
  );
}

function summarizeSessionPublic(session) {
  if (!session || !session.conversationId || !session.continuationBytes) {
    return {
      active: false,
      conversationId: null,
      conversationIdShort: null,
      turnCount: 0,
      lastModel: null,
      lastEffort: null,
      modelsUsed: [],
      cachedTabsCount: 0,
      cachedPdfsCount: 0,
      totalCharsSaved: session?.totalCharsSaved || 0,
      totalPdfBytesSaved: session?.totalPdfBytesSaved || 0,
      lastTurnStats: session?.lastTurnStats || null,
    };
  }
  let cachedPdfsCount = 0;
  let cachedTabsCount = 0;
  for (const v of session.sentTabs.values()) {
    if (v?.isNativePdf) cachedPdfsCount += 1;
    else cachedTabsCount += 1;
  }
  return {
    active: true,
    conversationId: session.conversationId,
    conversationIdShort: String(session.conversationId).slice(0, 14),
    turnCount: session.turnCount,
    lastUsedAt: session.lastUsedAt,
    lastModel: session.lastModel,
    lastEffort: session.lastEffort,
    modelsUsed: [...session.modelsUsed],
    cachedTabsCount,
    cachedPdfsCount,
    cachedExtraBlocks: session.sentExtraBlocks.size,
    totalCharsSaved: session.totalCharsSaved,
    totalPdfBytesSaved: session.totalPdfBytesSaved,
    lastTurnStats: session.lastTurnStats,
  };
}

export function getProjectChatSessionStatus(projectId) {
  const safeProject = String(projectId || '').trim();
  if (!safeProject) {
    return { main: summarizeSessionPublic(null), outline: summarizeSessionPublic(null) };
  }
  return {
    main: summarizeSessionPublic(projectChatSessions.get(`${safeProject}::main`)),
    outline: summarizeSessionPublic(projectChatSessions.get(`${safeProject}::outline`)),
  };
}

export async function resetProjectChatSession(projectId, scope = 'all') {
  const safeProject = String(projectId || '').trim();
  if (!safeProject) return { cleared: [] };
  const scopes = scope === 'all' ? ['main', 'outline'] : [String(scope || 'main')];
  const cleared = [];
  const convIdsToDelete = [];

  for (const sc of scopes) {
    const key = `${safeProject}::${sc}`;
    const sess = projectChatSessions.get(key);
    if (sess) {
      if (sess.conversationId) convIdsToDelete.push(sess.conversationId);
      clearSessionConversationState(sess);
      sess.totalCharsSaved = 0;
      sess.totalPdfBytesSaved = 0;
      cleared.push(sc);
    }
  }

  // Best-effort background cleanup of the old remote Gemini Web conversation(s)
  if (convIdsToDelete.length > 0) {
    (async () => {
      try {
        const mods = await loadPiGeminiModules();
        const settings = loadAiSettings();
        const { cred, env } = await getValidGeminiWebCredential(mods, settings);
        if (cred?.access) {
          for (const cid of convIdsToDelete) {
            await mods.deleteNativeConversation(cred.access, cid, { env }).catch(() => {});
          }
        }
      } catch {
        // non-fatal
      }
    })();
  }

  return { cleared, deletedConversationIds: convIdsToDelete };
}

const execFileAsync = promisify(execFile);
const SETTINGS_PATH = path.resolve(process.cwd(), '.texflow-settings.json');

const VALID_GEMINI_WEB_MODELS = ['gemini-neon', 'gemini-helium', 'gemini-carbon', 'gemini-auto'];
const VALID_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high'];

const DEFAULT_SETTINGS = {
  provider: 'pi-gemini-app', // 'pi-gemini-app' | 'gemini-api' | 'web-handoff'
  apiKey: '',
  apiModel: 'gemini-helium', // gemini-helium | gemini-4-neon | gemini-4-carbon
  piCommand: 'pi',
  piModel: 'gemini-app/gemini-neon',
  reasoningEffort: 'medium', // 'none' | 'minimal' | 'low' | 'medium' | 'high'
  piProxy: '',
  piExtraArgs: '',
};

// In-memory state for active 1-click Google OAuth login via pi-gemini-app
let activeOAuthSession = null;
// Cached dynamically imported pi-gemini-app modules + shared remote blob cache for fast PDF reuse
let cachedPiModules = null;
let sharedPiBlobCache = null;

function getPiAgentDir() {
  if (process.env.PI_CODING_AGENT_DIR && process.env.PI_CODING_AGENT_DIR.trim()) {
    return process.env.PI_CODING_AGENT_DIR.trim();
  }
  return path.join(os.homedir(), '.pi', 'agent');
}

function resolveGlobalNpmRootCandidates() {
  const candidates = [];
  if (process.platform === 'win32') {
    if (process.env.APPDATA) {
      candidates.push(path.join(process.env.APPDATA, 'npm', 'node_modules'));
    }
    candidates.push(path.join(os.homedir(), 'AppData', 'Roaming', 'npm', 'node_modules'));
  } else {
    candidates.push(
      '/usr/local/lib/node_modules',
      '/usr/lib/node_modules',
      path.join(os.homedir(), '.npm-global', 'lib', 'node_modules')
    );
  }
  candidates.push(path.resolve(process.cwd(), 'node_modules'));
  return candidates;
}

function findPiCliJs() {
  for (const root of resolveGlobalNpmRootCandidates()) {
    const p1 = path.join(root, '@earendil-works', 'pi-coding-agent', 'dist', 'cli.js');
    if (fs.existsSync(p1)) return p1;
    const p2 = path.join(root, '@earendil-works', 'pi-coding-agent', 'dist', 'bundle', 'cli.js');
    if (fs.existsSync(p2)) return p2;
    const p3 = path.join(root, '@mariozechner', 'pi-coding-agent', 'dist', 'cli.js');
    if (fs.existsSync(p3)) return p3;
  }
  return null;
}

function findPiGeminiAppDir() {
  const candidates = [
    ...resolveGlobalNpmRootCandidates().map((r) => path.join(r, 'pi-gemini-app')),
    path.join(getPiAgentDir(), 'npm', 'node_modules', 'pi-gemini-app'),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'extensions', 'pi', 'auth.js'))) {
      return dir;
    }
  }
  return null;
}

async function loadPiGeminiModules() {
  if (cachedPiModules) return cachedPiModules;
  const pkgDir = findPiGeminiAppDir();
  if (!pkgDir) {
    throw new Error('pi-gemini-app is not installed. Run `npm install -g @earendil-works/pi-coding-agent pi-gemini-app`.');
  }
  const [nativeProviderMod, transportMod, imageUploadMod, imageInputMod, authMod, cleanupMod, quotaTransportMod, subTransportMod, quotaMod, subMod, providerMod] =
    await Promise.all([
      import(pathToFileURL(path.join(pkgDir, 'src', 'native-provider.mjs')).href),
      import(pathToFileURL(path.join(pkgDir, 'src', 'gateway', 'native-transport.mjs')).href),
      import(pathToFileURL(path.join(pkgDir, 'src', 'gateway', 'image-upload.mjs')).href),
      import(pathToFileURL(path.join(pkgDir, 'src', 'image-input.mjs')).href),
      import(pathToFileURL(path.join(pkgDir, 'extensions', 'pi', 'auth.js')).href),
      import(pathToFileURL(path.join(pkgDir, 'src', 'gateway', 'native-conversation-cleanup.mjs')).href),
      import(pathToFileURL(path.join(pkgDir, 'src', 'gateway', 'quota-transport.mjs')).href),
      import(pathToFileURL(path.join(pkgDir, 'src', 'gateway', 'subscription-transport.mjs')).href),
      import(pathToFileURL(path.join(pkgDir, 'src', 'gateway', 'quota.mjs')).href),
      import(pathToFileURL(path.join(pkgDir, 'src', 'gateway', 'subscription.mjs')).href),
      import(pathToFileURL(path.join(pkgDir, 'extensions', 'pi', 'provider.js')).href),
    ]);

  if (!sharedPiBlobCache && typeof imageUploadMod.createImageBlobCache === 'function') {
    sharedPiBlobCache = imageUploadMod.createImageBlobCache();
  }

  cachedPiModules = {
    pkgDir,
    NativeDirectProvider: nativeProviderMod.NativeDirectProvider,
    openDirectTurn: transportMod.openDirectTurn,
    createImageBlobCache: imageUploadMod.createImageBlobCache,
    formatAttachmentMarker: imageInputMod.formatAttachmentMarker,
    decodeImageDataUrl: imageInputMod.decodeImageDataUrl,
    createGeminiOAuthAuth: authMod.createGeminiOAuthAuth,
    deleteNativeConversation: cleanupMod.deleteNativeConversation,
    fetchGoogleUsageInfo: quotaTransportMod.fetchGoogleUsageInfo,
    fetchGoogleSubscription: subTransportMod.fetchGoogleSubscription,
    decodeUsageInfo: quotaMod.decodeUsageInfo,
    decodeSubscription: subMod.decodeSubscription,
    formatQuotaDisplay: providerMod.formatQuotaDisplay,
  };
  return cachedPiModules;
}

function readPiAuthEntry() {
  const authPath = path.join(getPiAgentDir(), 'auth.json');
  try {
    if (!fs.existsSync(authPath)) return { authenticated: false, authPath, entry: null };
    const parsed = JSON.parse(fs.readFileSync(authPath, 'utf8'));
    const entry = parsed?.['gemini-app'];
    if (entry && typeof entry === 'object' && (entry.refresh || entry.access)) {
      return {
        authenticated: true,
        authPath,
        entry,
        subscriptionTier: entry.subscriptionTier || 'unknown',
        expires: entry.expires || null,
      };
    }
    return { authenticated: false, authPath, entry: null };
  } catch {
    return { authenticated: false, authPath, entry: null };
  }
}

function writePiAuthEntry(credential) {
  const piDir = getPiAgentDir();
  fs.mkdirSync(piDir, { recursive: true });
  const authPath = path.join(piDir, 'auth.json');
  let parsed = {};
  if (fs.existsSync(authPath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(authPath, 'utf8'));
      if (raw && typeof raw === 'object') parsed = raw;
    } catch {
      parsed = {};
    }
  }
  parsed['gemini-app'] = credential;
  fs.writeFileSync(authPath, JSON.stringify(parsed, null, 2), { encoding: 'utf8', mode: 0o600 });
  return authPath;
}

function normalizeGeminiWebModel(rawModel) {
  const stripped = String(rawModel || 'gemini-neon').replace(/^gemini-app\//i, '').trim();
  if (VALID_GEMINI_WEB_MODELS.includes(stripped)) return stripped;
  return 'gemini-neon';
}

function normalizeEffort(rawEffort) {
  const e = String(rawEffort || 'medium').trim().toLowerCase();
  if (e === 'off') return 'none';
  if (VALID_EFFORTS.includes(e)) return e;
  return 'medium';
}

export function loadAiSettings() {
  let saved = {};
  if (fs.existsSync(SETTINGS_PATH)) {
    try {
      saved = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'));
    } catch {
      saved = {};
    }
  }
  const merged = { ...DEFAULT_SETTINGS, ...saved };
  if (!merged.apiKey && process.env.GEMINI_API_KEY) {
    merged.apiKey = process.env.GEMINI_API_KEY;
    if (!saved.provider) merged.provider = 'gemini-api';
  }
  merged.reasoningEffort = normalizeEffort(merged.reasoningEffort);
  return merged;
}

export function saveAiSettings(patch) {
  const current = loadAiSettings();
  const next = { ...current, ...patch };
  if (next.reasoningEffort !== undefined) {
    next.reasoningEffort = normalizeEffort(next.reasoningEffort);
  }
  fs.writeFileSync(SETTINGS_PATH, JSON.stringify(next, null, 2), 'utf8');
  return next;
}

export function getPublicAiSettings() {
  const s = loadAiSettings();
  return {
    provider: s.provider,
    hasApiKey: Boolean(s.apiKey),
    apiKeyPreview: s.apiKey ? `${s.apiKey.slice(0, 6)}...${s.apiKey.slice(-4)}` : '',
    apiModel: s.apiModel,
    piCommand: s.piCommand,
    piModel: s.piModel,
    reasoningEffort: normalizeEffort(s.reasoningEffort),
    piProxy: s.piProxy,
    piExtraArgs: s.piExtraArgs,
  };
}

/**
 * Inspect local `pi` + `pi-gemini-app` setup as documented in the Boloop Ultra 5x guide.
 */
export async function getPiBridgeStatus() {
  const settings = loadAiSettings();
  const piCliJs = findPiCliJs();
  const piGeminiAppDir = findPiGeminiAppDir();
  let piPath = piCliJs;

  if (!piPath) {
    try {
      const checker = process.platform === 'win32' ? 'where' : 'which';
      const { stdout } = await execFileAsync(checker, [settings.piCommand || 'pi'], { timeout: 3000 });
      piPath = stdout.trim().split('\n')[0] || null;
    } catch {
      piPath = null;
    }
  }

  const piDir = getPiAgentDir();
  const modelsPath = path.join(piDir, 'models.json');
  const piSettingsPath = path.join(piDir, 'settings.json');

  let modelsJson = null;
  let piSettingsJson = null;
  try {
    if (fs.existsSync(modelsPath)) modelsJson = JSON.parse(fs.readFileSync(modelsPath, 'utf8'));
  } catch {
    modelsJson = null;
  }
  try {
    if (fs.existsSync(piSettingsPath)) piSettingsJson = JSON.parse(fs.readFileSync(piSettingsPath, 'utf8'));
  } catch {
    piSettingsJson = null;
  }

  const xhighFixApplied =
    modelsJson?.providers?.google?.modelOverrides?.['gemini-4-neon']?.thinkingLevelMap?.xhigh === null;
  const pluginConfigured =
    Boolean(piGeminiAppDir) &&
    Array.isArray(piSettingsJson?.packages) &&
    piSettingsJson.packages.some((p) => String(p).includes('pi-gemini-app'));

  const authInfo = readPiAuthEntry();

  return {
    piInstalled: Boolean(piPath),
    piPath,
    piCliJs,
    piGeminiAppInstalled: Boolean(piGeminiAppDir),
    piGeminiAppDir,
    piDir,
    modelsPath,
    piSettingsPath,
    xhighFixApplied,
    pluginConfigured,
    authenticated: authInfo.authenticated,
    subscriptionTier: authInfo.subscriptionTier || null,
    tokenExpires: authInfo.expires || null,
    configuredProxy: piSettingsJson?.httpProxy || settings.piProxy || '',
    configuredDefaultProvider: piSettingsJson?.defaultProvider || '',
    configuredDefaultModel: piSettingsJson?.defaultModel || '',
    oauthLoginState: getGeminiWebLoginState(),
  };
}

/**
 * Write the two recommended Boloop guide fixes safely into ~/.pi/agent/models.json and settings.json
 * without clobbering existing providers.
 */
export function configurePiBridge({ httpProxy = '', defaultModel = 'gemini-neon' } = {}) {
  const piDir = getPiAgentDir();
  fs.mkdirSync(piDir, { recursive: true });

  const modelsPath = path.join(piDir, 'models.json');
  let modelsJson = {};
  if (fs.existsSync(modelsPath)) {
    try {
      modelsJson = JSON.parse(fs.readFileSync(modelsPath, 'utf8'));
    } catch {
      modelsJson = {};
    }
  }
  modelsJson.providers = modelsJson.providers || {};
  modelsJson.providers.google = modelsJson.providers.google || {};
  modelsJson.providers.google.modelOverrides = modelsJson.providers.google.modelOverrides || {};
  modelsJson.providers.google.modelOverrides['gemini-4-neon'] = {
    ...(modelsJson.providers.google.modelOverrides['gemini-4-neon'] || {}),
    thinkingLevelMap: {
      ...(modelsJson.providers.google.modelOverrides['gemini-4-neon']?.thinkingLevelMap || {}),
      xhigh: null,
    },
  };
  fs.writeFileSync(modelsPath, JSON.stringify(modelsJson, null, 2), 'utf8');

  const piSettingsPath = path.join(piDir, 'settings.json');
  let piSettings = {};
  if (fs.existsSync(piSettingsPath)) {
    try {
      piSettings = JSON.parse(fs.readFileSync(piSettingsPath, 'utf8'));
    } catch {
      piSettings = {};
    }
  }
  const existingPkgs = Array.isArray(piSettings.packages) ? piSettings.packages : [];
  if (!existingPkgs.some((p) => String(p).includes('pi-gemini-app'))) {
    existingPkgs.push('npm:pi-gemini-app');
  }
  const cleanModel = normalizeGeminiWebModel(defaultModel);
  piSettings.defaultProvider = 'gemini-app';
  piSettings.defaultModel = cleanModel;
  piSettings.defaultThinkingLevel = 'high';
  piSettings.packages = existingPkgs;
  if (httpProxy && httpProxy.trim()) {
    piSettings.httpProxy = httpProxy.trim();
  }
  fs.writeFileSync(piSettingsPath, JSON.stringify(piSettings, null, 2), 'utf8');

  saveAiSettings({
    piProxy: httpProxy.trim(),
    piModel: `gemini-app/${cleanModel}`,
  });
  return { modelsPath, piSettingsPath, modelsJson, piSettings };
}

/**
 * Start a 1-click Google OAuth login directly inside TexFlow Studio using pi-gemini-app's
 * native loopback OAuth module. Credentials are stored into ~/.pi/agent/auth.json so
 * Gemini Web responses return directly into TexFlow Studio over native HTTP/2.
 */
export async function startGeminiWebLogin() {
  const mods = await loadPiGeminiModules();

  if (activeOAuthSession && activeOAuthSession.status === 'pending') {
    try {
      activeOAuthSession.abortController.abort();
    } catch {
      // ignore
    }
  }

  const settings = loadAiSettings();
  const env = { ...process.env };
  if (settings.piProxy) {
    env.HTTPS_PROXY = settings.piProxy;
    env.HTTP_PROXY = settings.piProxy;
  }

  const oauth = mods.createGeminiOAuthAuth({ env });
  const abortController = new AbortController();

  let resolveManualPrompt = null;
  let resolveAuthUrlReady = null;
  const authUrlPromise = new Promise((resolve) => {
    resolveAuthUrlReady = resolve;
  });

  const state = {
    id: `oauth-${Date.now()}`,
    status: 'pending',
    authUrl: null,
    instructions: '',
    messages: [],
    subscriptionTier: null,
    error: null,
    abortController,
    submitManualUrl: (rawUrl) => {
      if (resolveManualPrompt) {
        const fn = resolveManualPrompt;
        resolveManualPrompt = null;
        fn(rawUrl);
        return true;
      }
      return false;
    },
  };
  activeOAuthSession = state;

  const interaction = {
    signal: abortController.signal,
    notify: (evt) => {
      if (!evt) return;
      if (evt.type === 'auth_url' && evt.url) {
        state.authUrl = evt.url;
        state.instructions = evt.instructions || '';
        resolveAuthUrlReady?.(evt.url);
      } else if (evt.message) {
        state.messages.push(evt.message);
      }
    },
    prompt: () =>
      new Promise((resolve, reject) => {
        if (abortController.signal.aborted) {
          reject(new Error('Cancelled'));
          return;
        }
        resolveManualPrompt = resolve;
        abortController.signal.addEventListener(
          'abort',
          () => {
            resolveManualPrompt = null;
            reject(new Error('Cancelled'));
          },
          { once: true }
        );
      }),
  };

  oauth
    .login(interaction)
    .then((credential) => {
      writePiAuthEntry(credential);
      const tier = credential.subscriptionTier || 'unknown';
      const bestModel = tier === 'free' ? 'gemini-auto' : 'gemini-neon';
      configurePiBridge({ httpProxy: settings.piProxy || '', defaultModel: bestModel });
      saveAiSettings({
        provider: 'pi-gemini-app',
        piModel: `gemini-app/${bestModel}`,
      });
      state.status = 'success';
      state.subscriptionTier = tier;
      state.messages.push(`Signed in to Gemini Web! Active model: gemini-app/${bestModel}`);
    })
    .catch((err) => {
      if (abortController.signal.aborted) {
        state.status = 'cancelled';
        state.error = 'Login cancelled';
      } else {
        state.status = 'error';
        state.error = err?.message || String(err);
      }
      resolveAuthUrlReady?.(null);
    });

  await Promise.race([
    authUrlPromise,
    new Promise((r) => setTimeout(r, 4000)),
  ]);

  if (state.status === 'error') {
    throw new Error(state.error || 'Failed to start Gemini Web OAuth login');
  }

  return getGeminiWebLoginState();
}

export function getGeminiWebLoginState() {
  if (!activeOAuthSession) return null;
  return {
    id: activeOAuthSession.id,
    status: activeOAuthSession.status,
    authUrl: activeOAuthSession.authUrl,
    instructions: activeOAuthSession.instructions,
    messages: activeOAuthSession.messages.slice(-8),
    subscriptionTier: activeOAuthSession.subscriptionTier,
    error: activeOAuthSession.error,
  };
}

export function submitGeminiWebLoginCallback(callbackUrl) {
  if (!activeOAuthSession || activeOAuthSession.status !== 'pending') {
    throw new Error('No pending Gemini Web login session.');
  }
  const ok = activeOAuthSession.submitManualUrl(String(callbackUrl || '').trim());
  if (!ok) {
    throw new Error('Login session is not waiting for a manual redirect URL.');
  }
  return getGeminiWebLoginState();
}

export function cancelGeminiWebLogin() {
  if (activeOAuthSession && activeOAuthSession.status === 'pending') {
    activeOAuthSession.abortController.abort();
    activeOAuthSession.status = 'cancelled';
  }
  return getGeminiWebLoginState();
}

async function getValidGeminiWebCredential(mods, settings) {
  const authInfo = readPiAuthEntry();
  if (!authInfo.authenticated || !authInfo.entry) {
    throw new Error(
      'Gemini Web is not signed in yet. Click "Gemini Web" in the top bar and press "Sign In with Google" once.'
    );
  }

  let cred = authInfo.entry;
  const env = { ...process.env };
  if (settings.piProxy) {
    env.HTTPS_PROXY = settings.piProxy;
    env.HTTP_PROXY = settings.piProxy;
  }

  // Automatically refresh access token if expired or near expiry
  if ((!cred.access || (cred.expires && Date.now() >= cred.expires - 60000)) && cred.refresh) {
    const oauth = mods.createGeminiOAuthAuth({ env });
    cred = await oauth.refresh(cred);
    writePiAuthEntry(cred);
  }

  return { cred, env };
}

/**
 * Fetch live Gemini Web subscription tier & quota summary using pi-gemini-app's
 * native HTTP/2 quota transport (equivalent to `/gemini-quota` inside Pi).
 */
export async function getGeminiWebQuota() {
  const mods = await loadPiGeminiModules();
  const settings = loadAiSettings();
  const { cred, env } = await getValidGeminiWebCredential(mods, settings);

  const [{ payload: usagePayload }, { payload: subPayload }] = await Promise.all([
    mods.fetchGoogleUsageInfo(cred.access, { env, timeoutMs: 12000 }),
    mods.fetchGoogleSubscription(cred.access, { env, timeoutMs: 12000 }).catch(() => ({ payload: null })),
  ]);

  const usageInfo = mods.decodeUsageInfo(usagePayload);
  const subscriptionInfo = subPayload
    ? mods.decodeSubscription(subPayload)
    : { tier: cred.subscriptionTier || 'unknown' };
  const text = mods.formatQuotaDisplay(usageInfo, subscriptionInfo);

  return {
    tier: subscriptionInfo?.tier || cred.subscriptionTier || 'unknown',
    usageRows: usageInfo?.usageRows || [],
    text,
  };
}

function loadLocalPdfAttachmentFromFullPath(fullPath, filenameOverride = null, label = '') {
  try {
    if (!fullPath || !fs.existsSync(fullPath)) return null;
    const stat = fs.statSync(fullPath);
    if (!stat.isFile() || stat.size < 100 || stat.size > MAX_NATIVE_PDF_BYTES) return null;
    const buf = fs.readFileSync(fullPath);
    if (!buf.subarray(0, 1024).toString('latin1').includes('%PDF-')) return null;
    const rawName = (filenameOverride || path.basename(fullPath) || 'document.pdf').replace(/[\x00-\x1f\x7f]/g, '').trim();
    const filename = rawName.toLowerCase().endsWith('.pdf') ? rawName : `${rawName}.pdf`;
    const base64 = buf.toString('base64');
    return {
      filename,
      label: label || filename,
      sizeBytes: buf.length,
      sha256: sha256Buffer(buf),
      dataUrl: `data:application/pdf;base64,${base64}`,
      base64,
    };
  } catch {
    return null;
  }
}

function loadPdfTabAttachment(projectDir, relPath, projectId, label = '') {
  try {
    const isRef = String(relPath || '').startsWith('ref:');
    const resolvedProjectId = projectId || path.basename(projectDir);
    const fullPath = isRef
      ? resolveSafeRefPath(resolvedProjectId, relPath)
      : resolveSafePath(projectDir, relPath);
    const cleanName = path.basename(String(relPath || '').replace(/^ref:/i, '')) || 'document.pdf';
    return loadLocalPdfAttachmentFromFullPath(fullPath, cleanName, label || cleanName);
  } catch {
    return null;
  }
}

function filterValidMediaForTurn(attachments = [], pdfFiles = []) {
  const validAttachments = (Array.isArray(attachments) ? attachments : []).filter(
    (a) => typeof a?.dataUrl === 'string' && /^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(a.dataUrl)
  );

  // Cap total native PDF bytes per turn so uploads stay fast and within limits
  const validPdfs = [];
  let totalPdfBytes = 0;
  for (const pdf of Array.isArray(pdfFiles) ? pdfFiles : []) {
    if (!pdf || typeof pdf.dataUrl !== 'string' || !pdf.dataUrl.startsWith('data:application/pdf;base64,')) continue;
    const sz = pdf.sizeBytes || Math.floor((pdf.dataUrl.length * 3) / 4);
    if (sz > MAX_NATIVE_PDF_BYTES) continue;
    if (totalPdfBytes + sz > MAX_TOTAL_PDF_BYTES_PER_TURN && validPdfs.length > 0) continue;
    totalPdfBytes += sz;
    validPdfs.push(pdf);
  }
  return { validAttachments, validPdfs };
}

function buildAttachmentNotes(validPdfs, validAttachments) {
  const notes = [];
  if (validPdfs.length > 0) {
    notes.push(
      `ATTACHED NATIVE PDF FILES (${validPdfs.length}):\n` +
        validPdfs.map((p, idx) => `- PDF #${idx + 1}: ${p.filename}${p.label && p.label !== p.filename ? ` (${p.label})` : ''}`).join('\n')
    );
  }
  if (validAttachments.length > 0) {
    notes.push(
      `ATTACHED VISUAL IMAGE SNIPPETS (${validAttachments.length}):\n` +
        validAttachments.map((a, idx) => `- Image #${idx + 1}: ${a.label || `PDF selection ${idx + 1}`}`).join('\n')
    );
  }
  return notes.join('\n\n');
}

function buildFreshUserContent(userPrompt, validPdfs, validAttachments) {
  if (validPdfs.length === 0 && validAttachments.length === 0) return userPrompt;
  const notesText = buildAttachmentNotes(validPdfs, validAttachments);
  return [
    {
      type: 'text',
      text: `${userPrompt}\n\n${notesText}`,
    },
    ...validPdfs.map((p) => ({
      type: 'file',
      file: { file_data: p.dataUrl, filename: p.filename },
    })),
    ...validAttachments.map((a) => ({
      type: 'image_url',
      image_url: { url: a.dataUrl },
    })),
  ];
}

function buildDeltaWirePayload(mods, finalSystem, userPrompt, validPdfs, validAttachments) {
  const deltaImages = [];
  const markers = [];

  for (const p of validPdfs) {
    const b64 = p.base64 || String(p.dataUrl || '').replace(/^data:application\/pdf;base64,/i, '');
    const buf = Buffer.from(b64, 'base64');
    if (!buf.length) continue;
    deltaImages.push({ kind: 'document', data: buf, mimeType: 'application/pdf' });
    const idx = deltaImages.length;
    markers.push(
      typeof mods.formatAttachmentMarker === 'function'
        ? mods.formatAttachmentMarker('document', 'application/pdf', idx)
        : `\n[Attached user document ${idx}: document-${idx}.pdf]\n`
    );
  }

  for (const a of validAttachments) {
    let decoded = null;
    try {
      if (typeof mods.decodeImageDataUrl === 'function') {
        decoded = mods.decodeImageDataUrl(a.dataUrl);
      }
    } catch {
      decoded = null;
    }
    if (decoded && Buffer.isBuffer(decoded.data)) {
      deltaImages.push({
        kind: 'image',
        data: decoded.data,
        mimeType: decoded.mimeType,
        ...(decoded.width !== undefined ? { width: decoded.width, height: decoded.height } : {}),
      });
      const idx = deltaImages.length;
      markers.push(
        typeof mods.formatAttachmentMarker === 'function'
          ? mods.formatAttachmentMarker('image', decoded.mimeType, idx)
          : `\n[Attached user image ${idx}: image-${idx}.png]\n`
      );
    }
  }

  const notesText = buildAttachmentNotes(validPdfs, validAttachments);
  const deltaText = [
    `[TASK INSTRUCTIONS FOR THIS TURN — continuing the same project chat window]`,
    finalSystem,
    markers.length ? markers.join('') : '',
    userPrompt,
    notesText,
  ]
    .filter(Boolean)
    .join('\n\n');

  return {
    messages: [{ role: 'user', content: deltaText }],
    images: deltaImages,
  };
}

/**
 * Call Gemini Web DIRECTLY in-process over native HTTP/2 using pi-gemini-app's NativeDirectProvider.
 * - Reuses the SAME Gemini Web chat window (`conversationId` + continuation handle) across turns
 *   within the same project — INCLUDING when switching between Neon / Helium / Carbon or efforts!
 * - Reduces repeated context by letting `prepareTurn({ isContinuation, session })` omit unchanged
 *   open tabs, unchanged native PDFs, and redundant chat history when continuing the same chat window.
 * - Automatically self-heals on stale/expired handles by retrying once with full context in a fresh chat.
 */
async function runGeminiWebDirect({
  systemInstruction,
  userPrompt,
  attachments = [],
  pdfFiles = [],
  prepareTurn = null,
  settings,
  expectJson = true,
  modelOverride = null,
  effortOverride = null,
  timeoutMs = 150000,
  projectId = null,
  sessionScope = 'main',
  useProjectSession = true,
}) {
  const mods = await loadPiGeminiModules();
  const { cred, env } = await getValidGeminiWebCredential(mods, settings);

  const modelId = normalizeGeminiWebModel(modelOverride || settings.piModel);
  const effort = normalizeEffort(effortOverride || settings.reasoningEffort);
  // Note: `gemini-auto` uses temporaryChat on Google's wire and cannot continue a persistent handle.
  // Keep it ephemeral so it never breaks or wipes the project's persistent Neon/Helium/Carbon chat window!
  const canPersistSession = Boolean(useProjectSession && projectId && modelId !== 'gemini-auto');
  const session = canPersistSession ? getOrCreateProjectChatSession(projectId, sessionScope) : null;

  const executeLocked = async () => {
    const prevHttpsProxy = process.env.HTTPS_PROXY;
    const prevHttpProxy = process.env.HTTP_PROXY;
    if (settings.piProxy) {
      process.env.HTTPS_PROXY = settings.piProxy;
      process.env.HTTP_PROXY = settings.piProxy;
    }

    let activeCred = cred;
    const oauth = mods.createGeminiOAuthAuth({ env });

    const authManager = {
      async getValidAccessToken() {
        if ((!activeCred.access || (activeCred.expires && Date.now() >= activeCred.expires - 60000)) && activeCred.refresh) {
          activeCred = await oauth.refresh(activeCred);
          writePiAuthEntry(activeCred);
        }
        return activeCred.access;
      },
    };

    const provider = new mods.NativeDirectProvider(authManager, {
      openTurn: mods.openDirectTurn,
      deleteConversation: mods.deleteNativeConversation,
      blobCache: sharedPiBlobCache || mods.createImageBlobCache?.(),
      modelAlias: modelId,
      allowAutoModel: true,
      timeoutMs,
    });

    const resolveTurnInput = async (isContinuation) => {
      if (typeof prepareTurn === 'function') {
        return await prepareTurn({ isContinuation, session: isContinuation ? session : null });
      }
      return {
        systemInstruction,
        userPrompt,
        attachments,
        pdfFiles,
        deltaStats: null,
        commitToSession: null,
      };
    };

    const runSingleAttempt = async (isContinuation) => {
      const turnInput = await resolveTurnInput(isContinuation);
      const sys = turnInput.systemInstruction ?? systemInstruction ?? '';
      const prompt = turnInput.userPrompt ?? userPrompt ?? '';
      const finalSystem = expectJson
        ? `${sys}\n\nIMPORTANT: Return ONLY a single valid JSON object matching the schema requested. Do not wrap in markdown commentary outside the JSON.`
        : sys;
      const { validAttachments, validPdfs } = filterValidMediaForTurn(
        turnInput.attachments ?? attachments,
        turnInput.pdfFiles ?? pdfFiles
      );

      if (isContinuation && session?.conversationId && Buffer.isBuffer(session.continuationBytes)) {
        const deltaWire = buildDeltaWirePayload(mods, finalSystem, prompt, validPdfs, validAttachments);
        const body = {
          model: modelId,
          messages: [{ role: 'user', content: 'continuation-placeholder' }],
        };
        if (modelId !== 'gemini-auto') body.reasoning_effort = effort;

        const res = await provider.runTurn('texflow-local', body, () => {}, {
          timeoutMs,
          captureContinuation: true,
          continuation: {
            bytes: session.continuationBytes,
            expectedConvId: session.conversationId,
          },
          deltaWire,
        });
        return { res, turnInput, reused: true };
      }

      const userContent = buildFreshUserContent(prompt, validPdfs, validAttachments);
      const body = {
        model: modelId,
        messages: [
          { role: 'system', content: finalSystem },
          { role: 'user', content: userContent },
        ],
      };
      if (modelId !== 'gemini-auto') body.reasoning_effort = effort;

      const res = await provider.runTurn('texflow-local', body, () => {}, {
        timeoutMs,
        ...(canPersistSession ? { captureContinuation: true } : {}),
      });
      return { res, turnInput, reused: false };
    };

    try {
      const hasExistingHandle = Boolean(
        session && session.conversationId && Buffer.isBuffer(session.continuationBytes)
      );
      const prevModel = session?.lastModel || null;

      let attempt;
      try {
        attempt = await runSingleAttempt(hasExistingHandle);
      } catch (err) {
        if (hasExistingHandle && isRecoverableContinuationError(err)) {
          // Stale or rejected handle: reset cleanly and retry ONCE with FULL context in a fresh chat window
          const staleConvId = session.conversationId;
          clearSessionConversationState(session);
          if (staleConvId && activeCred.access) {
            mods.deleteNativeConversation(activeCred.access, staleConvId, { env }).catch(() => {});
          }
          attempt = await runSingleAttempt(false);
        } else {
          throw err;
        }
      }

      const { res, turnInput, reused } = attempt;
      const text = String(res?.content || '').trim();
      if (!text) {
        throw new Error('Gemini Web returned an empty response. Try switching model or effort.');
      }

      let sessionInfo = null;
      if (session) {
        const handle = res?.continuationHandle;
        if (handle?.conversationId && Buffer.isBuffer(handle?.bytes)) {
          session.conversationId = handle.conversationId;
          session.continuationBytes = Buffer.from(handle.bytes);
          session.turnCount = reused ? session.turnCount + 1 : 1;
          session.lastUsedAt = Date.now();
          session.lastModel = modelId;
          session.lastEffort = effort;
          if (!session.modelsUsed.includes(modelId)) {
            session.modelsUsed.push(modelId);
          }

          if (typeof turnInput.commitToSession === 'function') {
            turnInput.commitToSession(session);
          }

          const ds = turnInput.deltaStats || null;
          if (ds) {
            session.totalCharsSaved += ds.charsSaved || 0;
            session.totalPdfBytesSaved += ds.pdfBytesSaved || 0;
          }
          session.lastTurnStats = {
            reusedChatWindow: reused,
            modelSwitched: Boolean(reused && prevModel && prevModel !== modelId),
            prevModel,
            model: modelId,
            effort,
            unchangedTabsSkipped: ds?.unchangedTabsSkipped || 0,
            unchangedPdfsSkipped: ds?.unchangedPdfsSkipped || 0,
            charsSaved: ds?.charsSaved || 0,
            pdfBytesSaved: ds?.pdfBytesSaved || 0,
            at: Date.now(),
          };
          sessionInfo = {
            ...session.lastTurnStats,
            conversationId: session.conversationId,
            conversationIdShort: String(session.conversationId).slice(0, 14),
            turnCount: session.turnCount,
            scope: session.scope,
            totalCharsSaved: session.totalCharsSaved,
            totalPdfBytesSaved: session.totalPdfBytesSaved,
          };
        } else {
          // Upstream did not return a storable handle for this turn; do not leave a stale cursor behind
          clearSessionConversationState(session);
        }
      } else {
        // Ephemeral turn (no projectId or gemini-auto): clean up only this temporary conversation
        const convId = res?.conversationId || res?.nativeEvidence?.conversationId;
        if (convId && activeCred.access) {
          mods.deleteNativeConversation(activeCred.access, convId, { env }).catch(() => {});
        }
      }

      return {
        text,
        model: res?.model || modelId,
        effort: modelId === 'gemini-auto' ? 'auto' : effort,
        attribution: res?.attribution || '',
        sessionInfo,
        turnMeta: turnInput.meta || null,
      };
    } finally {
      if (settings.piProxy) {
        if (prevHttpsProxy === undefined) delete process.env.HTTPS_PROXY;
        else process.env.HTTPS_PROXY = prevHttpsProxy;
        if (prevHttpProxy === undefined) delete process.env.HTTP_PROXY;
        else process.env.HTTP_PROXY = prevHttpProxy;
      }
    }
  };

  if (session) {
    return await enqueueSessionTurn(session, executeLocked);
  }
  return await executeLocked();
}

function addLineNumbers(text) {
  return String(text || '')
    .split('\n')
    .map((line, idx) => `${String(idx + 1).padStart(4, ' ')} | ${line}`)
    .join('\n');
}

/**
 * Aggregate context from ALL open tabs:
 * - Every open .tex / .bib tab (text with line numbers)
 * - Every open Reference Paper PDF tab & Compiled PDF tab (attached as NATIVE PDF files when using Direct Gemini Web / Gemini API, with text fallback for Web Handoff or oversized PDFs)
 * - The Compile tab's logs/errors
 *
 * When `options.session` is an active reused Gemini Web chat window for this project,
 * automatically skips re-sending unchanged .tex/.bib tabs, unchanged native PDFs, and
 * unchanged compile logs — replacing them with tiny 1-line reminders!
 */
export async function buildMultiTabContext(
  projectDir,
  openTabs = [],
  compileState = null,
  projectId = null,
  options = {}
) {
  const { session = null, forceFull = false } = options || {};
  const canUseDelta = Boolean(
    !forceFull &&
      session &&
      session.conversationId &&
      Buffer.isBuffer(session.continuationBytes)
  );

  const sections = [];
  const summaryTabs = [];
  const pdfFiles = [];
  const seenPdfKeys = new Set();
  const currentTabKeys = new Set();
  const pendingSentTabs = new Map();
  const deltaStats = {
    reusedChatWindow: canUseDelta,
    totalTabs: 0,
    fullTabsSent: 0,
    unchangedTabsSkipped: 0,
    unchangedPdfsSkipped: 0,
    charsSaved: 0,
    pdfBytesSaved: 0,
  };

  const resolvedProjectId = projectId || path.basename(projectDir);
  const settings = loadAiSettings();
  const canAttachNativePdf = settings.provider !== 'web-handoff';

  for (const tab of openTabs) {
    if (!tab) continue;

    if (tab.type === 'tex' || tab.type === 'bib' || tab.type === 'code') {
      const text = tab.content || '';
      const capped = text.slice(0, 32000);
      const tabKey = `text:${tab.path || tab.title || tab.id}`;
      const hash = sha256Text(capped);
      currentTabKeys.add(tabKey);
      deltaStats.totalTabs += 1;

      const prev = canUseDelta ? session.sentTabs.get(tabKey) : null;
      if (prev && prev.hash === hash) {
        deltaStats.unchangedTabsSkipped += 1;
        deltaStats.charsSaved += capped.length;
        sections.push(
          `=== OPEN TAB [TEX/SOURCE]: ${tab.path || tab.title}${tab.isActive ? ' (ACTIVE)' : ''} [UNCHANGED — exact content already in this chat window] ===`
        );
      } else {
        deltaStats.fullTabsSent += 1;
        const statusTag = prev ? ' [UPDATED SINCE EARLIER IN THIS CHAT]' : '';
        const header = `=== OPEN TAB [TEX/SOURCE]: ${tab.path || tab.title}${tab.isActive ? ' (ACTIVE)' : ''}${statusTag} ===`;
        sections.push(`${header}\n${addLineNumbers(capped)}`);
      }

      pendingSentTabs.set(tabKey, {
        hash,
        type: 'tex',
        title: tab.title || tab.path,
        path: tab.path,
        chars: capped.length,
        isNativePdf: false,
      });

      summaryTabs.push({
        id: tab.id,
        type: 'tex',
        title: tab.title || tab.path,
        path: tab.path,
        chars: text.length,
        isActive: Boolean(tab.isActive),
        skippedUnchanged: Boolean(prev && prev.hash === hash),
      });
    } else if (tab.type === 'ref-pdf' && tab.path) {
      const displayName = tab.path.replace(/^ref:/i, '');
      const nativePdf = canAttachNativePdf
        ? loadPdfTabAttachment(projectDir, tab.path, resolvedProjectId, `Reference Paper: ${displayName}`)
        : null;

      if (nativePdf && !seenPdfKeys.has(tab.path)) {
        seenPdfKeys.add(tab.path);
        const tabKey = `pdf:${tab.path}`;
        currentTabKeys.add(tabKey);
        deltaStats.totalTabs += 1;

        const prev = canUseDelta ? session.sentTabs.get(tabKey) : null;
        if (prev && prev.isNativePdf && prev.hash === nativePdf.sha256) {
          deltaStats.unchangedPdfsSkipped += 1;
          deltaStats.pdfBytesSaved += nativePdf.sizeBytes;
          sections.push(
            `=== OPEN TAB [REFERENCE PAPER PDF]: ${nativePdf.filename} (${Math.round(nativePdf.sizeBytes / 1024)} KB) [UNCHANGED — native PDF already attached earlier in this same chat window] ===`
          );
        } else {
          deltaStats.fullTabsSent += 1;
          pdfFiles.push(nativePdf);
          sections.push(
            `=== OPEN TAB [REFERENCE PAPER PDF — ATTACHED AS NATIVE PDF FILE]: ${nativePdf.filename} (${Math.round(nativePdf.sizeBytes / 1024)} KB) ===\n[Full native PDF file "${nativePdf.filename}" is attached directly to this request for full visual, equation, table, and text reading.]`
          );
        }

        pendingSentTabs.set(tabKey, {
          hash: nativePdf.sha256,
          type: 'ref-pdf',
          title: tab.title || path.basename(displayName),
          path: tab.path,
          filename: nativePdf.filename,
          sizeBytes: nativePdf.sizeBytes,
          isNativePdf: true,
        });

        summaryTabs.push({
          id: tab.id,
          type: 'ref-pdf',
          title: tab.title || path.basename(displayName),
          path: tab.path,
          nativePdf: true,
          bytes: nativePdf.sizeBytes,
          skippedUnchanged: Boolean(prev && prev.isNativePdf && prev.hash === nativePdf.sha256),
        });
      } else {
        const pdfData = await extractPdfText(projectDir, tab.path, 20000, resolvedProjectId);
        const tabKey = `ref-pdf-text:${tab.path}`;
        const hash = sha256Text(pdfData.text || '');
        currentTabKeys.add(tabKey);
        deltaStats.totalTabs += 1;
        const prev = canUseDelta ? session.sentTabs.get(tabKey) : null;
        if (prev && prev.hash === hash) {
          deltaStats.unchangedTabsSkipped += 1;
          deltaStats.charsSaved += (pdfData.text || '').length;
          sections.push(
            `=== OPEN TAB [REFERENCE PAPER PDF]: ${displayName} [UNCHANGED — extracted text already in this chat window] ===`
          );
        } else {
          deltaStats.fullTabsSent += 1;
          const header = `=== OPEN TAB [REFERENCE PAPER PDF]: ${displayName} (${pdfData.pageCount} pages, ${pdfData.charCount} chars extracted) ===`;
          sections.push(`${header}\n${pdfData.text || '[No extractable text in PDF]'}`);
        }
        pendingSentTabs.set(tabKey, {
          hash,
          type: 'ref-pdf',
          title: tab.title || path.basename(displayName),
          path: tab.path,
          chars: (pdfData.text || '').length,
          isNativePdf: false,
        });
        summaryTabs.push({
          id: tab.id,
          type: 'ref-pdf',
          title: tab.title || path.basename(displayName),
          path: tab.path,
          chars: pdfData.text.length,
          pages: pdfData.pageCount,
          skippedUnchanged: Boolean(prev && prev.hash === hash),
        });
      }
    } else if (tab.type === 'compiled-pdf') {
      const pdfRel = tab.path || 'main.pdf';
      const nativePdf = canAttachNativePdf
        ? loadPdfTabAttachment(projectDir, pdfRel, resolvedProjectId, `Compiled Output PDF: ${pdfRel}`)
        : null;
      let skippedPdf = false;
      if (nativePdf && !seenPdfKeys.has(pdfRel)) {
        seenPdfKeys.add(pdfRel);
        const tabKey = `pdf:${pdfRel}`;
        currentTabKeys.add(tabKey);
        deltaStats.totalTabs += 1;

        const prev = canUseDelta ? session.sentTabs.get(tabKey) : null;
        if (prev && prev.isNativePdf && prev.hash === nativePdf.sha256) {
          skippedPdf = true;
          deltaStats.unchangedPdfsSkipped += 1;
          deltaStats.pdfBytesSaved += nativePdf.sizeBytes;
          sections.push(
            `=== OPEN TAB [COMPILED PDF]: ${nativePdf.filename} (${Math.round(nativePdf.sizeBytes / 1024)} KB) [UNCHANGED — compiled PDF already attached earlier in this same chat window] ===`
          );
        } else {
          deltaStats.fullTabsSent += 1;
          pdfFiles.push(nativePdf);
          const tag = prev ? ' — RECOMPILED / UPDATED' : ' — ATTACHED AS NATIVE PDF FILE';
          sections.push(
            `=== OPEN TAB [COMPILED PDF${tag}]: ${nativePdf.filename} (${Math.round(nativePdf.sizeBytes / 1024)} KB) ===\n[Full compiled PDF "${nativePdf.filename}" is attached directly to this request.]`
          );
        }

        pendingSentTabs.set(tabKey, {
          hash: nativePdf.sha256,
          type: 'compiled-pdf',
          title: tab.title || 'Compiled PDF',
          path: pdfRel,
          filename: nativePdf.filename,
          sizeBytes: nativePdf.sizeBytes,
          isNativePdf: true,
        });
      }
      summaryTabs.push({
        id: tab.id,
        type: 'compiled-pdf',
        title: tab.title || 'Compiled PDF',
        path: pdfRel,
        nativePdf: Boolean(nativePdf),
        bytes: nativePdf?.sizeBytes || 0,
        skippedUnchanged: skippedPdf,
      });
    } else if (tab.type === 'compile') {
      const logTail = (compileState?.log || tab.log || '').slice(-8000);
      const errs = compileState?.errors || tab.errors || [];
      const tabKey = 'compile:log';
      const payloadForHash = `${compileState?.engine || 'pdflatex'}|${compileState?.success}|${JSON.stringify(errs)}|${logTail}`;
      const hash = sha256Text(payloadForHash);
      currentTabKeys.add(tabKey);
      deltaStats.totalTabs += 1;

      const prev = canUseDelta ? session.sentTabs.get(tabKey) : null;
      if (prev && prev.hash === hash) {
        deltaStats.unchangedTabsSkipped += 1;
        deltaStats.charsSaved += logTail.length;
        sections.push(
          `=== OPEN TAB [COMPILE LOG]: engine=${compileState?.engine || 'pdflatex'}, status=${compileState?.success === false ? 'FAILED' : compileState?.success === true ? 'SUCCESS' : 'IDLE'} [UNCHANGED — already in this chat window] ===`
        );
      } else {
        deltaStats.fullTabsSent += 1;
        const header = `=== OPEN TAB [COMPILE LOG]: engine=${compileState?.engine || 'pdflatex'}, status=${compileState?.success === false ? 'FAILED' : compileState?.success === true ? 'SUCCESS' : 'IDLE'} ===`;
        const errSummary = errs.length
          ? `Parsed Errors:\n${errs.map((e) => `- ${e.file}:${e.line}: ${e.message}`).join('\n')}\n`
          : '';
        sections.push(`${header}\n${errSummary}${logTail ? `Log Tail:\n${logTail}` : '[No compile output yet]'}`);
      }

      pendingSentTabs.set(tabKey, {
        hash,
        type: 'compile',
        title: 'Compile Output',
        chars: logTail.length,
        isNativePdf: false,
      });

      summaryTabs.push({
        id: tab.id,
        type: 'compile',
        title: 'Compile Output',
        chars: logTail.length,
        errorCount: errs.length,
        skippedUnchanged: Boolean(prev && prev.hash === hash),
      });
    }
  }

  if (compileState && !summaryTabs.some((t) => t.type === 'compile') && (compileState.errors?.length || compileState.log)) {
    const logTail = (compileState.log || '').slice(-6000);
    const tabKey = 'compile:latest';
    const hash = sha256Text(`${JSON.stringify(compileState.errors || [])}|${logTail}`);
    currentTabKeys.add(tabKey);
    const prev = canUseDelta ? session.sentTabs.get(tabKey) : null;
    if (prev && prev.hash === hash) {
      deltaStats.unchangedTabsSkipped += 1;
      deltaStats.charsSaved += logTail.length;
      sections.push(`=== LATEST COMPILE LOG [UNCHANGED — already in this chat window] ===`);
    } else {
      sections.push(
        `=== LATEST COMPILE LOG ===\nErrors: ${JSON.stringify(compileState.errors || [])}\nLog Tail:\n${logTail}`
      );
    }
    pendingSentTabs.set(tabKey, {
      hash,
      type: 'compile',
      title: 'Latest Compile Log',
      chars: logTail.length,
      isNativePdf: false,
    });
  }

  // Note any previously sent tabs that have since been closed so Gemini knows current open state
  if (canUseDelta && session.sentTabs.size > 0) {
    const closedNames = [];
    for (const [k, v] of session.sentTabs.entries()) {
      if (!currentTabKeys.has(k) && !k.startsWith('ref-cand:') && !k.startsWith('ref-label:')) {
        closedNames.push(v.path || v.title || k);
      }
    }
    if (closedNames.length > 0) {
      sections.push(`[Note: These tabs from earlier in the chat are now closed: ${closedNames.join(', ')}]`);
    }
  }

  const contextBlock = sections.join('\n\n');
  const estimatedTokens = Math.ceil(contextBlock.length / 4);

  const commitToSession = (targetSession) => {
    if (!targetSession) return;
    for (const [k, v] of pendingSentTabs.entries()) {
      targetSession.sentTabs.set(k, { ...v, sentTurn: targetSession.turnCount });
    }
  };

  return {
    contextBlock,
    summaryTabs,
    pdfFiles,
    estimatedTokens,
    deltaStats,
    commitToSession,
  };
}

/**
 * Repair common unescaped LaTeX backslashes inside JSON string literals
 * (e.g. `\cite`, `\emph`, `\%`, `\$`) before parsing JSON.
 */
function repairLatexJsonEscapes(jsonStr) {
  let out = '';
  let inString = false;
  for (let i = 0; i < jsonStr.length; i++) {
    const ch = jsonStr[i];
    if (!inString) {
      if (ch === '"') inString = true;
      out += ch;
      continue;
    }
    if (ch === '"') {
      inString = false;
      out += ch;
      continue;
    }
    if (ch === '\\') {
      const next = jsonStr[i + 1];
      if (next === undefined) {
        out += '\\\\';
        continue;
      }
      // Valid JSON escape chars: " \ / b f n r t u
      if (next === '"' || next === '\\' || next === '/') {
        out += '\\' + next;
        i++;
        continue;
      }
      if (next === 'u' && /^[0-9a-fA-F]{4}$/.test(jsonStr.slice(i + 2, i + 6))) {
        out += jsonStr.slice(i, i + 6);
        i += 5;
        continue;
      }
      // Preserve actual JSON newlines/tabs like \n or \t ONLY when not followed by LaTeX command letters
      // (e.g. \textbf, \begin, \frac, \ref, \neq, \noindent -> escape the backslash!)
      if ('bfnrt'.includes(next)) {
        const after = jsonStr[i + 2] || '';
        const looksLikeLatexCmd =
          (next === 'b' && /^egin\b|^ib|^old|^ig/.test(jsonStr.slice(i + 2))) ||
          (next === 'f' && /^rac\b|^ootnote|^igure/.test(jsonStr.slice(i + 2))) ||
          (next === 't' && /^ext|^oprule|^ab|^itle|^hanks|^heorem|^imes|^au|^eX/.test(jsonStr.slice(i + 2))) ||
          (next === 'r' && /^ef\b|^ight|^ho|^enewcommand/.test(jsonStr.slice(i + 2))) ||
          (next === 'n' && /^ewtheorem|^ewcommand|^oindent|^eq|^abla|^u\b/.test(jsonStr.slice(i + 2)));
        if (looksLikeLatexCmd) {
          out += '\\\\' + next;
          i++;
          continue;
        }
        out += '\\' + next;
        i++;
        continue;
      }
      // Any other \x (like \cite, \emph, \section, \$, \%, \alpha, \item) is invalid JSON -> double-escape!
      out += '\\\\' + next;
      i++;
      continue;
    }
    // Raw literal newline inside JSON string -> escape as \n
    if (ch === '\n') {
      out += '\\n';
      continue;
    }
    if (ch === '\r') {
      continue;
    }
    out += ch;
  }
  return out;
}

function tryParseJsonWithRepair(candidate) {
  try {
    return JSON.parse(candidate);
  } catch {
    return JSON.parse(repairLatexJsonEscapes(candidate));
  }
}

function extractJsonFromText(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) throw new Error('Empty response from Gemini');

  try {
    return tryParseJsonWithRepair(trimmed);
  } catch {
    const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenceMatch) {
      try {
        return tryParseJsonWithRepair(fenceMatch[1].trim());
      } catch {
        // continue
      }
    }
    const first = trimmed.indexOf('{');
    const last = trimmed.lastIndexOf('}');
    if (first !== -1 && last > first) {
      return tryParseJsonWithRepair(trimmed.slice(first, last + 1));
    }
    throw new Error('Could not parse JSON from Gemini response');
  }
}

function stripOuterCodeFences(text) {
  const trimmed = String(text || '').trim();
  const m = trimmed.match(/^```(?:latex|tex)?\s*\r?\n([\s\S]*?)\r?\n?```$/i);
  return m ? m[1] : trimmed;
}

/**
 * Parse delimiter-based Highlight-Region Edit response (zero JSON backslash escaping issues!),
 * with automatic fallback to JSON or raw LaTeX text.
 */
function parseRegionEditResponse(rawText) {
  const raw = String(rawText || '');
  const repMatch = raw.match(/<<<REPLACEMENT_START>>>\r?\n?([\s\S]*?)\r?\n?<<<REPLACEMENT_END>>>/);
  if (repMatch) {
    const expMatch = raw.match(/<<<EXPLANATION_START>>>\r?\n?([\s\S]*?)\r?\n?<<<EXPLANATION_END>>>/);
    return {
      replacement: repMatch[1],
      explanation: expMatch ? expMatch[1].trim() : '',
    };
  }

  // Fallback 1: JSON object
  try {
    const parsed = extractJsonFromText(raw);
    if (parsed && typeof parsed.replacement === 'string') {
      return {
        replacement: parsed.replacement,
        explanation: String(parsed.explanation || ''),
      };
    }
  } catch {
    // fallback to raw text
  }

  // Fallback 2: raw LaTeX output
  return {
    replacement: stripOuterCodeFences(raw),
    explanation: '',
  };
}

export async function callGeminiModel({
  systemInstruction,
  userPrompt,
  attachments = [],
  pdfFiles = [],
  prepareTurn = null,
  jsonSchema,
  expectJson = true,
  modelOverride = null,
  effortOverride = null,
  timeoutMs = 150000,
  projectId = null,
  sessionScope = 'main',
  useProjectSession = true,
}) {
  const settings = loadAiSettings();

  if (settings.provider === 'web-handoff') {
    const resolved =
      typeof prepareTurn === 'function'
        ? await prepareTurn({ isContinuation: false, session: null })
        : { systemInstruction, userPrompt };
    const sys = resolved.systemInstruction ?? systemInstruction ?? '';
    const prompt = resolved.userPrompt ?? userPrompt ?? '';
    const fullPrompt = `${sys}\n\n${prompt}${
      expectJson
        ? '\n\nReturn your answer strictly as a single ```json code block matching the requested JSON structure.'
        : ''
    }`;
    return {
      handoff: true,
      provider: 'web-handoff',
      geminiWebUrl: 'https://gemini.google.com/app',
      readyPrompt: fullPrompt,
      turnMeta: resolved.meta || null,
    };
  }

  if (settings.provider === 'pi-gemini-app') {
    const direct = await runGeminiWebDirect({
      systemInstruction,
      userPrompt,
      attachments,
      pdfFiles,
      prepareTurn,
      settings,
      expectJson,
      modelOverride,
      effortOverride,
      timeoutMs,
      projectId,
      sessionScope,
      useProjectSession,
    });
    return {
      handoff: false,
      provider: 'pi-gemini-app',
      model: direct.model,
      effort: direct.effort,
      attribution: direct.attribution,
      sessionInfo: direct.sessionInfo || null,
      turnMeta: direct.turnMeta || null,
      rawText: direct.text,
      parsed: expectJson ? extractJsonFromText(direct.text) : null,
    };
  }

  // Official Gemini API via @google/genai Interactions API
  const apiKey = settings.apiKey || process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error(
      'No Gemini API Key configured. Add your key in AI Settings, sign in to Gemini Web Direct (pi-gemini-app), or switch provider.'
    );
  }

  const resolved =
    typeof prepareTurn === 'function'
      ? await prepareTurn({ isContinuation: false, session: null })
      : { systemInstruction, userPrompt, attachments, pdfFiles, meta: null };
  const sys = resolved.systemInstruction ?? systemInstruction ?? '';
  const prompt = resolved.userPrompt ?? userPrompt ?? '';
  const effAttachments = resolved.attachments ?? attachments;
  const effPdfs = resolved.pdfFiles ?? pdfFiles;

  const client = new GoogleGenAI({ apiKey });
  const chosenModel = modelOverride || settings.apiModel || 'gemini-helium';
  const effort = normalizeEffort(effortOverride || settings.reasoningEffort);
  const validAttachments = (Array.isArray(effAttachments) ? effAttachments : []).filter(
    (a) => typeof a?.dataUrl === 'string' && /^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(a.dataUrl)
  );
  const validPdfs = (Array.isArray(effPdfs) ? effPdfs : []).filter((p) => p && p.base64);

  let inputPayload = prompt;
  if (validAttachments.length > 0 || validPdfs.length > 0) {
    inputPayload = [
      { type: 'text', text: prompt },
      ...validPdfs.map((p) => ({ type: 'document', mime_type: 'application/pdf', data: p.base64 })),
      ...validAttachments.map((a) => {
        const m = a.dataUrl.match(/^data:(image\/[a-z+]+);base64,(.+)$/i);
        return { type: 'image', mime_type: m[1], data: m[2] };
      }),
    ];
  }
  const req = {
    model: chosenModel,
    system_instruction: sys,
    input: inputPayload,
  };
  if (effort !== 'none') {
    req.generation_config = { thinking_level: effort === 'minimal' ? 'minimal' : effort };
  }
  if (expectJson && jsonSchema) {
    req.response_format = {
      type: 'text',
      mime_type: 'application/json',
      schema: jsonSchema,
    };
  }

  const interaction = await client.interactions.create(req);
  const rawText = interaction.output_text || '';
  return {
    handoff: false,
    provider: 'gemini-api',
    model: req.model,
    effort,
    turnMeta: resolved.meta || null,
    rawText,
    parsed: expectJson ? extractJsonFromText(rawText) : null,
  };
}

/**
 * 1. Highlighted-region-only LaTeX edit with full multi-tab context (reuses project chat window & delta context).
 */
export async function editHighlightRegion({
  projectId,
  projectDir,
  openTabs,
  compileState,
  targetFile,
  selectedText,
  startLine,
  endLine,
  instruction,
  attachments = [],
  model = null,
  effort = null,
  previewOnly = false,
}) {
  const resolvedProjectId = projectId || path.basename(projectDir);

  const systemInstruction = `You are an expert LaTeX & scientific writing assistant inside TexFlow Studio.
You have read-only context of ALL open tabs (other .tex files, .bib files, open reference paper PDFs, compile logs, and any attached PDF visual snippets).
CRITICAL RULE: The user highlighted a SPECIFIC region in "${targetFile}" (lines ${startLine}-${endLine}).
You MUST ONLY output the replacement text for THAT EXACT highlighted region. Do NOT rewrite surrounding paragraphs or include extra preamble/wrappers outside the selection. Preserve LaTeX syntax, indentation, citations, and math notation accurately.`;

  const buildPromptFromCtx = (ctx) => `PROJECT OPEN-TAB CONTEXT:
${ctx.contextBlock}

TARGET FILE: ${targetFile} (lines ${startLine} to ${endLine})
HIGHLIGHTED REGION TO MODIFY (ONLY REPLACE THIS EXACT SPAN):
<<<HIGHLIGHT_START>>>
${selectedText}
<<<HIGHLIGHT_END>>>

USER INSTRUCTION:
${instruction}

Respond using ONLY these exact delimiters (write raw LaTeX verbatim with no JSON escaping and no markdown code fences):
<<<REPLACEMENT_START>>>
<exact replacement LaTeX text for ONLY the highlighted region>
<<<REPLACEMENT_END>>>
<<<EXPLANATION_START>>>
<1-3 concise bullet points explaining what was changed and why>
<<<EXPLANATION_END>>>`;

  if (previewOnly) {
    const activeSession = getOrCreateProjectChatSession(resolvedProjectId, 'main');
    const previewSession =
      activeSession && activeSession.conversationId && Buffer.isBuffer(activeSession.continuationBytes)
        ? activeSession
        : null;
    const ctx = await buildMultiTabContext(projectDir, openTabs, compileState, resolvedProjectId, {
      session: previewSession,
    });
    return {
      previewOnly: true,
      sentPrompt: { systemInstruction, userPrompt: buildPromptFromCtx(ctx) },
      contextSummary: ctx.summaryTabs,
      estimatedTokens: ctx.estimatedTokens,
      deltaStats: ctx.deltaStats,
    };
  }

  let lastCtx = null;
  let lastUserPrompt = '';

  const result = await callGeminiModel({
    projectId: resolvedProjectId,
    sessionScope: 'main',
    expectJson: false,
    modelOverride: model,
    effortOverride: effort,
    prepareTurn: async ({ isContinuation, session }) => {
      const ctx = await buildMultiTabContext(projectDir, openTabs, compileState, resolvedProjectId, {
        session: isContinuation ? session : null,
        forceFull: !isContinuation,
      });
      const userPrompt = buildPromptFromCtx(ctx);
      lastCtx = ctx;
      lastUserPrompt = userPrompt;
      return {
        systemInstruction,
        userPrompt,
        attachments,
        pdfFiles: ctx.pdfFiles,
        deltaStats: ctx.deltaStats,
        commitToSession: ctx.commitToSession,
      };
    },
  });

  const parsed = result.handoff ? null : parseRegionEditResponse(result.rawText);
  return {
    ...result,
    parsed,
    sentPrompt: { systemInstruction, userPrompt: lastUserPrompt },
    contextSummary: lastCtx?.summaryTabs || [],
    estimatedTokens: lastCtx?.estimatedTokens || 0,
    deltaStats: lastCtx?.deltaStats || null,
  };
}

/**
 * 2. One-Click Compile Error AI Fixer (supports BOTH 'options' interactive mode AND 'direct' / 'apply-option' mode).
 */
export async function fixCompileError({
  projectId,
  projectDir,
  openTabs,
  compileState,
  mode = 'options',
  selectedOption = null,
  userNote = '',
  model = null,
  effort = null,
}) {
  const resolvedProjectId = projectId || path.basename(projectDir);
  let lastCtx = null;

  if (mode === 'options') {
    const systemInstruction = `You are a senior LaTeX compiler diagnostics specialist.
You have full context of all open project tabs (.tex, .bib, reference PDFs, and the full compilation log).
The user chose INTERACTIVE OPTIONS MODE: do NOT edit the file yet. Instead, diagnose the root cause of the LaTeX compilation error(s) and propose 2 to 4 clear, distinct correction options so the user can choose how they want it fixed.`;

    const schema = {
      type: 'object',
      properties: {
        diagnosis: { type: 'string' },
        options: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              title: { type: 'string' },
              summary: { type: 'string' },
              pros: { type: 'string' },
              cons: { type: 'string' },
              risk: { type: 'string' },
              targetFile: { type: 'string' },
            },
            required: ['id', 'title', 'summary', 'pros', 'cons', 'risk', 'targetFile'],
          },
        },
      },
      required: ['diagnosis', 'options'],
    };

    const result = await callGeminiModel({
      projectId: resolvedProjectId,
      sessionScope: 'main',
      jsonSchema: schema,
      expectJson: true,
      modelOverride: model,
      effortOverride: effort,
      prepareTurn: async ({ isContinuation, session }) => {
        const ctx = await buildMultiTabContext(projectDir, openTabs, compileState, resolvedProjectId, {
          session: isContinuation ? session : null,
          forceFull: !isContinuation,
        });
        lastCtx = ctx;
        const userPrompt = `PROJECT OPEN-TAB CONTEXT & COMPILE LOG:
${ctx.contextBlock}

PARSED ERRORS:
${JSON.stringify(compileState?.errors || [], null, 2)}

${userNote ? `USER GUIDANCE: ${userNote}` : ''}

Respond in JSON with:
{
  "diagnosis": "Clear explanation of the root cause(s) of the compilation error",
  "options": [
    {
      "id": "opt-1",
      "title": "Short option title",
      "summary": "What this option changes",
      "pros": "Advantages of this approach",
      "cons": "Trade-offs or caveats",
      "risk": "low | medium | high",
      "targetFile": "main.tex"
    }
  ]
}`;
        return {
          systemInstruction,
          userPrompt,
          pdfFiles: ctx.pdfFiles,
          deltaStats: ctx.deltaStats,
          commitToSession: ctx.commitToSession,
        };
      },
    });
    return {
      ...result,
      contextSummary: lastCtx?.summaryTabs || [],
      estimatedTokens: lastCtx?.estimatedTokens || 0,
      deltaStats: lastCtx?.deltaStats || null,
    };
  }

  const systemInstruction = `You are a senior LaTeX compiler diagnostics specialist.
You have full context of all open project tabs (.tex, .bib, reference PDFs, and the compilation log).
Generate exact, surgical code fixes to resolve the compilation error(s), AND provide a thorough, easy-to-read explanation ("howAICorrected") detailing step by step HOW you diagnosed and corrected the error so the user learns exactly what changed.`;

  const optionContext = selectedOption
    ? `\nTHE USER CHOSE THIS CORRECTION OPTION:\nTitle: ${selectedOption.title}\nSummary: ${selectedOption.summary}\nTarget File: ${selectedOption.targetFile}\n${userNote ? `Extra User Note: ${userNote}` : ''}\nImplement this chosen option faithfully.`
    : `\nThe user requested DIRECT AUTO-FIX mode. Choose the cleanest, safest LaTeX fix. ${userNote ? `Extra User Note: ${userNote}` : ''}`;

  const schema = {
    type: 'object',
    properties: {
      diagnosis: { type: 'string' },
      howAICorrected: { type: 'array', items: { type: 'string' } },
      patches: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            file: { type: 'string' },
            originalSnippet: { type: 'string' },
            replacementSnippet: { type: 'string' },
            explanation: { type: 'string' },
          },
          required: ['file', 'originalSnippet', 'replacementSnippet', 'explanation'],
        },
      },
    },
    required: ['diagnosis', 'howAICorrected', 'patches'],
  };

  const result = await callGeminiModel({
    projectId: resolvedProjectId,
    sessionScope: 'main',
    jsonSchema: schema,
    expectJson: true,
    modelOverride: model,
    effortOverride: effort,
    prepareTurn: async ({ isContinuation, session }) => {
      const ctx = await buildMultiTabContext(projectDir, openTabs, compileState, resolvedProjectId, {
        session: isContinuation ? session : null,
        forceFull: !isContinuation,
      });
      lastCtx = ctx;
      const userPrompt = `PROJECT OPEN-TAB CONTEXT & COMPILE LOG:
${ctx.contextBlock}

PARSED ERRORS:
${JSON.stringify(compileState?.errors || [], null, 2)}
${optionContext}

Respond in JSON with:
{
  "diagnosis": "Root cause of the LaTeX error",
  "howAICorrected": [
    "Step 1: Located ...",
    "Step 2: Changed ... because ...",
    "Step 3: Verified ..."
  ],
  "patches": [
    {
      "file": "main.tex",
      "originalSnippet": "Exact contiguous snippet from the file (verbatim, matching whitespace)",
      "replacementSnippet": "Exact replacement snippet",
      "explanation": "Why this specific patch fixes the error"
    }
  ]
}`;
      return {
        systemInstruction,
        userPrompt,
        pdfFiles: ctx.pdfFiles,
        deltaStats: ctx.deltaStats,
        commitToSession: ctx.commitToSession,
      };
    },
  });
  return {
    ...result,
    contextSummary: lastCtx?.summaryTabs || [],
    estimatedTokens: lastCtx?.estimatedTokens || 0,
    deltaStats: lastCtx?.deltaStats || null,
  };
}

/**
 * 3. Whole-.tex Grammar & Academic Style Scan with full multi-tab context.
 * Reuses the project's Gemini chat window and avoids duplicating the target file when already in context!
 */
export async function scanGrammar({
  projectId,
  projectDir,
  openTabs,
  compileState,
  targetFile,
  content,
  model = null,
  effort = null,
}) {
  const resolvedProjectId = projectId || path.basename(projectDir);
  let lastCtx = null;

  const systemInstruction = `You are a meticulous academic copyeditor and LaTeX proofreader.
You have context of ALL open tabs (other .tex sections, .bib citations, and open reference paper PDFs) so you can check terminology consistency and citation accuracy.
Scan the ENTIRE target LaTeX file for grammar errors, spelling typos, punctuation, awkward phrasing, subject-verb agreement, clarity issues, and LaTeX prose mistakes (e.g. straight quotes instead of \`\`...'', missing non-breaking space ~ before \\ref or \\cite).
NEVER break valid LaTeX commands, labels, citations, or math formulas.
For each issue, provide an exact verbatim "original" substring that appears uniquely in the file and its exact "replacement".`;

  const schema = {
    type: 'object',
    properties: {
      summary: { type: 'string' },
      score: { type: 'number' },
      issues: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            line: { type: 'number' },
            category: { type: 'string' },
            severity: { type: 'string' },
            original: { type: 'string' },
            replacement: { type: 'string' },
            explanation: { type: 'string' },
          },
          required: ['id', 'line', 'category', 'severity', 'original', 'replacement', 'explanation'],
        },
      },
    },
    required: ['summary', 'score', 'issues'],
  };

  const result = await callGeminiModel({
    projectId: resolvedProjectId,
    sessionScope: 'main',
    jsonSchema: schema,
    expectJson: true,
    modelOverride: model,
    effortOverride: effort,
    prepareTurn: async ({ isContinuation, session }) => {
      const ctx = await buildMultiTabContext(projectDir, openTabs, compileState, resolvedProjectId, {
        session: isContinuation ? session : null,
        forceFull: !isContinuation,
      });
      lastCtx = ctx;

      // Avoid duplicating the entire target file if it is already present (or unchanged in this chat window)
      const targetTabInCtx = ctx.summaryTabs.find((t) => t.type === 'tex' && t.path === targetFile);
      const targetContentHash = sha256Text(String(content || '').slice(0, 32000));
      const targetAlreadyInChat =
        Boolean(targetTabInCtx) &&
        String(content || '').length <= 32000 &&
        (!isContinuation || session?.sentTabs.get(`text:${targetFile}`)?.hash === targetContentHash || !targetTabInCtx.skippedUnchanged);

      const targetSection = targetAlreadyInChat
        ? `TARGET FILE TO GRAMMAR-SCAN: ${targetFile} (Use the exact full content of "${targetFile}" already provided in this chat window / open-tab context above.)`
        : `TARGET FILE TO GRAMMAR-SCAN: ${targetFile}\nFULL FILE CONTENT (with line numbers):\n${addLineNumbers(content)}`;

      if (targetAlreadyInChat && ctx.deltaStats) {
        ctx.deltaStats.charsSaved += String(content || '').length;
      }

      const userPrompt = `PROJECT OPEN-TAB CONTEXT:
${ctx.contextBlock}

${targetSection}

Respond in JSON with:
{
  "summary": "Overall writing & grammar assessment (2-3 sentences)",
  "score": 88,
  "issues": [
    {
      "id": "g-1",
      "line": 12,
      "category": "Grammar | Spelling | Clarity | Academic Style | LaTeX Typography",
      "severity": "error | warning | suggestion",
      "original": "Exact verbatim substring from the file",
      "replacement": "Exact corrected replacement substring",
      "explanation": "Brief reason for the correction"
    }
  ]
}`;
      return {
        systemInstruction,
        userPrompt,
        pdfFiles: ctx.pdfFiles,
        deltaStats: ctx.deltaStats,
        commitToSession: ctx.commitToSession,
      };
    },
  });
  return {
    ...result,
    contextSummary: lastCtx?.summaryTabs || [],
    estimatedTokens: lastCtx?.estimatedTokens || 0,
    deltaStats: lastCtx?.deltaStats || null,
  };
}

/**
 * 4. Gemini-Assisted Reference Paper PDF Discovery.
 * Automatically helps identify canonical title, arXiv ID, DOI, and open-access PDF URLs for BibTeX entries.
 */
export async function findReferencePdfWithGemini(citation, projectId = null) {
  const settings = loadAiSettings();
  if (settings.provider === 'web-handoff') return null;
  if (settings.provider === 'pi-gemini-app' && !readPiAuthEntry().authenticated) return null;
  if (settings.provider === 'gemini-api' && !settings.apiKey && !process.env.GEMINI_API_KEY) return null;

  const systemInstruction = `You are a scholarly bibliography & open-access paper lookup assistant.
Given a BibTeX citation entry, identify the exact published paper/book and provide ONLY genuine, direct open-access PDF download URLs (such as arXiv https://arxiv.org/pdf/<id>.pdf, OpenReview, ACL Anthology, PMLR, CVF Open Access, NeurIPS proceedings, PMC, HAL, or official author preprint PDFs) plus its exact arXiv ID, DOI, and canonical title.
NEVER invent fake URLs or arXiv IDs. If you are not sure of an arXiv ID or URL, leave it as an empty string or empty array.`;

  const userPrompt = `Find open-access PDF metadata for this BibTeX reference:
Key: ${citation.key || ''}
Type: ${citation.entryType || ''}
Title: ${citation.title || ''}
Author: ${citation.author || ''}
Year: ${citation.year || ''}
DOI: ${citation.doi || ''}
arXiv: ${citation.arxivId || ''}
URL: ${citation.url || ''}

Respond in JSON:
{
  "canonicalTitle": "Exact full title of the work",
  "arxivId": "e.g. 1706.03762 or empty string if not on arXiv",
  "doi": "e.g. 10.48550/arXiv.1706.03762 or empty string",
  "pdfUrls": ["https://...direct-pdf-url.pdf"]
}`;

  try {
    const res = await callGeminiModel({
      projectId,
      sessionScope: 'main',
      systemInstruction,
      userPrompt,
      expectJson: true,
      modelOverride: settings.provider === 'pi-gemini-app' ? 'gemini-helium' : settings.apiModel,
      effortOverride: 'low',
      timeoutMs: 30000,
    });
    if (!res?.parsed || typeof res.parsed !== 'object') return null;
    return {
      canonicalTitle: String(res.parsed.canonicalTitle || '').trim(),
      arxivId: String(res.parsed.arxivId || '').replace(/^arXiv:/i, '').trim(),
      doi: String(res.parsed.doi || '').replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '').trim(),
      pdfUrls: Array.isArray(res.parsed.pdfUrls)
        ? res.parsed.pdfUrls.filter((u) => typeof u === 'string' && /^https?:\/\//i.test(u.trim())).map((u) => u.trim())
        : [],
    };
  } catch {
    return null;
  }
}

/**
 * 4b. Resolve a free-form user paper query (title, short name, author+year, arXiv/DOI)
 * into clean structured bibliographic metadata so TexFlow can generate BibTeX + fetch PDF.
 */
export async function resolvePaperMetadataWithGemini(query, projectId = null) {
  const settings = loadAiSettings();
  if (settings.provider === 'web-handoff') return null;
  if (settings.provider === 'pi-gemini-app' && !readPiAuthEntry().authenticated) return null;
  if (settings.provider === 'gemini-api' && !settings.apiKey && !process.env.GEMINI_API_KEY) return null;

  const systemInstruction = `You are a scholarly bibliography resolver.
Given a user's paper query (title, nickname like "ResNet" or "LoRA", author + year, arXiv ID, or DOI), return accurate bibliographic metadata for the exact paper in JSON.
NEVER fabricate a DOI or arXiv ID if you are unsure — leave unknown fields as empty strings.`;

  const userPrompt = `Resolve this academic paper query into BibTeX metadata:
QUERY: ${query}

Respond in JSON:
{
  "title": "Exact full paper title",
  "authors": ["First Author", "Second Author"],
  "year": "2017",
  "venue": "Journal or Conference name (e.g. Advances in Neural Information Processing Systems (NeurIPS))",
  "entryType": "inproceedings | article | book | misc",
  "doi": "10.xxxx/... or empty string",
  "arxivId": "e.g. 1706.03762 or empty string",
  "url": "https://... or empty string"
}`;

  try {
    const res = await callGeminiModel({
      projectId,
      sessionScope: 'main',
      systemInstruction,
      userPrompt,
      expectJson: true,
      modelOverride: settings.provider === 'pi-gemini-app' ? 'gemini-helium' : settings.apiModel,
      effortOverride: 'low',
      timeoutMs: 30000,
    });
    if (!res?.parsed || !res.parsed.title) return null;
    return {
      title: String(res.parsed.title || '').trim(),
      authors: Array.isArray(res.parsed.authors)
        ? res.parsed.authors.map((a) => String(a || '').trim()).filter(Boolean)
        : [],
      year: String(res.parsed.year || '').trim(),
      venue: String(res.parsed.venue || '').trim(),
      entryType: String(res.parsed.entryType || 'article').toLowerCase().trim(),
      doi: String(res.parsed.doi || '').replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '').trim(),
      arxivId: String(res.parsed.arxivId || '').replace(/^arXiv:/i, '').trim(),
      url: String(res.parsed.url || '').trim(),
      source: 'Gemini',
    };
  } catch {
    return null;
  }
}

/**
 * 4c. Grounded Gemini Reference Chunk Picker.
 * Reuses the project's Gemini chat window and skips re-uploading candidate PDFs already present in that chat!
 */
export async function selectReferenceChunksWithGemini({
  projectId = null,
  paragraphText,
  sectionTitle = '',
  directPinpoints = [],
  internalRefs = [],
  adaptedRoleHint = [],
  candidates = [],
  candidatePdfs = [],
}) {
  const settings = loadAiSettings();
  if (!candidates.length) return null;
  if (settings.provider === 'web-handoff') return null;
  if (settings.provider === 'pi-gemini-app' && !readPiAuthEntry().authenticated) return null;
  if (settings.provider === 'gemini-api' && !settings.apiKey && !process.env.GEMINI_API_KEY) return null;

  // Load up to 6 unique candidate reference PDF files from disk once
  const allLoadedPdfs = [];
  const seenPaths = new Set();
  for (const cp of candidatePdfs || []) {
    if (allLoadedPdfs.length >= 6) break;
    if (!cp?.fullPath || seenPaths.has(cp.fullPath)) continue;
    seenPaths.add(cp.fullPath);
    const loaded = loadLocalPdfAttachmentFromFullPath(
      cp.fullPath,
      cp.pdfName,
      `${cp.citationKey || cp.pdfName}: ${cp.paperTitle || ''}`
    );
    if (loaded) allLoadedPdfs.push({ ...loaded, pdfName: cp.pdfName });
  }

  const catalog = candidates
    .map(
      (c) =>
        `[${c.chunkId}] (${c.citationKey}, file=${c.pdfName}, p.${c.pageNumber}, ${c.section}${c.isCited ? ', CITED' : ''}): ${c.preview}`
    )
    .join('\n');

  const pinpointBlock =
    directPinpoints.length > 0
      ? `\nEXPLICIT PINPOINT CITATIONS IN PARAGRAPH:\n${directPinpoints.map((p) => `- ${p.key} -> ${p.label}`).join('\n')}\n`
      : '';

  const internalRefBlock =
    internalRefs.length > 0
      ? `\nINTERNAL \\ref{...} TARGETS REFERENCED BY THIS PARAGRAPH:\n${internalRefs
          .map((r) => `--- \\label{${r.label}} (${r.file}:L${r.line}) ---\n${r.snippet.slice(0, 600)}`)
          .join('\n')}\n`
      : '';

  const adaptedHintBlock =
    Array.isArray(adaptedRoleHint) && adaptedRoleHint.length > 0
      ? `\nUSER'S FREQUENTLY ADAPTED REFERENCE PDFS FOR THIS SECTION TYPE (learned passively from reading/editing habits):\n${adaptedRoleHint
          .map((a) => `- ${a.pdfName} (used ${a.positiveCount}x)`)
          .join('\n')}\n`
      : '';

  const systemInstruction = `You are an academic writing coach helping a researcher find the exact pages/sections in THEIR OWN local reference PDFs to read side-by-side while rewriting a LaTeX paragraph for clarity and natural human flow.
The actual candidate reference PDF files are attached natively (or already uploaded earlier in this same project chat window) so you can inspect the real equations, tables, theorems, and prose directly on each page.
CRITICAL RULE: You MUST select ONLY from the provided local chunkIds. Never invent chunkIds or page numbers. Pay special attention to explicit pinpoint citations (e.g. Theorem/Lemma/Remark/Section of \\cite{...}) and to any internal \\ref{...} tables/theorems/lemmas referenced by the paragraph.`;

  try {
    const res = await callGeminiModel({
      projectId,
      sessionScope: 'main',
      expectJson: true,
      modelOverride: settings.provider === 'pi-gemini-app' ? 'gemini-neon' : 'gemini-4-neon',
      effortOverride: 'medium',
      timeoutMs: 90000,
      prepareTurn: ({ isContinuation, session }) => {
        const pdfsToSend = [];
        const alreadyInChatNames = [];
        let pdfBytesSaved = 0;
        let unchangedPdfsSkipped = 0;

        for (const pdf of allLoadedPdfs) {
          const tabKey = `pdf:ref:${pdf.pdfName}`;
          const prev = isContinuation && session ? session.sentTabs.get(tabKey) : null;
          if (prev && prev.isNativePdf && prev.hash === pdf.sha256) {
            alreadyInChatNames.push(pdf.filename);
            unchangedPdfsSkipped += 1;
            pdfBytesSaved += pdf.sizeBytes;
          } else {
            pdfsToSend.push(pdf);
          }
        }

        const alreadyNote =
          alreadyInChatNames.length > 0
            ? `\nREFERENCE PDFS ALREADY ATTACHED EARLIER IN THIS SAME CHAT WINDOW (reuse directly): ${alreadyInChatNames.join(', ')}\n`
            : '';

        const userPrompt = `CURRENT SECTION: ${sectionTitle || '(unspecified)'}
ACTIVE PARAGRAPH BEING REWRITTEN:
${String(paragraphText || '').slice(0, 2200)}
${pinpointBlock}${internalRefBlock}${adaptedHintBlock}${alreadyNote}
LOCAL INDEXED REFERENCE PDF CHUNKS (REAL PAGE NUMBERS FROM USER'S ATTACHED LOCAL PDFS):
${catalog}

Inspect the attached / earlier-uploaded PDF files and pick the 3 or 4 MOST useful local chunks for the user to open side-by-side while rewriting this paragraph.
Respond in JSON:
{
  "matches": [
    {
      "chunkId": "exact chunkId from the list above",
      "reason": "Short 8-14 word reason why this exact page/section is relevant",
      "writingTip": "Short 10-18 word structural/style takeaway to learn from how this section is written"
    }
  ]
}`;

        return {
          systemInstruction,
          userPrompt,
          pdfFiles: pdfsToSend,
          deltaStats: {
            unchangedTabsSkipped: 0,
            unchangedPdfsSkipped,
            charsSaved: 0,
            pdfBytesSaved,
          },
          commitToSession: (sess) => {
            for (const pdf of pdfsToSend) {
              sess.sentTabs.set(`pdf:ref:${pdf.pdfName}`, {
                hash: pdf.sha256,
                type: 'ref-pdf',
                title: pdf.filename,
                path: `ref:${pdf.pdfName}`,
                filename: pdf.filename,
                sizeBytes: pdf.sizeBytes,
                isNativePdf: true,
                sentTurn: sess.turnCount,
              });
            }
          },
        };
      },
    });
    if (!res?.parsed || !Array.isArray(res.parsed.matches)) return null;
    return res.parsed;
  } catch {
    return null;
  }
}

/**
 * 4d. Batch-generate crisp 1-sentence semantic labels for local Reference PDF paragraph chunks
 * by passing the ACTUAL original PDF file natively to Gemini (gemini-neon / medium).
 * Reuses the project's chat window so subsequent batches of the same PDF skip re-uploading the PDF bytes!
 */
export async function labelRefChunksBatchWithGemini({
  projectId = null,
  paperTitle = '',
  citationKey = '',
  pdfFullPath = null,
  pdfName = '',
  chunks = [],
}) {
  const settings = loadAiSettings();
  if (!chunks.length) return null;
  if (settings.provider === 'web-handoff') return null;
  if (settings.provider === 'pi-gemini-app' && !readPiAuthEntry().authenticated) return null;
  if (settings.provider === 'gemini-api' && !settings.apiKey && !process.env.GEMINI_API_KEY) return null;

  const loadedPdf = pdfFullPath
    ? loadLocalPdfAttachmentFromFullPath(
        pdfFullPath,
        pdfName || path.basename(pdfFullPath),
        `${citationKey || pdfName}: ${paperTitle || ''}`
      )
    : null;

  const list = chunks
    .map(
      (c) =>
        `[${c.chunkId}] (p.${c.pageNumber}, ${c.section}, starts near: "${String(c.anchorText || '').slice(0, 70)}")`
    )
    .join('\n');

  try {
    const res = await callGeminiModel({
      projectId,
      sessionScope: 'main',
      expectJson: true,
      modelOverride: settings.provider === 'pi-gemini-app' ? 'gemini-neon' : 'gemini-4-neon',
      effortOverride: 'medium',
      timeoutMs: 120000,
      prepareTurn: ({ isContinuation, session }) => {
        const refKey = `pdf:ref:${pdfName || path.basename(pdfFullPath || '')}`;
        const prev = loadedPdf && isContinuation && session ? session.sentTabs.get(refKey) : null;
        const alreadyInChat = Boolean(prev && prev.isNativePdf && prev.hash === loadedPdf.sha256);
        const pdfsToSend = loadedPdf && !alreadyInChat ? [loadedPdf] : [];

        const systemInstruction = `You are an academic paper indexer.
${loadedPdf ? (alreadyInChat ? `The full original reference PDF "${loadedPdf.filename}" is ALREADY attached earlier in this same chat window — read the actual equations, theorems, tables, and prose on each listed page directly from it.` : 'The full original reference PDF is attached natively to this message — read the actual equations, theorems, tables, and prose on each listed page directly from the attached PDF.') : ''}
For each listed chunkId (identified by its page number, section, and opening anchor), write ONE concise, informative sentence (10 to 20 words) describing what that specific paragraph defines, motivates, constructs, proves, or compares — using clear domain terminology so semantic search matches it accurately.
Return ONLY valid JSON.`;

        const userPrompt = `PAPER: ${paperTitle || citationKey} (${citationKey})${
          alreadyInChat ? `\n[PDF "${loadedPdf.filename}" ALREADY ATTACHED EARLIER IN THIS SAME CHAT WINDOW]` : ''
        }

CHUNKS TO LABEL FROM THE PDF:
${list}

Respond in JSON mapping each exact chunkId to its 1-sentence label:
{
  "labels": {
    "chunkId_here": "One concise sentence summarizing what this paragraph does."
  }
}`;

        return {
          systemInstruction,
          userPrompt,
          pdfFiles: pdfsToSend,
          deltaStats: {
            unchangedTabsSkipped: 0,
            unchangedPdfsSkipped: alreadyInChat ? 1 : 0,
            charsSaved: 0,
            pdfBytesSaved: alreadyInChat && loadedPdf ? loadedPdf.sizeBytes : 0,
          },
          commitToSession: (sess) => {
            if (loadedPdf && !alreadyInChat) {
              sess.sentTabs.set(refKey, {
                hash: loadedPdf.sha256,
                type: 'ref-pdf',
                title: loadedPdf.filename,
                path: `ref:${pdfName || loadedPdf.filename}`,
                filename: loadedPdf.filename,
                sizeBytes: loadedPdf.sizeBytes,
                isNativePdf: true,
                sentTurn: sess.turnCount,
              });
            }
          },
        };
      },
    });
    if (!res?.parsed || typeof res.parsed.labels !== 'object') return null;
    return res.parsed.labels;
  } catch {
    return null;
  }
}

/**
 * 4e. Verify whether a user-uploaded PDF matches a specific missing BibTeX citation
 * by passing the native PDF directly to Gemini Neon (Low effort) in the same project chat window.
 */
export async function verifyUploadedRefPdfWithGemini({
  projectId = null,
  pdfBuffer,
  originalFilename = 'upload.pdf',
  expectedKey = '',
  expectedTitle = '',
  expectedAuthor = '',
  expectedYear = '',
}) {
  const settings = loadAiSettings();
  if (!pdfBuffer || !Buffer.isBuffer(pdfBuffer) || pdfBuffer.length < 100) {
    return { skipped: true, matches: true, reason: 'Empty buffer check skipped.' };
  }
  if (pdfBuffer.length > MAX_NATIVE_PDF_BYTES) {
    return { skipped: true, matches: true, reason: 'PDF larger than 19 MB verification limit; linked directly.' };
  }
  if (settings.provider === 'web-handoff') {
    return { skipped: true, matches: true, reason: 'Web handoff mode active; skipped automated check.' };
  }
  if (settings.provider === 'pi-gemini-app' && !readPiAuthEntry().authenticated) {
    return { skipped: true, matches: true, reason: 'Gemini not signed in; linked directly.' };
  }
  if (settings.provider === 'gemini-api' && !settings.apiKey && !process.env.GEMINI_API_KEY) {
    return { skipped: true, matches: true, reason: 'Gemini API key missing; linked directly.' };
  }

  const base64 = pdfBuffer.toString('base64');
  const pdfFiles = [
    {
      filename: originalFilename,
      label: `Uploaded PDF: ${originalFilename}`,
      sizeBytes: pdfBuffer.length,
      sha256: sha256Buffer(pdfBuffer),
      dataUrl: `data:application/pdf;base64,${base64}`,
      base64,
    },
  ];

  const systemInstruction = `You are a fast, accurate academic bibliography verifier.
Inspect the attached PDF file (especially its title, authors, abstract, and publication year on page 1) and determine whether it is the SAME research paper (including arXiv preprint, conference, journal, or thesis version of that paper) as the expected BibTeX citation.
Return ONLY valid JSON:
{
  "matches": true or false,
  "confidence": "high" | "medium" | "low",
  "detectedTitle": "Exact paper title seen in the PDF",
  "detectedAuthors": "First few authors seen in the PDF",
  "reason": "One concise sentence explaining why it matches or does not match"
}`;

  const userPrompt = `EXPECTED BIBTEX CITATION:
- Key: ${expectedKey}
- Title: ${expectedTitle}
- Author(s): ${expectedAuthor || '(not specified)'}
- Year: ${expectedYear || '(not specified)'}
- Uploaded filename: ${originalFilename}

Does the attached PDF correspond to this expected citation? Respond in JSON only.`;

  try {
    const res = await callGeminiModel({
      projectId,
      sessionScope: 'main',
      systemInstruction,
      userPrompt,
      pdfFiles,
      expectJson: true,
      modelOverride: settings.provider === 'pi-gemini-app' ? 'gemini-neon' : 'gemini-4-neon',
      effortOverride: 'low',
      timeoutMs: 60000,
    });
    const parsed = res?.parsed;
    if (parsed && typeof parsed.matches === 'boolean') {
      return {
        skipped: false,
        matches: parsed.matches,
        confidence: String(parsed.confidence || 'medium'),
        detectedTitle: String(parsed.detectedTitle || ''),
        detectedAuthors: String(parsed.detectedAuthors || ''),
        reason: String(parsed.reason || ''),
        model: res.model,
        effort: res.effort,
      };
    }
    return { skipped: true, matches: true, reason: 'Unstructured response; accepted upload.' };
  } catch (err) {
    return { skipped: true, matches: true, reason: `Verification skipped (${err.message}).` };
  }
}

/**
 * 5. Parse a manually pasted Gemini Web response (from web-handoff mode) cleanly.
 */
export function parsePastedGeminiResponse(rawText) {
  return extractJsonFromText(rawText);
}

/**
 * 6. Read-Only Math, Notation & Forward-Reference Integrity Check for a Human-Rewritten Paragraph.
 * Never overwrites the user's prose — returns structured audit findings grounded in all open tabs.
 */
export async function checkParagraphIntegrity({
  projectId,
  projectDir,
  openTabs,
  compileState,
  targetFile,
  selectedText,
  startLine,
  endLine,
  model = null,
  effort = null,
}) {
  const resolvedProjectId = projectId || path.basename(projectDir);
  let lastCtx = null;

  const systemInstruction = `You are a rigorous academic & LaTeX peer reviewer auditing a human-rewritten paragraph.
You have read-only context of ALL open tabs (.tex, .bib, open Reference PDFs, compile log).
DO NOT rewrite the paragraph unless suggesting a tiny fix. Instead, audit lines ${startLine}-${endLine} of "${targetFile}" for:
1. Notation & symbol consistency (undefined symbols, mismatched indices/subscripts vs. the rest of the paper)
2. Forward references (citing a Lemma, Theorem, or notation before it is introduced)
3. Mathematical/technical accuracy (missing hypotheses, quantifiers, or edge cases)
4. Citation/label accuracy (matching .bib keys and \\label/\\ref targets)
5. Readability flags (stacked parentheticals, overly long >45-word sentences, robotic phrasing)`;

  const result = await callGeminiModel({
    projectId: resolvedProjectId,
    sessionScope: 'main',
    expectJson: true,
    modelOverride: model,
    effortOverride: effort,
    prepareTurn: async ({ isContinuation, session }) => {
      const ctx = await buildMultiTabContext(projectDir, openTabs, compileState, resolvedProjectId, {
        session: isContinuation ? session : null,
        forceFull: !isContinuation,
      });
      lastCtx = ctx;
      const userPrompt = `PROJECT OPEN-TAB CONTEXT:
${ctx.contextBlock}

TARGET PARAGRAPH TO AUDIT (${targetFile}, lines ${startLine}-${endLine}):
<<<PARAGRAPH_START>>>
${selectedText}
<<<PARAGRAPH_END>>>

Respond in JSON:
{
  "verdict": "clean | minor_issues | needs_attention",
  "summary": "1-2 sentence overall assessment of technical integrity and human readability",
  "checks": [
    {
      "category": "Notation | Forward Ref | Math Rigor | Citation | Readability",
      "severity": "ok | warning | error",
      "detail": "Concrete finding referencing exact symbol/line/section"
    }
  ]
}`;
      return {
        systemInstruction,
        userPrompt,
        pdfFiles: ctx.pdfFiles,
        deltaStats: ctx.deltaStats,
        commitToSession: ctx.commitToSession,
      };
    },
  });

  return {
    ...result,
    contextSummary: lastCtx?.summaryTabs || [],
    estimatedTokens: lastCtx?.estimatedTokens || 0,
    deltaStats: lastCtx?.deltaStats || null,
  };
}

/**
 * 7. General Multi-Tab Context Chat with Gemini.
 * Reuses the project's Gemini Web chat window across turns & model switches, omitting unchanged tabs,
 * unchanged native PDFs, and redundant text chat history!
 */
export async function chatWithContext({
  projectId,
  projectDir,
  openTabs,
  compileState,
  message,
  history = [],
  attachments = [],
  model = null,
  effort = null,
}) {
  const resolvedProjectId = projectId || path.basename(projectDir);
  let lastCtx = null;

  const systemInstruction = `You are Gemini inside TexFlow Studio, a local LaTeX IDE.
You have live context of ALL open tabs: every open .tex/.bib file, every open Reference Paper PDF (attached natively or already uploaded earlier in this same chat window), the Compile tab log/errors, and any cropped PDF image snippets the user attached.
Give concise, accurate, LaTeX-aware answers grounded in the user's open tabs, reference papers, and attached PDF visual regions.`;

  const historyText = history
    .slice(-8)
    .map((m) => `${m.role === 'user' ? 'User' : 'Gemini'}: ${m.text}`)
    .join('\n');

  const result = await callGeminiModel({
    projectId: resolvedProjectId,
    sessionScope: 'main',
    expectJson: false,
    modelOverride: model,
    effortOverride: effort,
    prepareTurn: async ({ isContinuation, session }) => {
      const ctx = await buildMultiTabContext(projectDir, openTabs, compileState, resolvedProjectId, {
        session: isContinuation ? session : null,
        forceFull: !isContinuation,
      });
      lastCtx = ctx;

      // When reusing the SAME live Gemini Web chat window, omit repeating recent conversation history!
      const includeHistoryText = !isContinuation && Boolean(historyText);
      if (isContinuation && historyText && ctx.deltaStats) {
        ctx.deltaStats.charsSaved += historyText.length;
      }

      const userPrompt = `${ctx.contextBlock ? `OPEN TABS CONTEXT:\n${ctx.contextBlock}\n\n` : ''}${
        includeHistoryText ? `RECENT CONVERSATION:\n${historyText}\n\n` : ''
      }USER QUESTION:
${message}`;

      return {
        systemInstruction,
        userPrompt,
        attachments,
        pdfFiles: ctx.pdfFiles,
        deltaStats: ctx.deltaStats,
        commitToSession: ctx.commitToSession,
      };
    },
  });
  return {
    ...result,
    reply: result.handoff ? null : result.rawText,
    contextSummary: lastCtx?.summaryTabs || [],
    estimatedTokens: lastCtx?.estimatedTokens || 0,
    deltaStats: lastCtx?.deltaStats || null,
  };
}
