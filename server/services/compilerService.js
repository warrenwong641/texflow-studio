import fs from 'fs';
import path from 'path';
import { spawn, execFile } from 'child_process';
import { promisify } from 'util';
import { resolveSafePath } from './projectService.js';

const execFileAsync = promisify(execFile);

const COMMON_STY_TO_TLMGR = {
  'algorithm2e.sty': 'algorithm2e',
  'algorithmicx.sty': 'algorithmicx',
  'algpseudocode.sty': 'algorithmicx',
  'algorithm.sty': 'algorithms',
  'amsmath.sty': 'amsmath',
  'amssymb.sty': 'amsfonts',
  'amsthm.sty': 'amscls',
  'biblatex.sty': 'biblatex',
  'booktabs.sty': 'booktabs',
  'caption.sty': 'caption',
  'cleveref.sty': 'cleveref',
  'enumitem.sty': 'enumitem',
  'fancyhdr.sty': 'fancyhdr',
  'float.sty': 'float',
  'geometry.sty': 'geometry',
  'graphicx.sty': 'graphics',
  'hyperref.sty': 'hyperref',
  'listings.sty': 'listings',
  'microtype.sty': 'microtype',
  'multirow.sty': 'multirow',
  'natbib.sty': 'natbib',
  'pgfplots.sty': 'pgfplots',
  'siunitx.sty': 'siunitx',
  'subcaption.sty': 'caption',
  'subfigure.sty': 'subfigure',
  'tcolorbox.sty': 'tcolorbox',
  'tikz.sty': 'pgf',
  'todonotes.sty': 'todonotes',
  'wrapfig.sty': 'wrapfig',
  'xcolor.sty': 'xcolor',
  'IEEEtran.cls': 'ieeetran',
  'acmart.cls': 'acmart',
  'llncs.cls': 'llncs',
};

async function commandExists(cmd) {
  try {
    const checker = process.platform === 'win32' ? 'where' : 'which';
    const { stdout } = await execFileAsync(checker, [cmd], { timeout: 3000 });
    return stdout.trim().split('\n')[0] || null;
  } catch {
    return null;
  }
}

export async function detectTexToolchain() {
  const tools = ['pdflatex', 'xelatex', 'lualatex', 'latexmk', 'tectonic', 'bibtex', 'biber', 'tlmgr', 'mpm'];
  const entries = await Promise.all(tools.map(async (t) => [t, await commandExists(t)]));
  const found = Object.fromEntries(entries);
  const availableEngines = ['pdflatex', 'xelatex', 'lualatex', 'latexmk', 'tectonic'].filter((e) => Boolean(found[e]));
  const defaultEngine = found.pdflatex
    ? 'pdflatex'
    : found.tectonic
      ? 'tectonic'
      : found.xelatex
        ? 'xelatex'
        : found.lualatex
          ? 'lualatex'
          : availableEngines[0] || 'pdflatex';

  return {
    tools: found,
    availableEngines,
    defaultEngine,
    autoPackageSupport: {
      tectonic: Boolean(found.tectonic),
      tlmgr: Boolean(found.tlmgr),
      miktex: Boolean(found.mpm),
    },
  };
}

/**
 * Parse LaTeX log / stdout to extract missing packages, errors, and warnings.
 */
