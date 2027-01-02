# TexFlow Studio — Local-First LaTeX IDE Powered by Native-PDF Gemini

![TexFlow Studio Hero Banner](./docs/showcase/texflow-hero-banner.jpg)

A local-first LaTeX IDE built with Node.js, React, CodeMirror 6, PDF.js, and Git — designed around the real academic paper-writing workflow: **outline concepts first in your target conference's style, then refine in Edit Mode with native-PDF Gemini context and visual reference snippets**.

---

## 25-Second Product Walkthrough

![TexFlow Studio Interactive Walkthrough](./docs/showcase/texflow-walkthrough.gif)

> **Watch / Download HD Video (1280×800, 30 fps H.264 MP4):** [docs/showcase/texflow-demo.mp4](./docs/showcase/texflow-demo.mp4)

---

## Why TexFlow Studio Is Special

### 1. Start with `.tex` + `.bib` + Target Conference → Automatic Top-10 Conference Corpus
When creating a new project, provide your initial `.tex`, `.bib`, and target conference (e.g., `NeurIPS`, `ICML`, `ICLR`, `CVPR`, `ACL`, `AAAI`, or any custom venue). TexFlow automatically downloads and converts the **top 10 most cited papers of that conference from the past 3 years** into text to guide **Outline / Organize Mode** (strictly excluded from Edit Mode and Export ZIP), while auto-fetching your cited `.bib` reference PDFs into a separate folder.

<table>
  <tr>
    <td width="50%">
      <img src="./docs/showcase/inapp-new-project-modal.png" alt="Create New Paper Project Modal" />
      <p align="center"><em>New Project onboarding: .tex + .bib + Target Conference</em></p>
    </td>
    <td width="50%">
      <img src="./docs/showcase/inapp-conference-corpus.png" alt="Top-10 Conference Reference Corpus" />
      <p align="center"><em>Target Conference Settings & Top-10 Cited Papers (Past 3 Years)</em></p>
    </td>
  </tr>
</table>

### 2. Three-Column Dockable Outline / Organize Mode (`Gemini Neon · High`)
Before jumping into line-by-line editing, organize your manuscript's argument structure in a **3-column freely dockable Outline Mode** (`Outline Blocks` | `Compiled PDF` | `Add Content & Links`):
- **Fine-grained `Neon High` concept parsing** (100% lossless verbatim LaTeX spans) breaks paragraphs and theorems into individual draggable concept cards.
- **Click any block → auto-scroll & yellow-highlight** the corresponding paragraph/equation/figure in the middle **Compiled PDF** column.
- **Drag blocks (or `Shift`/`Ctrl`-click groups)** to reorder or drop unneeded concepts into **Put Aside (Not Needed)**.
- **One-way directed skip connections (`A → B`)** rendered as curved SVG arrows let you tell Block A what to foreshadow, motivate, or reference about Block B.
- **Add Content (`Neon · High`)** generates new conference-styled blocks grounded in your `.tex`, `.bib` paper titles, and the conference's top 10 cited papers.
- **Background Whole-Paper Rewrite & Re-Parse** runs on the server (keeps running even if you switch projects!), automatically saves pre/post checkpoints in **History**, re-parses blocks, and recompiles your PDF.

![3-Column Dockable Outline Mode with Synced PDF Highlight](./docs/showcase/inapp-outline-mode.png)

