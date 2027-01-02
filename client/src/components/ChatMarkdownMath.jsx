import React, { useMemo } from 'react';
import katex from 'katex';
import 'katex/dist/katex.min.css';

function renderKatexHtml(expr, displayMode = false) {
  try {
    return katex.renderToString(String(expr || '').trim(), {
      displayMode,
      throwOnError: false,
      strict: false,
      trust: false,
    });
  } catch {
    return null;
  }
}

/**
 * Render inline Markdown (**bold**, *italic*, `code`) + inline LaTeX math ($...$, \(...\))
 * into safe React elements. Supports inline math nested inside bold/italic spans!
 */
function renderInline(text, keyPrefix = 'in') {
  const str = String(text || '');
  if (!str) return null;

  const nodes = [];
  // Order matters: inline code -> inline math (\(...\) or $...$) -> bold (**...**) -> italic (*...*)
  const tokenRx =
    /`([^`\n]+)`|\\\(([\s\S]+?)\\\)|(?<!\\)\$(?!\$)(?!\s)([^\n$]+?)(?<!\s)(?<!\\)\$|\*\*([\s\S]+?)\*\*|\*([^\s*][^*\n]*?[^\s*]|\S)\*/g;

  let lastIdx = 0;
  let match;
  let tokIdx = 0;

  while ((match = tokenRx.exec(str)) !== null) {
    if (match.index > lastIdx) {
      nodes.push(str.slice(lastIdx, match.index));
    }

    const k = `${keyPrefix}-${tokIdx++}`;
    if (match[1] !== undefined) {
      // Inline code
      nodes.push(
        <code
          key={k}
          className="mono"
          style={{
            fontSize: '0.9em',
            padding: '1px 4px',
            borderRadius: 4,
            background: 'rgba(127, 127, 127, 0.14)',
          }}
        >
          {match[1]}
        </code>
      );
    } else if (match[2] !== undefined || match[3] !== undefined) {
      // Inline LaTeX math
      const expr = match[2] !== undefined ? match[2] : match[3];
      const html = renderKatexHtml(expr, false);
      if (html) {
        nodes.push(
          <span
            key={k}
            className="tex-math-inline"
            dangerouslySetInnerHTML={{ __html: html }}
          />
        );
      } else {
        nodes.push(match[0]);
      }
    } else if (match[4] !== undefined) {
      // Bold (recursively parse inline math/code inside bold!)
      nodes.push(<strong key={k}>{renderInline(match[4], `${k}-b`)}</strong>);
    } else if (match[5] !== undefined) {
      // Italic (recursively parse inline math/code inside italic!)
      nodes.push(<em key={k}>{renderInline(match[5], `${k}-i`)}</em>);
    }

    lastIdx = match.index + match[0].length;
  }

  if (lastIdx < str.length) {
    nodes.push(str.slice(lastIdx));
  }

  return nodes;
}

/**
 * Render non-code / non-display-math Markdown blocks (headings, bullet/numbered lists, paragraphs).
 */
function renderMarkdownChunk(chunk, keyPrefix) {
  const lines = String(chunk || '').split('\n');
  const elements = [];
  let i = 0;
  let blockIdx = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) {
      i++;
      continue;
    }

    // Heading (#, ##, ###)
    const hMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (hMatch) {
      const level = hMatch[1].length;
      const fontSize = level === 1 ? 15 : level === 2 ? 14 : 13;
      elements.push(
        <div
          key={`${keyPrefix}-h-${blockIdx++}`}
          style={{ fontWeight: 700, fontSize, margin: '8px 0 4px', lineHeight: 1.35 }}
        >
          {renderInline(hMatch[2], `${keyPrefix}-h-${blockIdx}`)}
        </div>
      );
      i++;
      continue;
    }

    // Unordered list (* or -)
    if (/^\s*[-*•]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i])) {
        const itemText = lines[i].replace(/^\s*[-*•]\s+/, '');
        items.push(itemText);
        i++;
      }
      elements.push(
        <ul
          key={`${keyPrefix}-ul-${blockIdx++}`}
          style={{ margin: '4px 0 6px', paddingLeft: 20, display: 'flex', flexDirection: 'column', gap: 3 }}
        >
          {items.map((it, idx) => (
            <li key={idx}>{renderInline(it, `${keyPrefix}-li-${blockIdx}-${idx}`)}</li>
          ))}
        </ul>
      );
      continue;
    }

    // Ordered list (1. 2. ...)
    if (/^\s*\d+\.\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        const itemText = lines[i].replace(/^\s*\d+\.\s+/, '');
        items.push(itemText);
        i++;
      }
      elements.push(
        <ol
          key={`${keyPrefix}-ol-${blockIdx++}`}
          style={{ margin: '4px 0 6px', paddingLeft: 20, display: 'flex', flexDirection: 'column', gap: 4 }}
        >
          {items.map((it, idx) => (
            <li key={idx}>{renderInline(it, `${keyPrefix}-oli-${blockIdx}-${idx}`)}</li>
          ))}
        </ol>
      );
      continue;
    }

    // Regular paragraph: gather consecutive non-empty, non-list, non-heading lines
    const paraLines = [];
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !/^#{1,4}\s+/.test(lines[i].trim()) &&
      !/^\s*[-*•]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i])
    ) {
      paraLines.push(lines[i]);
      i++;
    }
    elements.push(
      <p key={`${keyPrefix}-p-${blockIdx++}`} style={{ margin: '4px 0' }}>
        {paraLines.map((pl, idx) => (
          <React.Fragment key={idx}>
            {idx > 0 && <br />}
            {renderInline(pl, `${keyPrefix}-pl-${blockIdx}-${idx}`)}
          </React.Fragment>
        ))}
      </p>
    );
  }

  return elements;
}

/**
 * Full block-level parser:
 * 1. Extracts fenced code blocks (```...```) so code is never mangled by math/markdown
 * 2. Extracts display LaTeX blocks ($$...$$ and \[...\]) and renders them via KaTeX
 * 3. Renders remaining prose with Markdown + inline KaTeX
 */
export default function ChatMarkdownMath({ content = '' }) {
  const rendered = useMemo(() => {
    const raw = String(content || '').replace(/\r\n/g, '\n');
    if (!raw) return null;

    const segments = [];
    const blockRx = /```([a-zA-Z0-9_-]*)\n([\s\S]*?)```|\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]/g;
    let last = 0;
    let m;
    let segIdx = 0;

    while ((m = blockRx.exec(raw)) !== null) {
      if (m.index > last) {
        segments.push({ type: 'md', text: raw.slice(last, m.index), id: segIdx++ });
      }
      if (m[2] !== undefined) {
        segments.push({ type: 'code', lang: m[1] || '', text: m[2], id: segIdx++ });
      } else {
        const expr = m[3] !== undefined ? m[3] : m[4];
        segments.push({ type: 'math-display', expr, id: segIdx++ });
      }
      last = m.index + m[0].length;
    }

    if (last < raw.length) {
      segments.push({ type: 'md', text: raw.slice(last), id: segIdx++ });
    }

    return segments.map((seg) => {
      if (seg.type === 'code') {
        return (
          <pre
            key={`seg-${seg.id}`}
            className="mono"
            style={{
              margin: '6px 0',
              padding: '8px 10px',
              borderRadius: 6,
              background: 'rgba(15, 23, 42, 0.08)',
              border: '1px solid var(--border-subtle)',
              fontSize: 11.5,
              lineHeight: 1.45,
              overflowX: 'auto',
              whiteSpace: 'pre',
            }}
          >
            <code>{seg.text.replace(/\n$/, '')}</code>
          </pre>
        );
      }

      if (seg.type === 'math-display') {
        const html = renderKatexHtml(seg.expr, true);
        if (html) {
          return (
            <div
              key={`seg-${seg.id}`}
              className="tex-math-display"
              style={{
                margin: '6px 0',
                padding: '4px 2px',
                overflowX: 'auto',
                overflowY: 'hidden',
              }}
              dangerouslySetInnerHTML={{ __html: html }}
            />
          );
        }
        return (
          <pre key={`seg-${seg.id}`} className="mono" style={{ fontSize: 11.5, margin: '6px 0' }}>
            {`$$${seg.expr}$$`}
          </pre>
        );
      }

      return <React.Fragment key={`seg-${seg.id}`}>{renderMarkdownChunk(seg.text, `seg-${seg.id}`)}</React.Fragment>;
    });
  }, [content]);

  return <div className="chat-rich-content">{rendered}</div>;
}