export function parseLatexLog(rawLog, mainFile = 'main.tex') {
  const lines = rawLog.split(/\r?\n/);
  const errors = [];
  const warnings = [];
  const missingFiles = new Set();

  // Detect missing .sty / .cls / .def / .bbx / .cbx files
  const missingRegexes = [
    /! LaTeX Error: File [`']([^'`]+)[`'] not found\./,
    /! I can't find file [`']([^'`]+)[`']\./,
    /! Package [^\n]+ Error: File [`']([^'`]+)[`'] not found/,
  ];

  // Track active file context roughly via (./file.tex ...
  let currentFile = mainFile;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    const fileMatch = line.match(/\(\.\/([^\s()]+\.tex)/);
    if (fileMatch) currentFile = fileMatch[1];

    for (const rx of missingRegexes) {
      const m = line.match(rx);
      if (m && m[1]) missingFiles.add(m[1].trim());
    }

    // Standard file:line:error format (-file-line-error)
    const flMatch = line.match(/^(?:\.\/)?([^\s:]+\.(?:tex|sty|cls|bib)):(\d+):\s*(.+)$/);
    if (flMatch) {
      const [, file, lineNum, message] = flMatch;
      const contextLines = lines.slice(i + 1, i + 4).join('\n').trim();
      errors.push({
        id: `err-${errors.length + 1}`,
        file: file.replace(/^\.\//, ''),
        line: parseInt(lineNum, 10),
        message: message.trim(),
        context: contextLines,
        severity: 'error',
      });
      continue;
    }

    // Classic ! Error format
    if (line.startsWith('! ')) {
      const message = line.slice(2).trim();
      let lineNum = null;
      const contextArr = [];
      for (let j = i + 1; j < Math.min(i + 8, lines.length); j++) {
        contextArr.push(lines[j]);
        const lm = lines[j].match(/^l\.(\d+)\s*(.*)$/);
        if (lm) {
          lineNum = parseInt(lm[1], 10);
          break;
        }
      }
      // Avoid duplicate if already captured by file-line-error right before
      const already = errors.some((e) => e.line === lineNum && e.message.includes(message.slice(0, 24)));
      if (!already) {
        errors.push({
          id: `err-${errors.length + 1}`,
          file: currentFile,
          line: lineNum || 1,
          message,
          context: contextArr.join('\n').trim(),
          severity: 'error',
        });
      }
      continue;
    }

    // Warnings
    if (
      /LaTeX Warning:|Package \S+ Warning:|Overfull \\hbox|Underfull \\hbox|Citation [`']/.test(line)
    ) {
      const lm = line.match(/input line (\d+)|lines? (\d+)/);
      warnings.push({
        id: `warn-${warnings.length + 1}`,
        file: currentFile,
        line: lm ? parseInt(lm[1] || lm[2], 10) : null,
        message: line.trim(),
        severity: 'warning',
      });
    }
  }

  return {
    errors,
    warnings: warnings.slice(0, 60),
    missingFiles: Array.from(missingFiles),
  };
}

function runProcess(cmd, args, cwd, onChunk, timeoutMs = 120000) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const needsShell = process.platform === 'win32' && (cmd === 'tlmgr' || /\.(bat|cmd)$/i.test(cmd));
    const child = spawn(cmd, args, { cwd, env: process.env, shell: needsShell });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);

    child.stdout.on('data', (buf) => {
      const text = buf.toString();
      stdout += text;
      onChunk?.(text, 'stdout');
    });

    child.stderr.on('data', (buf) => {
      const text = buf.toString();
      stderr += text;
      onChunk?.(text, 'stderr');
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: `${stderr}\n${err.message}`, timedOut });
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr, timedOut });
    });
  });
}

/**
 * Automatically download and install a missing LaTeX package via tlmgr (TeX Live) or mpm (MiKTeX).
 */
