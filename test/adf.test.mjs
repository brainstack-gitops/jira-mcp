import test from 'node:test';
import assert from 'node:assert/strict';
import { markdownToAdf, toAdf, adfToText } from '../src/adf.js';

test('adf: headings, lists, marks, links, code and quotes', () => {
  const md = [
    '## Objetivo',
    '',
    'Texto con **negrita**, *cursiva*, ~~tachado~~ y \`codigo\`.',
    'Segunda linea con [enlace](https://example.com).',
    '',
    '- uno',
    '- dos',
    '  - anidado',
    '',
    '1. primero',
    '2. segundo',
    '',
    '> cita',
    '',
    '\`\`\`js',
    'const x = 1;',
    '\`\`\`',
    '',
    '---',
  ].join('\n');

  const doc = markdownToAdf(md);
  assert.equal(doc.type, 'doc');
  assert.equal(doc.version, 1);
  const types = doc.content.map((n) => n.type);
  assert.deepEqual(types, ['heading', 'paragraph', 'bulletList', 'orderedList', 'blockquote', 'codeBlock', 'rule']);

  const heading = doc.content[0];
  assert.equal(heading.attrs.level, 2);
  assert.equal(heading.content[0].text, 'Objetivo');

  const paragraph = doc.content[1];
  const allText = paragraph.content.map((n) => n.text ?? '').join('');
  assert.match(allText, /negrita/);
  const bold = paragraph.content.find((n) => n.marks?.some((m) => m.type === 'strong'));
  assert.equal(bold.text, 'negrita');
  const italic = paragraph.content.find((n) => n.marks?.some((m) => m.type === 'em'));
  assert.equal(italic.text, 'cursiva');
  const strike = paragraph.content.find((n) => n.marks?.some((m) => m.type === 'strike'));
  assert.equal(strike.text, 'tachado');
  const code = paragraph.content.find((n) => n.marks?.some((m) => m.type === 'code'));
  assert.equal(code.text, 'codigo');
  const link = paragraph.content.find((n) => n.marks?.some((m) => m.type === 'link'));
  assert.equal(link.marks.find((m) => m.type === 'link').attrs.href, 'https://example.com');
  assert.ok(paragraph.content.some((n) => n.type === 'hardBreak'), 'line break preserved');

  const bullets = doc.content[2];
  assert.equal(bullets.content.length, 2);
  assert.equal(bullets.content[0].content[0].type, 'paragraph');
  const nested = bullets.content[1].content.find((n) => n.type === 'bulletList');
  assert.ok(nested, 'nested list present');

  const ordered = doc.content[3];
  assert.equal(ordered.type, 'orderedList');
  assert.equal(ordered.content.length, 2);

  const quote = doc.content[4];
  assert.equal(quote.content[0].type, 'paragraph');
  const codeBlock = doc.content[5];
  assert.equal(codeBlock.attrs.language, 'js');
  assert.equal(codeBlock.content[0].text, 'const x = 1;');
});

test('adf: plain text, empty and object passthrough', () => {
  assert.equal(toAdf(''), null);
  assert.equal(toAdf(undefined), null);
  const passthrough = { type: 'doc', version: 1, content: [] };
  assert.equal(toAdf(passthrough), passthrough);
  const doc = toAdf('Linea uno\nLinea dos\n\nParrafo dos');
  assert.equal(doc.content.length, 2);
  assert.ok(doc.content[0].content.some((n) => n.type === 'hardBreak'));
  assert.equal(adfToText(doc), 'Linea uno\nLinea dos\n\nParrafo dos');
});

test('adf: adfToText renders README-friendly markdown', () => {
  const doc = markdownToAdf('## Titulo\n\n- a\n- b\n\n> nota');
  const text = adfToText(doc);
  assert.match(text, /^## Titulo/m);
  assert.match(text, /^- a/m);
  assert.match(text, /^> nota/m);
});
