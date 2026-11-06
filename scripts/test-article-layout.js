'use strict';
const assert = require('node:assert/strict');
const { parseArticleBlocks } = require('../lib/article-layout');
const images = [{}, {}];
const blocks = [{ type: 'text', text: '第一段\n' }, { type: 'image', imageIndex: 0 },
  { type: 'text', text: '第二段\n' }, { type: 'image', imageIndex: 1 }, { type: 'text', text: '结尾' }];
assert.deepEqual(parseArticleBlocks(JSON.stringify(blocks), images, '第一段\n第二段\n结尾'), blocks);
assert.equal(parseArticleBlocks(undefined, images, '旧文章'), null);
assert.deepEqual(parseArticleBlocks([{ type: 'text', text: 'a\r\nb' }], [], 'a\nb'), [{ type: 'text', text: 'a\nb' }]);
for (const [raw, pictures, text] of [
  ['invalid', images, '正文'], [{}, [], '正文'],
  [[{ type: 'image', imageIndex: 2 }], images, ''],
  [[{ type: 'image', imageIndex: 0 }, { type: 'image', imageIndex: 0 }], images, ''],
  [[{ type: 'image', imageIndex: 0 }], images, ''],
  [[{ type: 'html', html: '<script>bad()</script>' }], [], ''],
  [[{ type: 'text', text: '旧正文' }], [], '新正文'],
  [[{ type: 'text', text: 'x'.repeat(20001) }], [], 'x'.repeat(20001)],
  [Array(2001).fill({ type: 'text', text: '' }), [], ''],
]) {
  assert.throws(() => parseArticleBlocks(raw, pictures, text), error => error.status === 400 && error.code === 'ARTICLE_LAYOUT_INVALID');
}
console.log('PASS: ordered article blocks, line endings, legacy articles, stale text, missing/duplicate/out-of-range images and layout limits.');