export async function autoInstallPackage(missingFile, onLog) {
  const toolchain = await detectTexToolchain();
  const baseName = path.basename(missingFile);
  let pkgName = COMMON_STY_TO_TLMGR[baseName] || baseName.replace(/\.(sty|cls|def|fd|bbx|cbx)$/i, '');

  onLog?.(`\n[Auto-Package] Detected missing file "${missingFile}" -> resolving package "${pkgName}"...\n`);

  if (toolchain.tools.tlmgr) {
    // Attempt tlmgr search if not in known table
    if (!COMMON_STY_TO_TLMGR[baseName]) {
      onLog?.(`[Auto-Package] Running: tlmgr search --global --file "/${baseName}"\n`);
      const searchRes = await runProcess('tlmgr', ['search', '--global', '--file', `/${baseName}`], process.cwd(), (c) => onLog?.(c), 45000);
      const match = searchRes.stdout.match(/^([a-zA-Z0-9._-]+):/m);
      if (match && match[1]) {
        pkgName = match[1];
        onLog?.(`[Auto-Package] Resolved CTAN package: "${pkgName}"\n`);
      }
    }

    onLog?.(`[Auto-Package] Installing "${pkgName}" via tlmgr...\n`);
    let installRes = await runProcess('tlmgr', ['install', pkgName], process.cwd(), (c) => onLog?.(c), 120000);
    if (installRes.code !== 0) {
      // Try usermode if system tree is read-only
      onLog?.(`[Auto-Package] System tlmgr returned ${installRes.code}; retrying with --usermode...\n`);
      installRes = await runProcess('tlmgr', ['--usermode', 'install', pkgName], process.cwd(), (c) => onLog?.(c), 120000);
    }
    return {
      installed: installRes.code === 0,
      manager: 'tlmgr',
      packageName: pkgName,
      output: installRes.stdout + installRes.stderr,
    };
  }

  if (toolchain.tools.mpm) {
    onLog?.(`[Auto-Package] Installing "${pkgName}" via MiKTeX mpm...\n`);
    const installRes = await runProcess('mpm', [`--install=${pkgName}`], process.cwd(), (c) => onLog?.(c), 120000);
    return {
      installed: installRes.code === 0,
      manager: 'mpm',
      packageName: pkgName,
      output: installRes.stdout + installRes.stderr,
    };
  }

  // Fallback hint when TeX Live was installed via apt without tlmgr
  const hint = `[Auto-Package] Missing "${missingFile}" (package "${pkgName}").\n` +
    `Neither tlmgr nor MiKTeX mpm was found on PATH.\n` +
    `Tip: Install Tectonic (auto-downloads CTAN packages natively), TeX Live full/tlmgr, or on Debian/Ubuntu run:\n` +
    `  sudo apt-get install texlive-latex-extra\n`;
  onLog?.(hint);
  return {
    installed: false,
    manager: 'none',
    packageName: pkgName,
    output: hint,
  };
}

/**
 * Compile a LaTeX project with one click, optional bibtex pass, and automatic missing package installation retry loop.
 */
