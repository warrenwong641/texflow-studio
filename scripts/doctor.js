import os from 'os';
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';

function which(cmd) {
  try {
    const checker = process.platform === 'win32' ? 'where' : 'which';
    const out = execFileSync(checker, [cmd], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 })
      .toString()
      .trim()
      .split(/\r?\n/)[0];
    return out || null;
  } catch {
    return null;
  }
}

function getVersion(cmd, args = ['--version']) {
  try {
    return execFileSync(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], timeout: 3000 })
      .toString()
      .trim()
      .split(/\r?\n/)[0];
  } catch {
    return null;
  }
}

const piDir = path.join(os.homedir(), '.pi', 'agent');
const modelsPath = path.join(piDir, 'models.json');
const settingsPath = path.join(piDir, 'settings.json');

let modelsJson = null;
let settingsJson = null;
try { if (fs.existsSync(modelsPath)) modelsJson = JSON.parse(fs.readFileSync(modelsPath, 'utf8')); } catch {}
try { if (fs.existsSync(settingsPath)) settingsJson = JSON.parse(fs.readFileSync(settingsPath, 'utf8')); } catch {}

const report = {
  platform: `${process.platform} (${os.arch()})`,
  node: process.version,
  git: which('git'),
  latexEngines: {
    pdflatex: which('pdflatex'),
    xelatex: which('xelatex'),
    lualatex: which('lualatex'),
    latexmk: which('latexmk'),
    tectonic: which('tectonic'),
    bibtex: which('bibtex'),
    biber: which('biber'),
  },
  autoPackageManagers: {
    tlmgr: which('tlmgr'),
    mpm_miktex: which('mpm'),
    tectonic_native: Boolean(which('tectonic')),
  },
  pdfTextExtractor: {
    pdftotext: which('pdftotext'),
  },
  collaborationTunnels: {
    cloudflared: which('cloudflared'),
    ngrok: which('ngrok'),
  },
  geminiConnections: {
    hasGeminiApiKeyEnv: Boolean(process.env.GEMINI_API_KEY),
    piCli: which('pi'),
    piVersion: which('pi') ? getVersion('pi') : null,
    piPluginConfigured: Boolean(
      Array.isArray(settingsJson?.packages) &&
      settingsJson.packages.some((p) => String(p).includes('pi-gemini-app'))
    ),
    piXhighFixApplied:
      modelsJson?.providers?.google?.modelOverrides?.['gemini-4-neon']?.thinkingLevelMap?.xhigh === null,
    piHttpProxy: settingsJson?.httpProxy || null,
  },
};

if (process.argv.includes('--json')) {
  console.log(JSON.stringify(report, null, 2));
  process.exit(0);
}

console.log('\n=== TexFlow Studio Local Environment Doctor ===');
console.log(`Platform : ${report.platform}`);
console.log(`Node.js  : ${report.node}`);
console.log(`Git      : ${report.git || 'MISSING (required for Overleaf-style history)'}`);

const installedEngines = Object.entries(report.latexEngines)
  .filter(([, v]) => Boolean(v))
  .map(([k]) => k);
console.log(`LaTeX    : ${installedEngines.length ? installedEngines.join(', ') : 'NONE FOUND (install TeX Live, MiKTeX, or tectonic)'}`);

const pkgMgrs = Object.entries(report.autoPackageManagers)
  .filter(([, v]) => Boolean(v))
  .map(([k]) => k);
console.log(`Auto-Pkg : ${pkgMgrs.length ? pkgMgrs.join(', ') : 'None (install tlmgr, MiKTeX, or tectonic for auto missing-package download)'}`);
console.log(`PDF Text : ${report.pdfTextExtractor.pdftotext || 'pdftotext not found (fallback extractor will be used; install poppler for best PDF AI context)'}`);
console.log(`Tunnels  : ${[report.collaborationTunnels.cloudflared && 'cloudflared', report.collaborationTunnels.ngrok && 'ngrok'].filter(Boolean).join(', ') || 'None (LAN invites still work; install cloudflared for remote HTTPS links)'}`);
console.log('\nGemini AI Providers:');
console.log(`  1. Pi + pi-gemini-app : pi=${report.geminiConnections.piCli ? 'FOUND' : 'missing'} | plugin=${report.geminiConnections.piPluginConfigured} | xhigh-fix=${report.geminiConnections.piXhighFixApplied} | proxy=${report.geminiConnections.piHttpProxy || '(none)'}`);
console.log(`  2. Official Gemini API: GEMINI_API_KEY env ${report.geminiConnections.hasGeminiApiKeyEnv ? 'SET' : 'not set (can also configure in UI)'}`);
console.log('  3. Gemini Web Handoff : ALWAYS READY (zero setup)\n');
