import React, { useEffect, useRef, useState, useMemo } from 'react';
import { EditorState, StateEffect, StateField, Annotation } from '@codemirror/state';
import { EditorView, keymap, lineNumbers, highlightActiveLine, Decoration, ViewPlugin } from '@codemirror/view';
import { defaultKeymap, history as cmHistory, historyKeymap } from '@codemirror/commands';
import { searchKeymap, highlightSelectionMatches } from '@codemirror/search';
import { bracketMatching, StreamLanguage, syntaxHighlighting, HighlightStyle } from '@codemirror/language';
import { tags } from '@lezer/highlight';
import {
  Sparkles,
  BookOpen,
  X,
  Copy,
  ExternalLink,
  Loader2,
  Save,
  Wand2,
  Undo2,
  LogIn,
  Eye,
  Compass,
  Crosshair,
  ChevronLeft,
  ChevronRight,
  ShieldCheck,
  AlertTriangle,
  BookmarkPlus,
} from 'lucide-react';
import { api } from '../utils/api';

const BUILTIN_REWRITE_PRESETS = [
  {
    id: 'human-flow',
    label: 'Human Flow',
    prompt:
      'Rewrite in clear, natural human academic prose. Break dense stacked parentheticals into calm, readable sentences while keeping EVERY math symbol, equation, and \\cite/\\ref verbatim.',
  },
  {
    id: 'add-intuition',
    label: 'Add Intuition (解释)',
    prompt:
      'Add 1–2 concise plain-English intuitive lead-in sentences explaining the core idea before the formal definitions/equations. Preserve all formal notation, labels, and citations verbatim.',
  },
  {
    id: 'walkthrough',
    label: 'Walkthrough (文字解说)',
    prompt:
      'Write a clear prose walkthrough explaining the key takeaways of this theorem, table, or figure in connected sentences for human readers. Preserve every number, label, and citation exactly.',
  },
  {
    id: 'trim-15',
    label: 'Trim 15%',
    prompt:
      'Tighten phrasing by about 15% to save vertical space for a strict conference page limit without dropping any mathematical hypotheses, notation, or citations.',
  },
];

function extractLatexKeys(text, cmdRegex) {
  const keys = new Set();
  let m;
  while ((m = cmdRegex.exec(String(text || ''))) !== null) {
    m[1]
      .split(',')
      .map((k) => k.trim())
      .filter(Boolean)
      .forEach((k) => keys.add(k));
  }
  return keys;
}

/**
 * Deterministic LaTeX structural guardrail check:
 * flags dropped \cite, \label, \ref, or unbalanced \begin/\end environments after an AI edit.
 */
function checkLatexGuardrails(originalText, replacementText) {
  const warnings = [];
  const origCites = extractLatexKeys(originalText, /\\cite[a-zA-Z]*\{([^}]+)\}/g);
  const newCites = extractLatexKeys(replacementText, /\\cite[a-zA-Z]*\{([^}]+)\}/g);
  const droppedCites = [...origCites].filter((k) => !newCites.has(k));
  if (droppedCites.length > 0) {
    warnings.push(`Dropped citation(s): ${droppedCites.join(', ')}`);
  }

  const origLabels = extractLatexKeys(originalText, /\\label\{([^}]+)\}/g);
  const newLabels = extractLatexKeys(replacementText, /\\label\{([^}]+)\}/g);
  const droppedLabels = [...origLabels].filter((k) => !newLabels.has(k));
  if (droppedLabels.length > 0) {
    warnings.push(`Dropped \\label: ${droppedLabels.join(', ')}`);
  }

  const origRefs = extractLatexKeys(originalText, /\\(?:eq)?ref\{([^}]+)\}/g);
  const newRefs = extractLatexKeys(replacementText, /\\(?:eq)?ref\{([^}]+)\}/g);
  const droppedRefs = [...origRefs].filter((k) => !newRefs.has(k));
  if (droppedRefs.length > 0) {
    warnings.push(`Dropped \\ref: ${droppedRefs.join(', ')}`);
  }

  const beginCount = (String(replacementText || '').match(/\\begin\{[^}]+\}/g) || []).length;
  const endCount = (String(replacementText || '').match(/\\end\{[^}]+\}/g) || []).length;
  const origBegin = (String(originalText || '').match(/\\begin\{[^}]+\}/g) || []).length;
  const origEnd = (String(originalText || '').match(/\\end\{[^}]+\}/g) || []).length;
  if (origBegin === origEnd && beginCount !== endCount) {
    warnings.push(`Unbalanced \\begin{...} (${beginCount}) vs \\end{...} (${endCount})`);
  }

  return warnings;
}

function listLatexParagraphBlocks(doc) {
  const blocks = [];
  let docStartLine = 1;
  for (let l = 1; l <= doc.lines; l++) {
    if (/\\begin\{document\}/.test(doc.line(l).text)) {
      docStartLine = l + 1;
      break;
    }
  }
  let l = docStartLine;
  while (l <= doc.lines) {
    const txt = doc.line(l).text.trim();
    if (!txt || txt.startsWith('%') || /^\\(maketitle|bibliographystyle|bibliography|end\{document\})/.test(txt)) {
      l++;
      continue;
    }
    const startL = l;
    while (l <= doc.lines && doc.line(l).text.trim() !== '') {
      l++;
    }
    const endL = l - 1;
    const blockText = doc.sliceString(doc.line(startL).from, doc.line(endL).to).trim();
    if (blockText.length >= 25) {
      blocks.push({ startLine: startL, endLine: endL, from: doc.line(startL).from, to: doc.line(endL).to });
    }
  }
  return blocks;
}

const externalSyncAnnotation = Annotation.define();

// Lightweight custom LaTeX stream tokenizer for crisp syntax highlighting
const latexStreamLang = StreamLanguage.define({
  startState: () => ({ inMath: false }),
  token(stream, state) {
    if (stream.match(/^%.*/)) return 'comment';
    if (stream.match(/^\$\$/)) {
      state.inMath = !state.inMath;
      return 'operator';
    }
    if (stream.match(/^\$/)) {
      state.inMath = !state.inMath;
      return 'operator';
    }
    if (stream.match(/^\\[a-zA-Z@]+\*?/)) {
      const word = stream.current();
      if (/^\\(begin|end|section|subsection|subsubsection|documentclass|usepackage|input|include|bibliography|cite|ref|label|textbf|emph|title|author|maketitle)$/.test(word)) {
        return 'keyword';
      }
      return 'variableName';
    }
    if (stream.match(/^\\./)) return 'escape';
    if (stream.match(/^[{}[\]()]/)) return 'bracket';
    if (stream.match(/^[&^_~]/)) return 'operator';
    if (state.inMath) {
      stream.next();
      return 'number';
    }
    stream.next();
    return null;
  },
});

const latexHighlightStyle = HighlightStyle.define([
  { tag: tags.keyword, color: '#0f766e', fontWeight: '600' },
  { tag: tags.variableName, color: '#1d4ed8' },
  { tag: tags.comment, color: '#7c858e', fontStyle: 'italic' },
  { tag: tags.operator, color: '#c2410c', fontWeight: '600' },
  { tag: tags.number, color: '#b45309' },
  { tag: tags.bracket, color: '#64748b' },
  { tag: tags.escape, color: '#c2410c' },
]);

