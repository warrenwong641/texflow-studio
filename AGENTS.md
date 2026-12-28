# AGENTS.md — Local Computer-Side Agent Handoff for TexFlow Studio

This repository is **TexFlow Studio**, a local-first LaTeX IDE built with Node.js (Express + WebSockets) and React (Vite + CodeMirror 6 + PDF.js + Vanilla CSS).

## 1. Local Agent Bootstrap Procedure

Run these steps on the user's local machine to get everything running cleanly:

1. **Inspect the local toolchain**:
   ```bash
   node scripts/doctor.js --json
   ```
2. **Install missing local system tools (ask user before system-wide installs if needed)**:
   - **LaTeX Compiler + Auto Package Download** (pick one):
     - **macOS**: `brew install tectonic` (auto-downloads CTAN packages out of the box) or `brew install --cask mactex-no-gui` (full `pdflatex` + `tlmgr`)
     - **Windows**: `winget install MiKTeX.MiKTeX` (enables `pdflatex` + `mpm`) or `winget install tectonic-typesetting.tectonic`
     - **Linux**: `sudo apt-get install texlive-latex-base texlive-latex-recommended texlive-fonts-recommended poppler-utils` (or install full TeX Live with `tlmgr` / `tectonic`)
   - **PDF Text Extraction (for Reference PDF AI context)**:
     - **macOS**: `brew install poppler`
     - **Windows**: `winget install oschwartz10612.Poppler`
     - **Linux**: `sudo apt-get install poppler-utils`
   - **Optional Remote Collaborator Tunnel**:
     - `brew install cloudflared` / `winget install Cloudflare.cloudflared` (LAN co-editing works without this).
3. **Install Node dependencies & build**:
   - macOS/Linux: `bash scripts/setup-local.sh`
   - Windows: `powershell -ExecutionPolicy Bypass -File scripts/setup-local.ps1`
4. **Configure Gemini Web / API connection**:
   - **Option A — Gemini Web Bridge (`pi` + `pi-gemini-app`, per the Boloop Ultra 5x guide)**:
     - Install `pi` and run:
       ```bash
       pi install npm:pi-gemini-app
       ```
     - Apply the two guide fixes (either via the in-app **Gemini Web → Auto-Apply Guide Config Fixes** button, or by calling `POST http://localhost:3456/api/ai/pi-configure` with `{ "httpProxy": "http://127.0.0.1:<port>", "defaultModel": "gemini-neon" }`):
       - `~/.pi/agent/models.json`: set `providers.google.modelOverrides["gemini-4-neon"].thinkingLevelMap.xhigh = null`
       - `~/.pi/agent/settings.json`: set `httpProxy`, `defaultProvider: "gemini-app"`, `defaultModel: "gemini-neon"`, `packages: ["npm:pi-gemini-app"]`
     - Have the user interactively run `/login gemini-app` and verify with `/gemini-quota` inside `pi`.
     - *(Note: `pi-gemini-app` is a third-party adapter with account risk per its disclaimer.)*
   - **Option B — Official Gemini API (`@google/genai`)**:
     - Set `GEMINI_API_KEY` in environment or save it via the in-app **Gemini Web** settings modal (supports `gemini-helium`, `gemini-4-neon`, `gemini-4-carbon`).
   - **Option C — Zero-Setup Gemini Web Handoff**:
     - Works immediately out of the box with `https://gemini.google.com/app`.
5. **Start & verify**:
   ```bash
   npm start
   ```
   - Verify health: `curl http://localhost:3456/api/health`
   - Open `http://localhost:3456` in the user's local browser.

## 2. Architecture Map

