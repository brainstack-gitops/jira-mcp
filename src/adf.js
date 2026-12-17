/**
 * Lightweight Markdown -> Atlassian Document Format (ADF) converter.
 * Supports the subset used by Jira descriptions/comments:
 * headings, paragraphs, bullet/ordered lists, task-style checklist lines,
 * code blocks, blockquotes, horizontal rules and inline marks (bold, italic,
 * code, strikethrough, links).
 */

function textNode(text, marks = []) {
  if (text === undefined || text === null || text === '') return null;
  const node = { type: 'text', text: String(text) };
  if (marks.length) node.marks = marks;
  return node;
}

function pushNode(nodes, node) {
  if (node) nodes.push(node);
}

function withMark(marks, mark) {
  if (marks.some((m) => m.type === mark.type && JSON.stringify(m.attrs || {}) === JSON.stringify(mark.attrs || {}))) {
    return marks;
  }
  return [...marks, mark];
}

function findClosing(input, start, delimiter) {
  let idx = input.indexOf(delimiter, start);
  while (idx !== -1) {
    if (idx > start) return idx;
    idx = input.indexOf(delimiter, idx + delimiter.length);
  }
  return -1;
}

function parseInline(input, marks = []) {
  const nodes = [];
  let buffer = '';
  const flush = () => {
    if (buffer) {
      pushNode(nodes, textNode(buffer, marks));
      buffer = '';
    }
  };

  let i = 0;
  while (i < input.length) {
    const ch = input[i];

    // Inline code
    if (ch === '`') {
      const end = input.indexOf('`', i + 1);
      if (end > i + 1) {
        flush();
        pushNode(nodes, textNode(input.slice(i + 1, end), withMark(marks, { type: 'code' })));
        i = end + 1;
        continue;
      }
    }

    // Markdown link [text](href)
    if (ch === '[') {
      const rest = input.slice(i);
      const m = /^\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/.exec(rest);
      if (m) {
        flush();
        const linkMark = withMark(marks, { type: 'link', attrs: { href: m[2] } });
        const inner = parseInline(m[1], linkMark);
        for (const n of inner) nodes.push(n);
        i += m[0].length;
        continue;
      }
    }

    // Strikethrough
    if (input.startsWith('~~', i)) {
      const end = input.indexOf('~~', i + 2);
      if (end > i + 2) {
        flush();
        for (const n of parseInline(input.slice(i + 2, end), withMark(marks, { type: 'strike' }))) nodes.push(n);
        i = end + 2;
        continue;
      }
    }

    // Bold (**, __)
    if (input.startsWith('**', i) || input.startsWith('__', i)) {
      const delim = input.slice(i, i + 2);
      const end = findClosing(input, i + 2, delim);
      if (end > i + 2) {
        flush();
        for (const n of parseInline(input.slice(i + 2, end), withMark(marks, { type: 'strong' }))) nodes.push(n);
        i = end + 2;
        continue;
      }
    }

    // Italic (*text* or _text_)
    if (ch === '*') {
      const end = input.indexOf('*', i + 1);
      if (end > i + 1 && input[end + 1] !== '*' && !/\s/.test(input[i + 1])) {
        flush();
        for (const n of parseInline(input.slice(i + 1, end), withMark(marks, { type: 'em' }))) nodes.push(n);
        i = end + 1;
        continue;
      }
    }
    if (ch === '_' && input[i + 1] !== '_' && !/[A-Za-z0-9]/.test(input[i - 1] || '')) {
      const end = input.indexOf('_', i + 1);
      if (end > i + 1 && !/[A-Za-z0-9]/.test(input[end + 1] || '') && !/\s/.test(input[i + 1])) {
        flush();
        for (const n of parseInline(input.slice(i + 1, end), withMark(marks, { type: 'em' }))) nodes.push(n);
        i = end + 1;
        continue;
      }
    }

    buffer += ch;
    i += 1;
  }
  flush();
  return nodes;
}

function inlineContent(text) {
  const lines = String(text).split('\n');
  const content = [];
  lines.forEach((line, index) => {
    if (index > 0) content.push({ type: 'hardBreak' });
    for (const node of parseInline(line)) {
      content.push(node);
    }
  });
  return content;
}

function paragraph(text) {
  return { type: 'paragraph', content: inlineContent(text) };
}

function matchListItem(line) {
  const m = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
  if (!m) return null;
  return { indent: m[1].length, marker: m[2], ordered: /^\d/.test(m[2]), text: m[3] };
}