export async function compileProject(projectDir, options = {}, onStream) {
  const {
    mainFile = 'main.tex',
    engine = 'pdflatex',
    autoInstallPackages = true,
    runBibtex = true,
    maxAutoInstallRetries = 3,
  } = options;

  const fullMain = resolveSafePath(projectDir, mainFile);
  if (!fs.existsSync(fullMain)) {
    throw new Error(`Main LaTeX file not found: ${mainFile}`);
  }

  const startTime = Date.now();
  const baseName = mainFile.replace(/\.tex$/i, '');
  let fullLog = '';
  const installedPackages = [];
  const failedPackages = [];
  const attemptedFiles = new Set();

  const emit = (chunk) => {
    fullLog += chunk;
    onStream?.(chunk);
  };

  const toolchain = await detectTexToolchain();
  let chosenEngine = engine;
  if (!toolchain.tools[chosenEngine]) {
    if (toolchain.availableEngines.length > 0) {
      emit(`[Compiler] Requested engine "${chosenEngine}" not found; switching to "${toolchain.defaultEngine}".\n`);
      chosenEngine = toolchain.defaultEngine;
    } else {
      const msg = `[Compiler Error] No LaTeX compiler found on PATH (checked pdflatex, xelatex, lualatex, latexmk, tectonic).\n`;
      emit(msg);
      return {
        success: false,
        engine: chosenEngine,
        mainFile,
        pdfPath: null,
        durationMs: Date.now() - startTime,
        log: fullLog,
        errors: [{ id: 'err-no-tex', file: mainFile, line: 1, message: 'No LaTeX compiler installed on PATH', context: '', severity: 'error' }],
        warnings: [],
        installedPackages,
        failedPackages,
      };
    }
  }

  const runSinglePass = async () => {
    if (chosenEngine === 'tectonic') {
      emit(`\n$ tectonic --keep-logs --synctex "${mainFile}"\n`);
      return runProcess('tectonic', ['--keep-logs', '--synctex', mainFile], projectDir, emit);
    }
    if (chosenEngine === 'latexmk') {
      emit(`\n$ latexmk -pdf -interaction=nonstopmode -file-line-error -synctex=1 "${mainFile}"\n`);
      return runProcess('latexmk', ['-pdf', '-interaction=nonstopmode', '-file-line-error', '-synctex=1', mainFile], projectDir, emit);
    }
    const args = ['-interaction=nonstopmode', '-file-line-error', '-synctex=1', mainFile];
    emit(`\n$ ${chosenEngine} ${args.join(' ')}\n`);
    return runProcess(chosenEngine, args, projectDir, emit);
  };

  let passResult = null;
  let parsed = { errors: [], warnings: [], missingFiles: [] };

  for (let attempt = 0; attempt <= maxAutoInstallRetries; attempt++) {
    passResult = await runSinglePass();
    parsed = parseLatexLog(fullLog, mainFile);

    if (passResult.code === 0) break;

    const newMissing = parsed.missingFiles.filter((f) => !attemptedFiles.has(f));
    if (autoInstallPackages && newMissing.length > 0 && chosenEngine !== 'tectonic') {
      let anyInstalled = false;
      for (const mf of newMissing) {
        attemptedFiles.add(mf);
        const res = await autoInstallPackage(mf, emit);
        if (res.installed) {
          installedPackages.push({ file: mf, packageName: res.packageName, manager: res.manager });
          anyInstalled = true;
        } else {
          failedPackages.push({ file: mf, packageName: res.packageName, reason: res.output });
        }
      }
      if (anyInstalled) {
        emit(`\n[Auto-Package] Retrying compilation after package installation...\n`);
        continue;
      }
    }
    break;
  }

  // Run BibTeX + follow-up passes if citations/bibliography exist and first pass succeeded
  if (passResult && passResult.code === 0 && chosenEngine !== 'tectonic' && chosenEngine !== 'latexmk') {
    const mainSource = fs.readFileSync(fullMain, 'utf8');
    const hasBib = runBibtex && /\\bibliography\{|\\addbibresource\{/.test(mainSource);
    const auxFile = path.join(projectDir, `${baseName}.aux`);

    if (hasBib && fs.existsSync(auxFile) && toolchain.tools.bibtex) {
      emit(`\n$ bibtex "${baseName}"\n`);
      await runProcess('bibtex', [baseName], projectDir, emit);
      emit(`\n[Compiler] Running cross-reference resolution passes...\n`);
      passResult = await runSinglePass();
      passResult = await runSinglePass();
    } else if (/Rerun to get cross-references right|Label\(s\) may have changed/.test(fullLog)) {
      emit(`\n[Compiler] Cross-references changed — running second pass...\n`);
      passResult = await runSinglePass();
    }
    parsed = parseLatexLog(fullLog, mainFile);
  }

  const pdfRelPath = `${baseName}.pdf`;
  const pdfFullPath = path.join(projectDir, pdfRelPath);
  const pdfExists = fs.existsSync(pdfFullPath);
  const success = passResult?.code === 0 && pdfExists;

  // Read .log file if present for even richer diagnostics
  const logFile = path.join(projectDir, `${baseName}.log`);
  if (!success && fs.existsSync(logFile)) {
    try {
      const diskLog = fs.readFileSync(logFile, 'utf8');
      const diskParsed = parseLatexLog(diskLog, mainFile);
      if (diskParsed.errors.length > parsed.errors.length) {
        parsed = diskParsed;
      }
    } catch {
      // ignore
    }
  }

  const durationMs = Date.now() - startTime;
  emit(`\n[Compiler] ${success ? 'SUCCESS' : 'FAILED'} in ${(durationMs / 1000).toFixed(2)}s (${parsed.errors.length} error(s), ${parsed.warnings.length} warning(s))\n`);

  return {
    success,
    engine: chosenEngine,
    mainFile,
    pdfPath: pdfExists ? pdfRelPath : null,
    durationMs,
    compiledAt: Date.now(),
    log: fullLog,
    errors: parsed.errors,
    warnings: parsed.warnings,
    missingFiles: parsed.missingFiles,
    installedPackages,
    failedPackages,
  };
}