<details>
<summary><strong>Preview: Multi-Block Group Selection & Dockable Outline-Safe History</strong></summary>
<br />
<img src="./docs/showcase/inapp-outline-history.png" alt="Outline Group Selection and Dockable History" />
<p><em>Shift/Ctrl+Click group selection + dockable History tab right inside Organize Mode (automatically saves your current block order without rewrite before restoring an earlier version's parsed outline).</em></p>
</details>

### 3. Visual Reference PDF Snippets + Passive Ranking + Native-PDF Gemini Chat
Click any paragraph in `.tex` to see **cropped visual snippets of the exact matching pages** from your local `reference-pdfs/` library (equations and tables intact), ranked by hybrid **1-sentence AI labels (`Neon · Med`) + word BM25 + direct pinpoint citations + internal `\ref{...}` resolution**. A **100% passive adaptation tracker** automatically updates ranking weights every 15 passive interactions (`+AI Snip`, rectangle snips, PDF expands/dwells, post-view edits, and skipped impressions). Open PDF tabs, `AI Label Chunks`, and `AI Match` pass the **actual native `.pdf` files** directly to Gemini.

![Visual Ref PDF Snippets and Native-PDF Gemini Chat](./docs/showcase/inapp-ref-snippets-and-chat.png)

### 4. Direct In-Place Highlight Editing + One-Click Compile & Interactive AI Error Fixer
Highlight any lines in `.tex` (`Ctrl+K`) to edit **only that exact span** in place — with reusable **Rewrite Presets**, read-only math/notation **Check Integrity**, **LaTeX Structural Guardrails**, **See Prompt**, and 1-click Undo — alongside one-click local compilation (`pdflatex` / `xelatex` / `lualatex` / `latexmk` / `tectonic`), automatic missing-package downloads, bidirectional **SyncTeX**, and interactive AI compile fixes.

![Highlight Editor, Compiled PDF, and One-Click Compile Fix](./docs/showcase/inapp-editor-and-compile.png)

### Project Poster

<p align="center">
  <img src="./docs/showcase/texflow-poster.png" alt="TexFlow Studio Poster" width="660" />
</p>

---

## Quick Start (Local Machine)

```bash
git clone https://github.com/warrenwong641/texflow-studio.git
cd texflow-studio
npm install
npm run build
npm start
# Open http://localhost:3456
```

For hot-reload development:
```bash
npm run dev
```

Run environment diagnostics (`node scripts/doctor.js`) or the automated verification suite (`npm run verify`) anytime.

## Key Features at a Glance

- **Outline / Organize Mode (`Gemini Neon · High`)**: 3-column dockable tabs (`Outline Blocks`, `Compiled PDF`, `Add Content & Links`, plus dockable `History`), lossless concept parsing, `Shift`/`Ctrl` group selection & edge auto-scroll, Put Aside tray, one-way directed skip connections, conference top-10 style corpus (past 3 years), background rewrite + re-parse + PDF recompile, and outline-safe History restore.
- **Persistent Per-Project Gemini Chat & Delta Context**: Reuses the same Gemini Web chat window across tools and model switches (`Neon` ↔ `Helium` ↔ `Carbon`) within each project, skips unchanged open tabs and already-uploaded native PDFs to cut repeat context, persists chat history across tab close/reopen, and renders LaTeX math (KaTeX) and GFM tables cleanly in chat replies.
- **Direct Highlight-Region AI Editing**: Edits only your selected span in place with Rewrite Presets, Read-Only Check Integrity, LaTeX Guardrails, See Prompt, and 1-click Undo.
- **Visual `Ref Snippets` + 100% Passive Adaptation**: Cropped original PDF paragraphs with 1-click **Expand Whole PDF** (yellow-highlighted), **`+AI Snip`**, **AI Label Chunks** (`Neon · Med`), **AI Match** (`Neon · Med`), and automatic passive weight updates every 15 signals.
- **Separate Reference PDF Library (Excluded from Export ZIP)**: Auto-fetches open-access reference PDFs into `reference-pdfs/<project>/`, highlights **Missing Ref PDFs** with `Gemini Neon (Low)` upload verification, supports adding papers by title/arXiv/DOI, provides per-file download icons, and excludes reference PDFs & conference corpus from **Export ZIP**.
- **One-Click LaTeX Compilation (`Ctrl+Enter`), Auto-Package Install & Overleaf-Style `→ PDF` Jump**: Supports `pdflatex`, `xelatex`, `lualatex`, `latexmk`, and `tectonic` with automatic missing `.sty`/`.cls` installation, bidirectional **SyncTeX** + `.tex`-content fallback (`→ PDF` button, `Ctrl+J`, `Ctrl+Click`, optional `Follow` cursor), and silent background compiling when a Compile tab is already open.
- **One-Click AI Compilation Error Fix**: Interactive **Ask User Options First** mode (with printed step-by-step fix walkthrough) or **Direct Auto-Fix** mode.
- **1-Click Whole-`.tex` Grammar Scan**: Auto-applies grammar/style fixes while preserving LaTeX commands & math and saves a labeled History milestone.
- **GitHub-Style Collaborator Branch & Pull Request Sync (`⎇ main`)**: Each co-author works on their own personal branch (`collab/<name>`), pushes & syncs with a shared GitHub repo, opens real GitHub (or local) Pull Requests into `main`, reviews color-coded LaTeX diffs & conflict checks inline, and merges into `main` in one click.
- **Overleaf-Style Git History & Per-Project Isolation**: Auto-save every 30 min & on tab close, named Milestones, color-coded diffs, export as **JSON / Markdown / Git `.bundle`**, and isolated per-project tab & Organize Mode state.

## Connecting Gemini Web (`gemini.google.com/app`) or Gemini API

Click the **Gemini** button in the top-right bar to choose from 3 modes:

1. **Gemini Web Direct (`pi` + `pi-gemini-app`)** — Connects directly in-process with 1-click Google OAuth, live quota readout, and synced Model & Thinking Effort pickers (`Neon`, `Helium`, `Carbon`, `Auto`). *(Community third-party adapter; see disclaimer in settings.)*
2. **Official Gemini API (`@google/genai`)** — Uses `GEMINI_API_KEY` via the official Interactions API (`gemini-helium`, `gemini-4-neon`, `gemini-4-carbon`).
3. **Gemini Web Direct Handoff (Zero Setup)** — Packs all open tabs into a structured prompt for manual paste with any `gemini.google.com/app` account.

## Copyright & License

**Copyright © 2026 Wong Shing Yin, Warren (`warrenwong641`). All rights reserved.**

This project is licensed for **non-commercial use only** (personal, educational, and non-commercial academic research). **Commercial use is strictly prohibited** without prior written permission from the copyright holder. See [LICENSE](./LICENSE) for full terms.