const setErrorLinesEffect = StateEffect.define();
const errorLinesField = StateField.define({
  create: () => Decoration.none,
  update(decos, tr) {
    for (const e of tr.effects) {
      if (e.is(setErrorLinesEffect)) return e.value;
    }
    return decos.map(tr.changes);
  },
  provide: (f) => EditorView.decorations.from(f),
});

const setJumpLineEffect = StateEffect.define();
const jumpLineField = StateField.define({
  create: () => Decoration.none,
  update(decos, tr) {
    for (const e of tr.effects) {
      if (e.is(setJumpLineEffect)) return e.value;
    }
    return decos.map(tr.changes);
  },
  provide: (f) => EditorView.decorations.from(f),
});

export default function TexEditorTab({
  project,
  tab,
  content,
  dirty,
  compileErrors = [],
  references = { citations: [], pdfs: [] },
  jumpTarget,
  onClearJump,
  onChange,
  onSave,
  onCompile,
  onCloseTab,
  onOpenRefPdf,
  onFetchMissingRef,
  onOpenRefSnippets,
  onActiveParagraphChange,
  onLocateInPdf,
  onOpenAiSettings,
  aiSettings,
  aiAttachments = [],
  onRemoveAttachment,
  onClearAttachments,
  onUpdateModelEffort,
  collectOpenTabs,
  onNotify,
  onCursorLineChange,
}) {
  const hostRef = useRef(null);
  const viewRef = useRef(null);
  const jumpClearTimerRef = useRef(null);
  const onChangeRef = useRef(onChange);
  const onSaveRef = useRef(onSave);
  const onCompileRef = useRef(onCompile);
  const onCloseTabRef = useRef(onCloseTab);
  const onCursorRef = useRef(onCursorLineChange);
  const onLocateInPdfRef = useRef(onLocateInPdf);
  onChangeRef.current = onChange;
  onSaveRef.current = onSave;
  onCompileRef.current = onCompile;
  onCloseTabRef.current = onCloseTab;
  onCursorRef.current = onCursorLineChange;
  onLocateInPdfRef.current = onLocateInPdf;

  const [autoFollowPdf, setAutoFollowPdf] = useState(false);
  const autoFollowTimerRef = useRef(null);

  const triggerLocateInPdf = (explicitPos = null, opts = {}) => {
    if (!tab.path.endsWith('.tex')) return;
    const view = viewRef.current;
    if (!view) return;
    const doc = view.state.doc;
    const sel = view.state.selection.main;
    const pos = typeof explicitPos === 'number' ? Math.max(0, Math.min(doc.length, explicitPos)) : sel.head;
    const lineObj = doc.lineAt(pos);
    const line = lineObj.number;
    const column = Math.max(1, pos - lineObj.from + 1);

    // Use highlighted selection if user highlighted text (and wasn't Ctrl+Clicking elsewhere), else current line
    const selectedRaw =
      explicitPos === null && !sel.empty ? view.state.sliceDoc(sel.from, sel.to).trim() : '';
    const texText = selectedRaw || lineObj.text.trim();

    // Extract enclosing paragraph for rich content-matching fallback
    let startL = line;
    let endL = line;
    while (startL > 1 && doc.line(startL - 1).text.trim() !== '') startL--;
    while (endL < doc.lines && doc.line(endL + 1).text.trim() !== '') endL++;
    const paragraphText = doc.sliceString(doc.line(startL).from, doc.line(endL).to).trim().slice(0, 1200);

    onLocateInPdfRef.current?.({
      texFile: tab.path,
      line,
      column,
      texText: texText.slice(0, 400),
      paragraphText,
      silent: Boolean(opts.silent),
    });
  };

  const [selectionInfo, setSelectionInfo] = useState(null);
  const [lockedSelection, setLockedSelection] = useState(null);
  const [regionOpen, setRegionOpen] = useState(false);
  const [instruction, setInstruction] = useState('');
  const [aiLoading, setAiLoading] = useState(false);
  const [lastDirectEdit, setLastDirectEdit] = useState(null); // { from, originalText, replacementText, startLine, endLine, explanation, model, effort, guardrails }
  const [integrityReport, setIntegrityReport] = useState(null);
  const [integrityLoading, setIntegrityLoading] = useState(false);
  const [customPresets, setCustomPresets] = useState(() => {
    try {
      const raw = localStorage.getItem('texflow-rewrite-presets');
      return raw ? JSON.parse(raw) : [];
    } catch {
      return [];
    }
  });
  const [drawerError, setDrawerError] = useState('');
  const [promptPreview, setPromptPreview] = useState(null); // { systemInstruction, userPrompt, contextSummary, estimatedTokens }
  const [showPrompt, setShowPrompt] = useState(false);
  const [promptLoading, setPromptLoading] = useState(false);
  const [authNeededMsg, setAuthNeededMsg] = useState('');
  const [handoffPrompt, setHandoffPrompt] = useState('');
  const [handoffPaste, setHandoffPaste] = useState('');

  // Live paragraph -> local Reference PDF matches (Level A instant + Level B AI Grounded)
  const [cursorParagraph, setCursorParagraph] = useState(null); // { text, sectionTitle, startLine, endLine }
  const [refMatches, setRefMatches] = useState([]);
  const [refMatchMode, setRefMatchMode] = useState('local-instant');
  const [refMatchAiLoading, setRefMatchAiLoading] = useState(false);
  const matchTimerRef = useRef(null);

  // Effective selection survives pane switches / PDF snipping while the drawer is open
  const activeSelection = selectionInfo || lockedSelection;

  useEffect(() => {
    if (selectionInfo && regionOpen) {
      setLockedSelection(selectionInfo);
    }
  }, [selectionInfo, regionOpen]);

  const openRegionDrawer = () => {
    if (selectionInfo) setLockedSelection(selectionInfo);
    setDrawerError('');
    setRegionOpen(true);
  };

  const closeRegionDrawer = () => {
    setRegionOpen(false);
    setLockedSelection(null);
    setDrawerError('');
  };

  const isApi = aiSettings?.provider === 'gemini-api';
  const currentModel = isApi
    ? aiSettings?.apiModel || 'gemini-helium'
    : (aiSettings?.piModel || 'gemini-app/gemini-neon').replace(/^gemini-app\//, '');
  const currentEffort = aiSettings?.reasoningEffort || 'medium';

  // Extract \cite{...} keys in current document (both downloaded and missing PDFs)
  const { linkedCitationsInDoc, missingCitationsInDoc } = useMemo(() => {
    const foundKeys = new Set();
    const rx = /\\cite[a-zA-Z]*(?:\[[^\]]*\])?\{([^}]+)\}/g;
    let m;
    while ((m = rx.exec(content || '')) !== null) {
      m[1]
        .split(',')
        .map((k) => k.trim())
        .filter(Boolean)
        .forEach((k) => foundKeys.add(k));
    }
    const allCits = references?.citations || [];
    const byKeyLower = new Map(allCits.map((c) => [c.key.toLowerCase(), c]));
    const linked = [];
    const missing = [];
    for (const k of foundKeys) {
      const cit = byKeyLower.get(k.toLowerCase());
      if (cit && cit.pdfPath) {
        linked.push(cit);
      } else if (cit) {
        missing.push({ ...cit, missingFromBib: false });
      } else {
        missing.push({ key: k, title: k, pdfPath: null, missingFromBib: true });
      }
    }
    return { linkedCitationsInDoc: linked, missingCitationsInDoc: missing };
  }, [content, references]);

  // Mount CodeMirror 6 instance once per tab path
  useEffect(() => {
    if (!hostRef.current) return;

    const selectionPlugin = ViewPlugin.fromClass(
      class {
        update(update) {
          if (update.selectionSet || update.docChanged) {
            const sel = update.state.selection.main;
            const doc = update.state.doc;
            const lineNum = doc.lineAt(sel.head).number;
            onCursorRef.current?.(tab.path, lineNum);

            // Extract current paragraph & enclosing \section/\subsection for live Ref PDF matching
            if (tab.path.endsWith('.tex')) {
              let startL = lineNum;
              let endL = lineNum;
              while (startL > 1 && doc.line(startL - 1).text.trim() !== '') startL--;
              while (endL < doc.lines && doc.line(endL + 1).text.trim() !== '') endL++;
              const paraText = doc.sliceString(doc.line(startL).from, doc.line(endL).to).trim();
              let secTitle = '';
              for (let l = startL; l >= 1; l--) {
                const txt = doc.line(l).text;
                const sm = txt.match(/\\(?:sub)*section\*?\{([^}]+)\}/);
                if (sm) {
                  secTitle = sm[1];
                  break;
                }
                if (/\\begin\{abstract\}/.test(txt)) {
                  secTitle = 'Abstract';
                  break;
                }
              }
              setCursorParagraph((prev) =>
                prev && prev.startLine === startL && prev.endLine === endL && prev.text === paraText
                  ? prev
                  : { text: paraText, sectionTitle: secTitle, startLine: startL, endLine: endL }
              );
            }

            if (sel.empty) {
              setSelectionInfo(null);
            } else {
              const selectedText = update.state.sliceDoc(sel.from, sel.to);
              if (selectedText.trim().length > 0) {
                const startLine = update.state.doc.lineAt(sel.from).number;
                const endLine = update.state.doc.lineAt(sel.to).number;
                setSelectionInfo({
                  from: sel.from,
                  to: sel.to,
                  startLine,
                  endLine,
                  text: selectedText,
                });
              } else {
                setSelectionInfo(null);
              }
            }
          }
        }
      }
    );

    const state = EditorState.create({
      doc: content || '',
      extensions: [
        lineNumbers(),
        highlightActiveLine(),
        cmHistory(),
        bracketMatching(),
        highlightSelectionMatches(),
        latexStreamLang,
        syntaxHighlighting(latexHighlightStyle),
        EditorView.lineWrapping,
        errorLinesField,
        jumpLineField,
        selectionPlugin,
        keymap.of([
          ...defaultKeymap,
          ...historyKeymap,
          ...searchKeymap,
          {
            key: 'Mod-s',
            run: () => {
              onSaveRef.current?.(tab.path);
              return true;
            },
          },
          {
            key: 'Mod-Enter',
            run: () => {
              onCompileRef.current?.();
              return true;
            },
          },
          {
            key: 'Mod-k',
            run: () => {
              setRegionOpen(true);
              return true;
            },
          },
          {
            key: 'Mod-j',
            run: () => {
              triggerLocateInPdf(null);
              return true;
            },
          },
          {
            key: 'Mod-w',
            run: () => {
              onCloseTabRef.current?.(tab.id);
              return true;
            },
          },
          {
            key: 'Alt-w',
            run: () => {
              onCloseTabRef.current?.(tab.id);
              return true;
            },
          },
        ]),
        EditorView.domEventHandlers({
          mousedown(event, view) {
            if (!tab.path.endsWith('.tex')) return false;
            if ((event.ctrlKey || event.metaKey) && event.button === 0 && !event.shiftKey) {
              const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
              if (pos !== null) {
                event.preventDefault();
                triggerLocateInPdf(pos);
                return true;
              }
            }
            return false;
          },
        }),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            const isExternal = update.transactions.some((tr) => tr.annotation(externalSyncAnnotation));
            if (!isExternal) {
              onChangeRef.current?.(tab.path, update.state.doc.toString());
            }
          }
        }),
      ],
    });

    const view = new EditorView({ state, parent: hostRef.current });
    viewRef.current = view;

    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, [tab.path]);

  // Optional Overleaf-style Auto-Follow: when toggled ON, smoothly jump Compiled PDF as cursor moves paragraphs
  useEffect(() => {
    if (!autoFollowPdf || !tab.path.endsWith('.tex') || !cursorParagraph?.startLine) return;
    if (autoFollowTimerRef.current) clearTimeout(autoFollowTimerRef.current);
    autoFollowTimerRef.current = setTimeout(() => {
      triggerLocateInPdf(null, { silent: true });
    }, 450);
    return () => {
      if (autoFollowTimerRef.current) clearTimeout(autoFollowTimerRef.current);
    };
  }, [autoFollowPdf, cursorParagraph?.startLine, tab.path]);

  // Sync external edits (collaborators, AI fixes, initial load, history restore) without marking dirty
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const currentDoc = view.state.doc.toString();
    if (content !== undefined && content !== currentDoc) {
      view.dispatch({
        changes: { from: 0, to: currentDoc.length, insert: content },
        annotations: externalSyncAnnotation.of(true),
      });
    }
  }, [content]);

  // Highlight compiler error lines inside this file
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const fileErrors = compileErrors.filter(
      (e) => e.file === tab.path || tab.path.endsWith(`/${e.file}`)
    );
    const decos = [];
    for (const err of fileErrors) {
      if (err.line >= 1 && err.line <= view.state.doc.lines) {
        const lineInfo = view.state.doc.line(err.line);
        decos.push(Decoration.line({ class: 'cm-error-line' }).range(lineInfo.from));
      }
    }
    decos.sort((a, b) => a.from - b.from);
    view.dispatch({ effects: setErrorLinesEffect.of(Decoration.set(decos)) });
  }, [compileErrors, tab.path, content]);

  // Jump to line when clicking an error, grammar issue, or SyncTeX double-click on Compiled PDF
  useEffect(() => {
    if (!jumpTarget || jumpTarget.file !== tab.path) return;
    const view = viewRef.current;
    if (!view) return;
    // Wait one tick if this tab just mounted and content hasn't synced into CodeMirror yet
    if (view.state.doc.length === 0 && (content || '').length > 0) return;
    const targetLine = Math.max(1, Math.min(jumpTarget.line || 1, view.state.doc.lines));
    const info = view.state.doc.line(targetLine);
    const jumpDeco = Decoration.set([Decoration.line({ class: 'cm-jump-line' }).range(info.from)]);

    // Reset any accidental ancestor scroll before moving caret + centering inside .cm-scroller
    const resetAncestors = () => {
      let el = hostRef.current;
      while (el && el !== document.body) {
        if (el.scrollTop !== 0 && !el.classList.contains('cm-scroller')) el.scrollTop = 0;
        if (el.scrollLeft !== 0 && !el.classList.contains('cm-scroller')) el.scrollLeft = 0;
        el = el.parentElement;
      }
    };

    view.dispatch({
      selection: { anchor: info.from },
      effects: [
        setJumpLineEffect.of(jumpDeco),
        EditorView.scrollIntoView(info.from, { y: 'center' }),
      ],
    });
    try {
      view.contentDOM.focus({ preventScroll: true });
    } catch {
      view.focus();
    }
    requestAnimationFrame(() => {
      resetAncestors();
      if (viewRef.current === view) {
        const clampedPos = Math.min(info.from, view.state.doc.length);
        view.dispatch({ effects: EditorView.scrollIntoView(clampedPos, { y: 'center' }) });
      }
    });
    onClearJump?.();

    if (jumpClearTimerRef.current) clearTimeout(jumpClearTimerRef.current);
    jumpClearTimerRef.current = setTimeout(() => {
      if (viewRef.current === view) {
        view.dispatch({ effects: setJumpLineEffect.of(Decoration.none) });
      }
      jumpClearTimerRef.current = null;
    }, 2200);
  }, [jumpTarget, tab.path, content]);

  useEffect(() => {
    return () => {
      if (jumpClearTimerRef.current) clearTimeout(jumpClearTimerRef.current);
    };
  }, []);

  // Notify App whenever the active paragraph changes so Ref Snippets tab stays live-synced!
  useEffect(() => {
    if (tab.path.endsWith('.tex') && cursorParagraph?.text) {
      onActiveParagraphChange?.({
        file: tab.path,
        ...cursorParagraph,
      });
    }
  }, [tab.path, cursorParagraph, onActiveParagraphChange]);

  // Debounced Level-A instant local Reference PDF matching whenever cursor moves to a new paragraph
  useEffect(() => {
    if (!tab.path.endsWith('.tex') || !cursorParagraph?.text || cursorParagraph.text.length < 30) {
      return;
    }
    if ((references?.pdfs?.length || 0) === 0) {
      setRefMatches([]);
      return;
    }
    if (matchTimerRef.current) clearTimeout(matchTimerRef.current);
    matchTimerRef.current = setTimeout(() => {
      api
        .matchParagraphRefs(project, {
          paragraphText: cursorParagraph.text,
          sectionTitle: cursorParagraph.sectionTitle,
          limit: 4,
          useAi: false,
        })
        .then((res) => {
          if (res?.ok) {
            setRefMatches(res.matches || []);
            setRefMatchMode(res.mode || 'local-instant');
          }
        })
        .catch(() => {});
    }, 420);

    return () => {
      if (matchTimerRef.current) clearTimeout(matchTimerRef.current);
    };
  }, [project, tab.path, cursorParagraph, references?.pdfs?.length]);

  const handleGroundedAiRefMatch = async () => {
    const paraText = activeSelection?.text || cursorParagraph?.text || '';
    if (!paraText || paraText.length < 20) {
      onNotify?.('Place your cursor inside a paragraph first to find matching reference pages.', 'info');
      return;
    }
    setRefMatchAiLoading(true);
    try {
      const res = await api.matchParagraphRefs(project, {
        paragraphText: paraText,
        sectionTitle: cursorParagraph?.sectionTitle || '',
        limit: 4,
        useAi: true,
      });
      if (res?.ok) {
        setRefMatches(res.matches || []);
        setRefMatchMode(res.mode || 'gemini-grounded');
        if ((res.matches || []).length > 0) {
          notifyOrFallback(`Found ${res.matches.length} exact local reference page(s) via Gemini.`, 'success');
        }
      }
    } catch (err) {
      onNotify?.(err.message, 'error');
    } finally {
      setRefMatchAiLoading(false);
    }
  };

  const notifyOrFallback = (m, k) => onNotify?.(m, k);

  // Directly apply replacement text into the highlighted section in-place
  const applyReplacementDirectly = (snap, replacementText, explanation = '', meta = {}) => {
    const view = viewRef.current;
    if (!view || !snap || replacementText === undefined) return false;

    const currentDoc = view.state.doc.toString();
    let from = snap.from;
    let to = snap.to;

    if (currentDoc.slice(from, to) !== snap.text) {
      const foundIdx = currentDoc.indexOf(snap.text);
      if (foundIdx === -1) {
        onNotify?.('Original highlighted text changed while Gemini was working; please re-highlight and retry.', 'error');
        return false;
      }
      from = foundIdx;
      to = foundIdx + snap.text.length;
    }

    view.dispatch({
      changes: { from, to, insert: replacementText },
      selection: { anchor: from, head: from + replacementText.length },
      scrollIntoView: true,
    });

    const updated = view.state.doc.toString();
    onChange?.(tab.path, updated);
    onSave?.(tab.path, updated, {
      silent: true,
      snapshotMessage: `Gemini edited ${tab.path} (L${snap.startLine}-L${snap.endLine})`,
      source: 'ai-region',
    });

    const guardrails = checkLatexGuardrails(snap.text, replacementText);
    setLastDirectEdit({
      from,
      originalText: snap.text,
      replacementText,
      startLine: snap.startLine,
      endLine: snap.endLine,
      explanation,
      model: meta.model || currentModel,
      effort: meta.effort || currentEffort,
      guardrails,
    });
    // Keep lockedSelection synced to the newly edited span so follow-up prompts work immediately!
    const newStartLine = view.state.doc.lineAt(from).number;
    const newEndLine = view.state.doc.lineAt(from + replacementText.length).number;
    setLockedSelection({
      from,
      to: from + replacementText.length,
      startLine: newStartLine,
      endLine: newEndLine,
      text: replacementText,
    });
    setInstruction('');
    setDrawerError('');
    if (guardrails.length > 0) {
      onNotify?.(`Edited lines ${snap.startLine}–${snap.endLine} (guardrail warning: ${guardrails[0]})`, 'info');
    } else {
      onNotify?.(`Gemini directly edited lines ${snap.startLine}–${snap.endLine} in ${tab.path}.`, 'success');
    }
    return true;
  };

  // Step paragraph-by-paragraph through .tex document for focused human rewriting
  const stepParagraph = (direction) => {
    const view = viewRef.current;
    if (!view) return;
    const doc = view.state.doc;
    const blocks = listLatexParagraphBlocks(doc);
    if (blocks.length === 0) return;

    const curLine = doc.lineAt(view.state.selection.main.head).number;
    let targetIdx = blocks.findIndex((b) => curLine >= b.startLine && curLine <= b.endLine);
    if (targetIdx === -1) {
      targetIdx = direction > 0 ? blocks.findIndex((b) => b.startLine > curLine) : blocks.length - 1;
      if (targetIdx === -1) targetIdx = 0;
    } else {
      targetIdx = (targetIdx + direction + blocks.length) % blocks.length;
    }

    const chosen = blocks[targetIdx];
    view.dispatch({
      selection: { anchor: chosen.from, head: chosen.to },
      scrollIntoView: true,
    });
    view.focus();
  };

  // Save current instruction as a reusable preset pill
  const handleSaveCustomPreset = () => {
    const promptText = instruction.trim();
    if (!promptText) {
      onNotify?.('Type an instruction in the prompt box first to save it as a preset.', 'info');
      return;
    }
    const name = window.prompt('Short preset button name (e.g. "Abstract Polish"):');
    if (!name || !name.trim()) return;
    const next = [...customPresets, { id: `custom-${Date.now()}`, label: name.trim(), prompt: promptText }];
    setCustomPresets(next);
    try {
      localStorage.setItem('texflow-rewrite-presets', JSON.stringify(next));
    } catch {}
    onNotify?.(`Saved rewrite preset "${name.trim()}".`, 'success');
  };

  const handleDeleteCustomPreset = (id) => {
    const next = customPresets.filter((p) => p.id !== id);
    setCustomPresets(next);
    try {
      localStorage.setItem('texflow-rewrite-presets', JSON.stringify(next));
    } catch {}
  };

  // Read-only Math, Notation & Forward-Ref Integrity Audit (never overwrites user's prose!)
  const handleCheckIntegrity = async () => {
    const targetSel = selectionInfo || lockedSelection || (cursorParagraph ? {
      text: cursorParagraph.text,
      startLine: cursorParagraph.startLine,
      endLine: cursorParagraph.endLine,
    } : null);
    if (!targetSel?.text) {
      onNotify?.('Highlight or place cursor inside a paragraph first.', 'info');
      return;
    }
    setRegionOpen(true);
    setIntegrityLoading(true);
    setIntegrityReport(null);
    setDrawerError('');
    try {
      const res = await api.checkIntegrity(project, {
        openTabs: collectOpenTabs(),
        targetFile: tab.path,
        selectedText: targetSel.text,
        startLine: targetSel.startLine,
        endLine: targetSel.endLine,
        model: currentModel,
        effort: currentEffort,
      });
      if (res.handoff) {
        onNotify?.('Switch to Gemini Web Direct to run read-only Integrity Check.', 'info');
      } else {
        setIntegrityReport({ ...res.parsed, model: res.model, effort: res.effort });
      }
    } catch (err) {
      setDrawerError(err.message);
      onNotify?.(err.message, 'error');
    } finally {
      setIntegrityLoading(false);
    }
  };

  const undoLastDirectEdit = () => {
    const view = viewRef.current;
    if (!view || !lastDirectEdit) return;
    const currentDoc = view.state.doc.toString();
    let from = lastDirectEdit.from;
    let to = from + lastDirectEdit.replacementText.length;

    if (currentDoc.slice(from, to) !== lastDirectEdit.replacementText) {
      const idx = currentDoc.indexOf(lastDirectEdit.replacementText);
      if (idx === -1) {
        onNotify?.('Could not locate applied edit to undo (use Ctrl+Z in the editor).', 'info');
        setLastDirectEdit(null);
        return;
      }
      from = idx;
      to = idx + lastDirectEdit.replacementText.length;
    }

    view.dispatch({
      changes: { from, to, insert: lastDirectEdit.originalText },
      selection: { anchor: from, head: from + lastDirectEdit.originalText.length },
      scrollIntoView: true,
    });

    const updated = view.state.doc.toString();
    onChange?.(tab.path, updated);
    onSave?.(tab.path, updated, {
      silent: true,
      snapshotMessage: `Reverted Gemini edit on ${tab.path} (L${lastDirectEdit.startLine}-L${lastDirectEdit.endLine})`,
      source: 'edit',
    });
    setLastDirectEdit(null);
    onNotify?.('Reverted Gemini section edit.', 'info');
  };

  const handleTogglePromptInspector = async () => {
    if (showPrompt) {
      setShowPrompt(false);
      return;
    }
    setShowPrompt(true);
    if (!activeSelection) return;
    setPromptLoading(true);
    try {
      const res = await api.editHighlightRegion(project, {
        openTabs: collectOpenTabs(),
        targetFile: tab.path,
        selectedText: activeSelection.text,
        startLine: activeSelection.startLine,
        endLine: activeSelection.endLine,
        instruction: instruction.trim() || '(your prompt will appear here)',
        previewOnly: true,
      });
      if (res?.sentPrompt) {
        setPromptPreview({
          ...res.sentPrompt,
          contextSummary: res.contextSummary || [],
          estimatedTokens: res.estimatedTokens || 0,
        });
      }
    } catch (err) {
      onNotify?.(err.message, 'error');
    } finally {
      setPromptLoading(false);
    }
  };

  const triggerRegionAi = async (customPrompt) => {
    const targetSel = selectionInfo || lockedSelection;
    if (!targetSel) {
      setDrawerError('Highlight a region of LaTeX text in the editor first.');
      onNotify?.('Highlight a region of LaTeX text first.', 'info');
      return;
    }
    const snap = { ...targetSel };
    setLockedSelection(snap);
    const promptText =
      (customPrompt ?? instruction).trim() ||
      'Improve clarity, grammar, and LaTeX formatting of this highlighted region.';
    setRegionOpen(true);
    setAiLoading(true);
    setDrawerError('');
    setAuthNeededMsg('');
    setHandoffPrompt('');
    setHandoffPaste('');
    setLastDirectEdit(null);

    try {
      const openTabs = collectOpenTabs();
      const res = await api.editHighlightRegion(project, {
        openTabs,
        targetFile: tab.path,
        selectedText: snap.text,
        startLine: snap.startLine,
        endLine: snap.endLine,
        instruction: promptText,
        attachments: aiAttachments.map((a) => ({ label: a.label, dataUrl: a.dataUrl })),
        model: currentModel,
        effort: currentEffort,
      });

      if (aiAttachments.length > 0 && !res.handoff) {
        onClearAttachments?.();
      }

      if (res?.sentPrompt) {
        setPromptPreview({
          ...res.sentPrompt,
          contextSummary: res.contextSummary || [],
          estimatedTokens: res.estimatedTokens || 0,
        });
      }

      if (res.handoff) {
        setHandoffPrompt(res.readyPrompt);
        onNotify?.('Manual Web Handoff mode is selected. Switch to Gemini Web Direct for instant in-place edits.', 'info');
      } else {
        const replacement = res.parsed?.replacement ?? res.rawText ?? '';
        const explanation = res.parsed?.explanation ?? '';
        if (!replacement) {
          throw new Error('Gemini returned an empty replacement for this selection.');
        }
        applyReplacementDirectly(snap, replacement, explanation, { model: res.model, effort: res.effort });
      }
    } catch (err) {
      const msg = err?.message || 'Direct edit request failed.';
      if (/not signed in|API Key/i.test(msg)) {
        setAuthNeededMsg(msg);
      } else {
        setDrawerError(msg);
      }
      onNotify?.(msg, 'error');
    } finally {
      setAiLoading(false);
    }
  };

  const handleParseHandoff = async () => {
    if (!handoffPaste.trim() || !activeSelection) return;
    const snap = { ...activeSelection };
    try {
      const res = await api.parseHandoff(handoffPaste);
      const replacement = res.parsed?.replacement ?? handoffPaste.trim();
      const explanation = res.parsed?.explanation ?? 'Applied from Gemini Web response.';
      applyReplacementDirectly(snap, replacement, explanation);
      setHandoffPrompt('');
      setHandoffPaste('');
    } catch {
      applyReplacementDirectly(snap, handoffPaste.trim(), 'Applied pasted text from Gemini Web.');
      setHandoffPrompt('');
      setHandoffPaste('');
    }
  };

  return (
    <div className="editor-container">
      <div className="editor-subbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <span className="mono" style={{ fontWeight: 600, color: 'var(--text-primary)' }}>
            {tab.path}
          </span>
          {dirty ? (
            <button
              type="button"
              className="btn btn-sm btn-soft"
              onClick={() => onSave?.(tab.path)}
              title="Save and snapshot to history (Ctrl+S)"
            >
              <Save size={11} /> Save
            </button>
          ) : (
            <span className="badge badge-success">Saved</span>
          )}

          {tab.path.endsWith('.tex') && (
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
              <button
                type="button"
                className="btn btn-sm btn-soft"
                style={{ height: 22, padding: '0 8px', fontSize: 11, fontWeight: 600 }}
                title="Go to current .tex line/selection in Compiled PDF (Shortcut: Ctrl+J or Ctrl+Click any line)"
                onClick={() => triggerLocateInPdf(null)}
              >
                <Crosshair size={11} /> → PDF
              </button>
              <button
                type="button"
                className={`btn btn-sm ${autoFollowPdf ? 'btn-primary' : 'btn-ghost'}`}
                style={{ height: 22, padding: '0 6px', fontSize: 10.5 }}
                title={
                  autoFollowPdf
                    ? 'Auto-follow ON: Compiled PDF follows your cursor paragraph (click to disable)'
                    : 'Turn ON to make Compiled PDF automatically follow your cursor paragraph'
                }
                onClick={() => setAutoFollowPdf((v) => !v)}
              >
                {autoFollowPdf ? 'Follow: On' : 'Follow'}
              </button>
            </div>
          )}

          {(linkedCitationsInDoc.length > 0 || missingCitationsInDoc.length > 0) && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 4, marginLeft: 4, flexWrap: 'wrap' }}>
              <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>Ref PDFs:</span>
              {missingCitationsInDoc.map((cit) => (
                <button
                  key={`missing-${cit.key}`}
                  type="button"
                  className="btn btn-sm"
                  style={{
                    height: 22,
                    padding: '0 7px',
                    fontSize: 11,
                    borderColor: 'var(--warning, #d97706)',
                    color: 'var(--warning, #d97706)',
                  }}
                  title={
                    cit.missingFromBib
                      ? `Missing from .bib & PDF library: \\cite{${cit.key}} — click to open Ref PDFs sidebar`
                      : `Missing PDF for ${cit.key} (${cit.title}) — click to fetch PDF`
                  }
                  onClick={() => onFetchMissingRef?.(cit)}
                >
                  <AlertTriangle size={11} />
                  {cit.key}
                  <span style={{ fontSize: 9.5, opacity: 0.85 }}>(missing)</span>
                </button>
              ))}
              {linkedCitationsInDoc.map((cit) => (
                <button
                  key={cit.key}
                  type="button"
                  className="btn btn-sm"
                  style={{ height: 22, padding: '0 7px', fontSize: 11 }}
                  title={`One-click open ${cit.pdfName || cit.pdfPath} (${cit.title})`}
                  onClick={() => onOpenRefPdf?.(cit.pdfPath, cit.title)}
                >
                  <BookOpen size={11} style={{ color: 'var(--warm)' }} />
                  {cit.key}
                </button>
              ))}
            </div>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
          {tab.path.endsWith('.tex') && (
            <>
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }} title="Step paragraph-by-paragraph through this .tex file">
                <button
                  type="button"
                  className="btn btn-sm"
                  style={{ height: 22, padding: '0 5px', fontSize: 11 }}
                  title="Select previous paragraph"
                  onClick={() => stepParagraph(-1)}
                >
                  <ChevronLeft size={11} /> ¶
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  style={{ height: 22, padding: '0 5px', fontSize: 11 }}
                  title="Select next paragraph"
                  onClick={() => stepParagraph(1)}
                >
                  ¶ <ChevronRight size={11} />
                </button>
              </div>
            </>
          )}
          {activeSelection && (
            <button
              type="button"
              className="btn btn-sm btn-warm"
              onClick={() => (regionOpen ? closeRegionDrawer() : openRegionDrawer())}
              title="Ask Gemini to directly edit ONLY the highlighted region"
            >
              <Sparkles size={12} />
              Edit Highlight (L{activeSelection.startLine}–{activeSelection.endLine})
            </button>
          )}
        </div>
      </div>

      {/* Live Local Reference Paper Section/Page Jump Strip */}
      {tab.path.endsWith('.tex') && (references?.pdfs?.length || 0) > 0 && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            padding: '4px 10px',
            borderBottom: '1px solid var(--border-subtle)',
            background: 'var(--bg-subtle)',
            flexShrink: 0,
          }}
        >
          <span
            style={{
              fontSize: 10.5,
              fontWeight: 700,
              color: 'var(--text-muted)',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              flexShrink: 0,
            }}
            title="Auto-matched exact pages & sections from your local reference-pdfs/ library for the paragraph under your cursor"
          >
            <Compass size={11} style={{ color: 'var(--accent)' }} />
            {refMatchMode === 'gemini-grounded' ? 'AI Refs:' : 'Ref Pages:'}
          </span>

          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 5,
              flex: 1,
              minWidth: 0,
              overflowX: 'auto',
            }}
          >
            {refMatches.length === 0 ? (
              <span style={{ fontSize: 10.5, color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
                Click inside a paragraph to auto-match local reference PDF pages
              </span>
            ) : (
              refMatches.map((m) => (
                <button
                  key={m.chunkId}
                  type="button"
                  className={`btn btn-sm ${m.isCited ? 'btn-soft' : ''}`}
                  style={{
                    height: 21,
                    padding: '0 7px',
                    fontSize: 10.5,
                    flexShrink: 0,
                    maxWidth: 210,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                  title={`${m.paperTitle}\nPage ${m.pageNumber} · ${m.section}\n${m.reason || ''}${m.writingTip ? `\nStyle tip: ${m.writingTip}` : ''}`}
                  onClick={() =>
                    onOpenRefPdf?.(m.pdfPath, m.paperTitle, {
                      pageNumber: m.pageNumber,
                      highlightText: m.anchorText,
                      section: m.section,
                    })
                  }
                >
                  <BookOpen size={10} style={{ color: 'var(--warm)', flexShrink: 0 }} />
                  <span className="mono" style={{ fontWeight: 600 }}>
                    {m.citationKey}
                  </span>
                  <span style={{ opacity: 0.75 }}>p.{m.pageNumber}</span>
                  {m.section && (
                    <span style={{ opacity: 0.75, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                      · {m.section.slice(0, 18)}
                    </span>
                  )}
                </button>
              ))
            )}
          </div>

          <button
            type="button"
            className="btn btn-sm"
            style={{ height: 21, padding: '0 7px', fontSize: 10.5, flexShrink: 0 }}
            title="Open visual Ref Snippets tab showing cropped PDF paragraphs from multiple reference papers"
            onClick={() => onOpenRefSnippets?.()}
          >
            Snippets
          </button>

          <button
            type="button"
            className="btn btn-sm btn-soft"
            style={{ height: 21, padding: '0 7px', fontSize: 10.5, flexShrink: 0 }}
            disabled={refMatchAiLoading}
            title="Use Gemini (grounded strictly in your local PDF index) to pick the best reference sections for writing style"
            onClick={handleGroundedAiRefMatch}
          >
            {refMatchAiLoading ? <Loader2 size={10} className="spin" /> : <Sparkles size={10} style={{ color: 'var(--accent)' }} />}
            AI Match
          </button>
        </div>
      )}

      {/* Floating selection quick-action bar (docked bottom-right so it never occludes Ref Pages strip!) */}
      {selectionInfo && !regionOpen && (
        <div className="selection-float-bar" style={{ bottom: 14, right: 16 }}>
          <Sparkles size={13} style={{ color: 'var(--warm)' }} />
          <span style={{ fontSize: 11.5, fontWeight: 600 }}>
            L{selectionInfo.startLine}–{selectionInfo.endLine} selected:
          </span>
          <button
            type="button"
            className="btn btn-sm btn-warm"
            onClick={openRegionDrawer}
          >
            Ask Gemini (Edit Section)
          </button>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => triggerRegionAi('Polish academic tone and clarity while preserving exact technical meaning and LaTeX syntax.')}
          >
            Polish Tone
          </button>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => triggerRegionAi('Fix grammar, typos, and LaTeX math/command formatting in this highlighted region only.')}
          >
            Fix Grammar
          </button>
        </div>
      )}

      <div ref={hostRef} className="cm-host" />

      {/* Direct Region-Only Gemini Edit Drawer */}
      {regionOpen && (
        <div className="region-ai-drawer">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8, flexWrap: 'wrap', gap: 6 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <Wand2 size={14} style={{ color: 'var(--warm)' }} />
              <strong>Gemini Highlight-Region Editor</strong>
              {activeSelection && (
                <span className="badge badge-warning">
                  Lines {activeSelection.startLine}–{activeSelection.endLine} ONLY ({activeSelection.text.length} chars)
                </span>
              )}
              <span className="badge badge-accent">Edits section directly</span>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
              <select
                className="project-select mono"
                style={{ height: 24, fontSize: 11, padding: '0 6px' }}
                title="Select Gemini Model"
                value={currentModel}
                onChange={(e) => onUpdateModelEffort?.({ model: e.target.value })}
              >
                {isApi ? (
                  <>
                    <option value="gemini-helium">Helium</option>
                    <option value="gemini-4-neon">4-Neon</option>
                    <option value="gemini-4-carbon">4-Carbon</option>
                  </>
                ) : (
                  <>
                    <option value="gemini-neon">Neon</option>
                    <option value="gemini-helium">Helium (Fast)</option>
                    <option value="gemini-carbon">Carbon (Ultra)</option>
                    <option value="gemini-auto">Auto</option>
                  </>
                )}
              </select>

              <select
                className="project-select mono"
                style={{ height: 24, fontSize: 11, padding: '0 6px' }}
                title="Select Thinking Effort"
                value={currentEffort}
                disabled={!isApi && currentModel === 'gemini-auto'}
                onChange={(e) => onUpdateModelEffort?.({ effort: e.target.value })}
              >
                <option value="none">Effort: Off</option>
                <option value="minimal">Effort: Min</option>
                <option value="low">Effort: Low</option>
                <option value="medium">Effort: Med</option>
                <option value="high">Effort: High</option>
              </select>

              <button
                type="button"
                className={`btn btn-sm ${showPrompt ? 'btn-soft' : ''}`}
                style={{ height: 24, padding: '0 7px', fontSize: 11 }}
                title="Inspect the exact system & multi-tab prompt Gemini sees"
                onClick={handleTogglePromptInspector}
              >
                <Eye size={11} /> {showPrompt ? 'Hide Prompt' : 'See Prompt'}
              </button>

              <button type="button" className="btn btn-ghost btn-icon" onClick={closeRegionDrawer}>
                <X size={14} />
              </button>
            </div>
          </div>

          {aiAttachments.length > 0 && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginBottom: 8 }}>
              <span className="badge badge-accent">Attached PDF Snips ({aiAttachments.length})</span>
              {aiAttachments.map((att) => (
                <div
                  key={att.id}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 5,
                    padding: '2px 6px',
                    borderRadius: 5,
                    border: '1px solid var(--border-subtle)',
                    background: 'var(--bg-surface)',
                  }}
                >
                  <img
                    src={att.dataUrl}
                    alt={att.label}
                    style={{ width: 32, height: 22, objectFit: 'cover', borderRadius: 2 }}
                  />
                  <span className="mono" style={{ fontSize: 10.5 }}>
                    {att.label}
                  </span>
                  <button
                    type="button"
                    className="tab-close-btn"
                    title="Remove PDF snip"
                    onClick={() => onRemoveAttachment?.(att.id)}
                  >
                    <X size={10} />
                  </button>
                </div>
              ))}
            </div>
          )}

          {/* Reusable 1-Click Rewrite Presets + Read-Only Integrity Check */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap', marginBottom: 7 }}>
            {BUILTIN_REWRITE_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                className="btn btn-sm"
                style={{ height: 22, padding: '0 7px', fontSize: 10.5 }}
                disabled={aiLoading || !activeSelection}
                title={preset.prompt}
                onClick={() => triggerRegionAi(preset.prompt)}
              >
                {preset.label}
              </button>
            ))}

            {customPresets.map((preset) => (
              <span key={preset.id} style={{ display: 'inline-flex', alignItems: 'center' }}>
                <button
                  type="button"
                  className="btn btn-sm btn-soft"
                  style={{ height: 22, padding: '0 6px', fontSize: 10.5, borderTopRightRadius: 0, borderBottomRightRadius: 0 }}
                  disabled={aiLoading || !activeSelection}
                  title={preset.prompt}
                  onClick={() => triggerRegionAi(preset.prompt)}
                >
                  {preset.label}
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-soft"
                  style={{ height: 22, padding: '0 4px', borderTopLeftRadius: 0, borderBottomLeftRadius: 0, borderLeft: 'none' }}
                  title="Delete custom preset"
                  onClick={() => handleDeleteCustomPreset(preset.id)}
                >
                  <X size={9} />
                </button>
              </span>
            ))}

            <button
              type="button"
              className="btn btn-sm btn-soft"
              style={{ height: 22, padding: '0 7px', fontSize: 10.5 }}
              disabled={integrityLoading}
              title="Read-only check: audit your rewritten paragraph for notation consistency, forward references, and math rigor without changing your text"
              onClick={handleCheckIntegrity}
            >
              {integrityLoading ? <Loader2 size={10} className="spin" /> : <ShieldCheck size={11} />}
              Check Integrity
            </button>

            <button
              type="button"
              className="btn btn-sm btn-ghost"
              style={{ height: 22, padding: '0 6px', fontSize: 10.5 }}
              title="Save current prompt box text as a reusable 1-click preset button"
              onClick={handleSaveCustomPreset}
            >
              <BookmarkPlus size={11} /> Save Preset
            </button>
          </div>

          <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
            <input
              className="input"
              placeholder="Type your instruction and press Enter — Gemini edits the highlighted section directly..."
              value={instruction}
              onChange={(e) => setInstruction(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !aiLoading) triggerRegionAi();
              }}
            />
            <button
              type="button"
              className="btn btn-primary"
              disabled={aiLoading || !activeSelection}
              onClick={() => triggerRegionAi()}
            >
              {aiLoading ? <Loader2 size={13} className="spin" /> : <Sparkles size={13} />}
              {aiLoading ? 'Editing...' : 'Ask Gemini'}
            </button>
          </div>

          {drawerError && (
            <div className="warning-banner" style={{ marginBottom: 8, fontSize: 12 }}>
              <strong>Edit error:</strong> {drawerError}
            </div>
          )}

          {/* Read-Only Math/Notation Integrity Report */}
          {integrityReport && (
            <div className="ref-card" style={{ marginBottom: 8, fontSize: 12 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 5 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <ShieldCheck size={13} style={{ color: 'var(--accent)' }} />
                  <strong>Integrity & Notation Audit (Read-Only)</strong>
                  <span
                    className={`badge ${
                      integrityReport.verdict === 'clean'
                        ? 'badge-success'
                        : integrityReport.verdict === 'needs_attention'
                          ? 'badge-danger'
                          : 'badge-warning'
                    }`}
                  >
                    {integrityReport.verdict || 'checked'}
                  </span>
                </div>
                <button type="button" className="btn btn-ghost btn-icon" onClick={() => setIntegrityReport(null)}>
                  <X size={12} />
                </button>
              </div>
              <div style={{ color: 'var(--text-secondary)', marginBottom: 6 }}>{integrityReport.summary}</div>
              {(integrityReport.checks || []).map((c, idx) => (
                <div key={idx} style={{ display: 'flex', alignItems: 'flex-start', gap: 6, marginBottom: 4, fontSize: 11.5 }}>
                  <span
                    className={`badge ${
                      c.severity === 'error' ? 'badge-danger' : c.severity === 'warning' ? 'badge-warning' : 'badge-success'
                    }`}
                    style={{ flexShrink: 0 }}
                  >
                    {c.category}
                  </span>
                  <span>{c.detail}</span>
                </div>
              ))}
            </div>
          )}

          {/* Exact Prompt Inspector */}
          {showPrompt && (
            <div
              className="ref-card"
              style={{ marginBottom: 8, maxHeight: 220, overflowY: 'auto', fontSize: 11 }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
                <strong>Exact Prompt Sent to Gemini ({currentModel} · effort: {currentEffort})</strong>
                {promptPreview && (
                  <span className="badge badge-accent">
                    {promptPreview.contextSummary?.length || 0} open tabs · ~{promptPreview.estimatedTokens?.toLocaleString() || 0} tokens
                  </span>
                )}
              </div>
              {promptLoading ? (
                <div style={{ color: 'var(--text-muted)' }}>Building prompt preview...</div>
              ) : promptPreview ? (
                <>
                  {promptPreview.contextSummary?.some((t) => t.nativePdf) && (
                    <div style={{ marginBottom: 8, padding: '5px 8px', borderRadius: 4, background: 'var(--bg-surface)', border: '1px solid var(--border-subtle)', fontSize: 10.5 }}>
                      <strong style={{ color: 'var(--accent)' }}>Attached Native PDF Files (sent directly to Gemini): </strong>
                      {promptPreview.contextSummary
                        .filter((t) => t.nativePdf)
                        .map((t) => `${t.title || t.path} (${Math.max(1, Math.round((t.bytes || 0) / 1024))} KB)`)
                        .join(', ')}
                    </div>
                  )}
                  <div style={{ fontWeight: 700, marginBottom: 3, color: 'var(--accent)' }}>System Instruction:</div>
                  <pre className="mono" style={{ margin: '0 0 8px', whiteSpace: 'pre-wrap', fontSize: 10.5, background: 'var(--bg-surface)', padding: 6, borderRadius: 4 }}>
                    {promptPreview.systemInstruction}
                  </pre>
                  <div style={{ fontWeight: 700, marginBottom: 3, color: 'var(--accent)' }}>User Prompt (includes all open tabs + highlighted span):</div>
                  <pre className="mono" style={{ margin: 0, whiteSpace: 'pre-wrap', fontSize: 10.5, background: 'var(--bg-surface)', padding: 6, borderRadius: 4 }}>
                    {promptPreview.userPrompt}
                  </pre>
                </>
              ) : (
                <div style={{ color: 'var(--text-muted)' }}>Highlight text and click "See Prompt" to inspect the exact prompt.</div>
              )}
            </div>
          )}

          {/* Prompt user to sign in once if Gemini Web OAuth hasn't been completed yet */}
          {authNeededMsg && (
            <div className="warning-banner" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 8 }}>
              <span style={{ fontSize: 12 }}>{authNeededMsg}</span>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={() => onOpenAiSettings?.()}
              >
                <LogIn size={11} /> Sign In to Gemini Web
              </button>
            </div>
          )}

          {/* Direct-Edit Confirmation Banner + 1-Click Undo */}
          {lastDirectEdit && (
            <div className="info-banner" style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10 }}>
              <div style={{ fontSize: 12, lineHeight: 1.45 }}>
                <strong>
                  Edited lines {lastDirectEdit.startLine}–{lastDirectEdit.endLine} directly
                </strong>{' '}
                <span className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                  ({lastDirectEdit.model} · effort: {lastDirectEdit.effort})
                </span>
                {lastDirectEdit.explanation ? (
                  <div style={{ marginTop: 3, color: 'var(--text-secondary)' }}>{lastDirectEdit.explanation}</div>
                ) : null}
                {lastDirectEdit.guardrails?.length > 0 && (
                  <div className="warning-banner" style={{ marginTop: 6, padding: '4px 8px', fontSize: 11.5 }}>
                    <AlertTriangle size={12} style={{ verticalAlign: 'middle', marginRight: 5 }} />
                    <strong>LaTeX Guardrail:</strong> {lastDirectEdit.guardrails.join(' · ')}
                  </div>
                )}
              </div>
              <button
                type="button"
                className="btn btn-sm"
                style={{ flexShrink: 0 }}
                onClick={undoLastDirectEdit}
              >
                <Undo2 size={11} /> Undo Edit
              </button>
            </div>
          )}

          {/* Fallback manual handoff ONLY if user explicitly switched to Manual Web Handoff mode */}
          {handoffPrompt && (
            <div className="info-banner" style={{ marginTop: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
                <strong>Manual Web Handoff Mode Active</strong>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={() => {
                    navigator.clipboard.writeText(handoffPrompt);
                    window.open('https://gemini.google.com/app', '_blank', 'noopener,noreferrer');
                    onNotify?.('Prompt copied! Paste into Gemini Web and paste reply below.', 'success');
                  }}
                >
                  <Copy size={11} /> Copy Prompt & Open Gemini Web <ExternalLink size={11} />
                </button>
              </div>
              <textarea
                className="textarea"
                rows={4}
                placeholder="Paste Gemini Web's JSON or revised LaTeX response here..."
                value={handoffPaste}
                onChange={(e) => setHandoffPaste(e.target.value)}
              />
              <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 6 }}>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  disabled={!handoffPaste.trim()}
                  onClick={handleParseHandoff}
                >
                  Apply Directly to Section
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
