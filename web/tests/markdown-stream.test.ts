// node --test web/tests/markdown-stream.test.ts (Node.js >= 22.18)
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderMarkdown, renderMarkdownParts } from '../src/ai/md-html.ts';

const samples = [
  '# 开头\n\n**粗体**和 `行内代码`\n\n下一段\n',
  '先看日志。\n\n```sh\necho a\n\necho b\n```\n\n后续说明',
  '第一段\r\n\r\n~~~text\r\n\r\n标记\r\n~~~\r\n\r\n尾行',
  '以下是表格\n\n| 列一 | 列二 |\n|---|---|\n| A | B |\n\n> 引用\n> 续行',
  '- one\n- two\n  \n1. 第一项\n2. 第二项\n\n[链接](https://example.test/a)\n\n',
  'A\n\n<script>text</script>\n\n\u0001123\u0002\n\n😀',
];

function assertFrames(chunks: string[]) {
  let stable = '';
  let pending = '';
  let received = '';
  for (const chunk of chunks) {
    received += chunk;
    const frame = renderMarkdownParts(pending + chunk);
    pending = frame.pending;
    stable += frame.stable;
    assert.equal(stable + frame.tail, renderMarkdown(received), JSON.stringify(received));
  }
}

test('Markdown streaming matches whole-render at every split and at single-code-unit cadence', () => {
  for (const src of samples) {
    assertFrames(src.split(''));
    for (let i = 1; i < src.length; i++) assertFrames([src.slice(0, i), src.slice(i)]);
  }
});

test('only complete blank lines outside a code fence commit an immutable prefix', () => {
  const unfinished = '```sh\nfirst\n\nsecond';
  const frame = renderMarkdownParts('完成\n\n' + unfinished);
  assert.equal(frame.stable, '<p>完成</p>');
  assert.equal(frame.pending, unfinished);
  assert.equal(renderMarkdownParts('待续\n').stable, '');
  assert.equal(renderMarkdownParts('\n\n').pending, '');
  assert.equal(renderMarkdownParts('a\n\n<script>\n\n').stable, '<p>a</p><p>&lt;script&gt;</p>');
});