function isBlockStart(line) {
  return (
    /^\s*(?:\`\`\`|~~~)/.test(line) ||
    /^#{1,6}\s+/.test(line) ||
    /^\s*>\s?/.test(line) ||
    /^\s*([-*_])(\s*\1){2,}\s*$/.test(line) ||
    Boolean(matchListItem(line))
  );
}

function parseList(lines, start) {
  const first = matchListItem(lines[start]);
  const baseIndent = first.indent;
  const ordered = first.ordered;
  const items = [];
  let i = start;

  while (i < lines.length) {
    const m = matchListItem(lines[i]);
    if (!m || m.indent < baseIndent) break;
    if (m.indent > baseIndent) {
      if (!items.length) break;
      const nested = parseList(lines, i);
      items[items.length - 1].content.push(nested.node);
      i = nested.next;
      continue;
    }
    if (m.indent === baseIndent && m.ordered !== ordered) break;

    const itemLines = [m.text];
    i += 1;
    while (i < lines.length) {
      const line = lines[i];
      if (/^\s*$/.test(line)) break;
      const nextItem = matchListItem(line);
      if (nextItem && nextItem.indent <= baseIndent) break;
      if (nextItem && nextItem.indent > baseIndent) break;
      if (isBlockStart(line)) break;
      itemLines.push(line.trim());
      i += 1;
    }
    items.push({ type: 'listItem', content: [paragraph(itemLines.join('\n'))] });
  }

  return {
    node: { type: ordered ? 'orderedList' : 'bulletList', content: items },
    next: i,
  };
}

function parseBlocks(text) {
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (/^\s*$/.test(line)) {
      i += 1;
      continue;
    }

    // Fenced code block
    const fence = /^\s*(\`\`\`+|~~~+)\s*([\w+-]*)\s*$/.exec(line);
    if (fence) {
      const marker = fence[1];
      const language = fence[2];
      const codeLines = [];
      i += 1;
      while (i < lines.length && !new RegExp('^\\s*' + (marker.startsWith('~') ? '~~~' : '\`\`\`') + '+\\s*$').test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      const code = codeLines.join('\n');
      const node = { type: 'codeBlock' };
      if (language) node.attrs = { language };
      node.content = code ? [{ type: 'text', text: code }] : [];
      blocks.push(node);
      continue;
    }

    // Heading
    const heading = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading) {
      blocks.push({ type: 'heading', attrs: { level: heading[1].length }, content: parseInline(heading[2]) });
      i += 1;
      continue;
    }

    // Horizontal rule
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      blocks.push({ type: 'rule' });
      i += 1;
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoteLines = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
        i += 1;
      }
      const inner = parseBlocks(quoteLines.join('\n'));
      blocks.push({ type: 'blockquote', content: inner.length ? inner : [paragraph('')] });
      continue;
    }

    // Lists
    if (matchListItem(line)) {
      const list = parseList(lines, i);
      blocks.push(list.node);
      i = list.next;
      continue;
    }

    // Paragraph: collect until blank line or another block start
    const paraLines = [line];
    i += 1;
    while (i < lines.length) {
      const next = lines[i];
      if (/^\s*$/.test(next)) break;
      if (isBlockStart(next)) break;
      const nextItem = matchListItem(next);
      if (nextItem && nextItem.indent > 0) break;
      paraLines.push(next);
      i += 1;
    }
    blocks.push(paragraph(paraLines.join('\n')));
  }

  return blocks;
}

export function markdownToAdf(text) {
  const content = parseBlocks(text);
  return { type: 'doc', version: 1, content };
}

export function toAdf(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'object') return value;
  return markdownToAdf(String(value));
}

/** Best-effort conversion of ADF to readable plain text for compact tool output. */
export function adfToText(node) {
  if (node === undefined || node === null) return '';
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(adfToText).join('');
  if (typeof node !== 'object') return String(node);

  switch (node.type) {
    case 'text':
      return node.text ?? '';
    case 'hardBreak':
      return '\n';
    case 'paragraph':
      return adfToText(node.content) + '\n';
    case 'heading': {
      const level = node.attrs?.level ?? 1;
      return '#'.repeat(level) + ' ' + adfToText(node.content) + '\n';
    }
    case 'bulletList':
      return (node.content ?? []).map((item) => '- ' + adfToText(item.content).trim().replace(/\n/g, '\n  ') + '\n').join('');
    case 'orderedList':
      return (node.content ?? []).map((item, idx) => (idx + 1) + '. ' + adfToText(item.content).trim().replace(/\n/g, '\n   ') + '\n').join('');
    case 'listItem':
      return adfToText(node.content);
    case 'codeBlock':
      return '```\n' + adfToText(node.content) + '\n```\n';
    case 'blockquote':
      return adfToText(node.content).trimEnd().split('\n').filter(Boolean).map((l) => '> ' + l).join('\n') + '\n';
    case 'rule':
      return '---\n';
    case 'doc':
      return (node.content ?? [])
        .map((child) => adfToText(child).trimEnd())
        .filter(Boolean)
        .join('\n\n');
    case 'table':
      return (node.content ?? []).map((row) => (row.content ?? []).map((cell) => adfToText(cell.content).trim()).join(' | ')).join('\n') + '\n';
    default:
      if (node.content) return adfToText(node.content);
      return '';
  }
}
