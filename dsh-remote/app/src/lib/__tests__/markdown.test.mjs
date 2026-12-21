import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseMarkdownBlocks, parseInlineMarkdown, tableCells } from '../../components/chat/markdown-parse.ts';

const markdownSource = resolve(dirname(fileURLToPath(import.meta.url)), '../../components/chat/markdown.tsx');

test('parses an ASCII GFM table', () => {
  const blocks = parseMarkdownBlocks('| 问题 | 表现 |\n|---|---|\n| A | B |\n| C | D |');
  assert.equal(blocks.length, 1);
  const table = blocks[0];
  assert.equal(table.type, 'table');
  assert.deepEqual(table.headers, ['问题', '表现']);
  assert.deepEqual(table.rows, [['A', 'B'], ['C', 'D']]);
});

test('parses a table that uses full-width pipes', () => {
  const blocks = parseMarkdownBlocks('｜列一｜列二｜\n｜---｜---｜\n｜x｜y｜');
  assert.equal(blocks[0].type, 'table');
  assert.deepEqual(blocks[0].headers, ['列一', '列二']);
  assert.deepEqual(blocks[0].rows, [['x', 'y']]);
});

test('table cells trim surrounding pipes', () => {
  assert.deepEqual(tableCells('| a | b |'), ['a', 'b']);
  assert.deepEqual(tableCells('｜a｜b｜'), ['a', 'b']);
});

test('parses task lists and images', () => {
  const blocks = parseMarkdownBlocks('- [ ] todo\n- [x] done');
  assert.equal(blocks[0].type, 'list');
  assert.deepEqual(blocks[0].items, [
    { text: 'todo', checked: false },
    { text: 'done', checked: true },
  ]);
  const inline = parseInlineMarkdown('![图](https://example.com/a.png) **粗**');
  assert.equal(inline[0].image, 'https://example.com/a.png');
  assert.equal(inline.some((span) => span.bold === true), true);
});

test('keeps fences out and plain paragraphs intact', () => {
  const blocks = parseMarkdownBlocks('第一段\n\n# 标题\n\n> 引用');
  assert.deepEqual(blocks.map((block) => block.type), ['paragraph', 'heading', 'quote']);
});

test('nested emphasis, escaped syntax, ordered starts and code fences', () => {
 const spans=parseInlineMarkdown('**粗体与 *斜体***，file_name.ts');
 assert.ok(spans.some(x=>x.bold&&x.italic));
 assert.ok(spans.map(x=>x.text).join('').includes('file_name.ts'));
 assert.equal(parseMarkdownBlocks('3. third\n4. fourth')[0].start,3);
 assert.equal(parseMarkdownBlocks('~~~diff\n-old\n+new\n~~~')[0].type,'code');
});


test('a Windows path in an image keeps its separators (the \\. escape bug)', () => {
  const spans = parseInlineMarkdown('![效果图](D:\\AI项目\\DSH-APK\\dsh-remote\\.build\\preview.png)');
  assert.equal(spans[0].image, 'D:\\AI项目\\DSH-APK\\dsh-remote\\.build\\preview.png');
  // 空格路径用尖括号写法
  const spaced = parseInlineMarkdown('![x](<D:\\my folder\\a b.png>)');
  assert.equal(spaced[0].image, 'D:\\my folder\\a b.png');
});

test('web images and data URIs are still the parsed value', () => {
  assert.equal(parseInlineMarkdown('![p](https://x.test/a.png)')[0].image, 'https://x.test/a.png');
  assert.equal(parseInlineMarkdown('![p](data:image/png;base64,AAA)')[0].image, 'data:image/png;base64,AAA');
});

test('an alt text with a bracket still falls back to the parsed href', () => {
  const spans = parseInlineMarkdown('![a [b]](https://x.test/b.png)');
  assert.equal(spans[0].image, 'https://x.test/b.png');
});

test('every markdown <Text> that renders inline spans is selectable', () => {
  // 表格单元格曾经漏了 selectable：手机端能看点链接，却选不中表格里的文字，
  // 也调不出「引用」（用户 2026-12-09）。这里守着「正文一律可选中」这条规则：
  // 每个 <InlineSpans> 往上最近的 <Text 必须带 selectable。
  const source = readFileSync(markdownSource, 'utf8');
  const missing = [];
  const open = /<InlineSpans\b/g;
  let match;
  while ((match = open.exec(source)) !== null) {
    const before = source.lastIndexOf('<Text', match.index);
    assert.notEqual(before, -1, 'InlineSpans 必须在 <Text> 里');
    const tag = source.slice(before, source.indexOf('>', match.index));
    if (!/\bselectable\b/.test(tag)) {
      const line = source.slice(0, match.index).split('\n').length;
      missing.push('line ' + line + ': ' + tag.replace(/\s+/g, ' ').slice(0, 80));
    }
  }
  assert.equal(missing.length, 0, '这些 <Text> 缺 selectable：\n' + missing.join('\n'));
});