- **Backend (`server/`)**:
  - `server/index.js` — Express REST API + WebSocket server (`PORT=3456`, binds `0.0.0.0`) + serves built `dist/`.
  - `server/services/projectService.js` — Local project workspace (`workspace/`), separate reference PDF library (`reference-pdfs/<project>/`, excluded from ZIP exports), file CRUD, `.bib`-to-PDF citation linking, and ZIP archive export (`/api/export/zip`).
  - `server/services/refDownloaderService.js` — 7-step automatic reference PDF fetcher (BibTeX arXiv/URL/DOI → arXiv → OpenAlex → Unpaywall → Semantic Scholar → Gemini-assisted discovery) + **Add Paper to `.bib` + PDF** resolver (`/api/refs/add-paper`).
  - `server/services/refIndexService.js` — Cached per-page & per-section local Reference PDF indexer (`reference-pdfs/<project>/.ref-index-cache.json`) powering Level-A instant BM25 paragraph matching and Level-B grounded Gemini chunk selection (`/api/refs/match-paragraph`).
  - `server/services/synctexService.js` — Live conference page-budget analyzer (`pdfinfo` + `pdftotext` body/reference split) and bidirectional SyncTeX forward/inverse jump (`/api/synctex/view`, `/api/synctex/edit`).
  - `server/services/compilerService.js` — Detects `pdflatex`/`xelatex`/`lualatex`/`latexmk`/`tectonic`, streams compile logs, runs BibTeX passes, parses errors/warnings, and auto-installs missing packages via `tlmgr` (Windows `.bat`-safe) or MiKTeX `mpm`.
  - `server/services/historyService.js` — Overleaf-style Git-backed history, version labeling, unified diffs, non-destructive restore, and history export (`json`, `markdown`, `bundle`).
  - `server/services/pdfService.js` — Cached PDF text extraction via `pdftotext` for multi-tab AI context (supporting both workspace and `ref:` library PDFs).
  - `server/services/aiService.js` — Multi-Tab Context Aggregator + direct in-process HTTP/2 Gemini Web (`pi-gemini-app` `NativeDirectProvider` with 1-click OAuth, quota check, multimodal PDF image snips, model & thinking effort pickers, raw LaTeX delimiter region edit, read-only math/notation integrity audit, auto-versioned grammar scan, and compile error fixer).
  - `server/services/collabService.js` — WebSocket live editing, presence cursors, LAN invite tokens (`editor`/`viewer`), and `cloudflared` tunnel launcher.
- **Frontend (`client/src/`)**:
  - `App.jsx` — IDE shell, top toolbar, sidebar (Files, 1-Click Ref PDFs, live Multi-Tab AI Context), WebSocket sync.
  - `utils/layoutTree.js` + `components/DockWorkspace.jsx` — Binary split-tree dockable drag-and-drop tab manager.
  - `components/TexEditorTab.jsx` — CodeMirror 6 LaTeX editor, clickable citation PDF launchers, error line highlighting, and Highlight-Region-Only Gemini popover.
  - `components/PdfTab.jsx` — `pdfjs-dist` fit-width PDF viewer for Compiled PDF and Reference Paper PDFs, with exact page-jump yellow text highlighting, SyncTeX click jump, and rectangle snip selection for AI input.
  - `components/RefSnippetsTab.jsx` — Visual **Ref Snippets** tab showing cropped rendered page snippets of matched paragraph chunks across local Reference PDFs, 1-sentence AI semantic labels, hybrid AI+Word ranking, 1-click **Expand Whole PDF**, and **+ AI Snip**.
  - `components/CompileTab.jsx` — 1-click compile, auto-package controls, clickable errors, and 1-Click AI Error Fixer (`Ask User Options First` + `Direct Auto-Fix` with printed `How AI Corrected This` report).
  - `components/HistoryTab.jsx` — Overleaf-style timeline, labels, color-coded diff viewer, restore, and JSON/Markdown/Git exports.
  - `components/GrammarPanel.jsx` — Whole-`.tex` grammar scan slide-over panel with jump-to-line & Apply / Apply All.
  - `components/Modals.jsx` — Collaborator Invite modal & Gemini Connection Settings modal.

## 3. Verification Checklist for Local Agent

After starting `npm start`, run the automated smoke-test suite:
```bash
npm run verify
# Or include live Gemini Direct checks:
node scripts/verify.js --with-ai
```
This verifies:
- `GET /api/health` returns `ok: true` with at least one LaTeX engine listed.
- `POST /api/compile` with `{"project":"demo-paper","mainFile":"main.tex"}` succeeds and returns live `pageMetrics`.
- Bidirectional SyncTeX round-trip (`POST /api/synctex/view` + `POST /api/synctex/edit`).
- `GET /api/export/zip?project=demo-paper` returns HTTP 200 with a valid ZIP archive strictly excluding `reference-pdfs/`.
- `GET /api/history/export?project=demo-paper&format=json` returns HTTP 200.
- `POST /api/refs/match-paragraph` indexes local `reference-pdfs/` and returns exact page/section jump matches.
