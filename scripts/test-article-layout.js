'use strict';
const assert = require('node:assert/strict');
const { parseArticleBlocks } = require('../lib/article-layout');
const images = [{}, {}];
const blocks = [{ type: 'text', text: '第一段\n' }, { type: 'image', imageIndex: 0 },
  { type: 'text', text: '第二段\n' }, { type: 'image', imageIndex: 1 }, { type: 'text', text: '结尾' }];
assert.deepEqual(parseArticleBlocks(JSON.stringify(blocks), images, '第一段\n第二段\n结尾'), blocks);
assert.equal(parseArticleBlocks(undefined, images, '旧文章'), null);
assert.deepEqual(parseArticleBlocks([{ type: 'text', text: 'a\r\nb' }], [], 'a\nb'), [{ type: 'text', text: 'a\nb' }]);
const formatted = parseArticleBlocks([{ type: 'text', text: '标题\n加粗下划线\n项目',
  html: '<h2>标题</h2><p style="text-align:center;color:#123456;position:fixed;background-image:url(https://invalid.test)"><strong>加粗</strong><u onclick="bad()">下划线</u></p><ul><li>项目</li></ul><script>bad()</script><img src=x onerror="bad()">' }], [], '标题\n加粗下划线\n项目');
assert.match(formatted[0].html, /<strong>加粗<\/strong><u>下划线<\/u>/);
assert.match(formatted[0].html, /text-align:center;color:#123456/);
assert.match(formatted[0].html, /<ul><li>项目<\/li><\/ul>/);
assert.doesNotMatch(formatted[0].html, /script|onclick|onerror|<img|position|background-image|url\(/);
const safeLink = parseArticleBlocks([{ type: 'text', text: '链接', html: '<a href="javascript:bad()">链接</a>' }], [], '链接');
assert.doesNotMatch(safeLink[0].html, /javascript|href/);
const layoutStyles = '<section><p style="margin:0 auto 12px;padding:2pt 4pt;font-size:large"><font style="color:rgb(20, 30, 40)">排版</font></p><table style="border-collapse:collapse;border:1px solid rgb(0, 0, 0)"><tbody><tr><td style="border-bottom:1pt dashed #123">表格</td></tr></tbody></table><a href="tel:12345" rel="noopener noreferrer">电话</a></section>';
const retainedStyles = parseArticleBlocks([{ type: 'text', text: '排版\n表格\n电话', html: layoutStyles }], [], '排版\n表格\n电话')[0].html;
for (const value of ['margin:0 auto 12px', 'padding:2pt 4pt', 'font-size:large', 'color:rgb(20, 30, 40)', 'border-collapse:collapse', 'border:1px solid rgb(0, 0, 0)', 'border-bottom:1pt dashed #123', 'href="tel:12345"', '<section>', '<font']) assert.ok(retainedStyles.includes(value), value);
for (const [raw, pictures, text] of [
  ['invalid', images, '正文'], [{}, [], '正文'],
  [[{ type: 'image', imageIndex: 2 }], images, ''],
  [[{ type: 'image', imageIndex: 0 }, { type: 'image', imageIndex: 0 }], images, ''],
  [[{ type: 'image', imageIndex: 0 }], images, ''],
  [[{ type: 'html', html: '<script>bad()</script>' }], [], ''],
  [[{ type: 'text', text: '旧正文' }], [], '新正文'],
  [[{ type: 'text', text: '正文', html: '<strong>不同文字</strong>' }], [], '正文'],
  [[{ type: 'text', text: '正文', html: {} }], [], '正文'],
  [[{ type: 'text', text: '正文', html: 'x'.repeat(2 * 1024 * 1024 + 1) }], [], '正文'],
  [[{ type: 'text', text: 'x'.repeat(20001) }], [], 'x'.repeat(20001)],
  [Array(2001).fill({ type: 'text', text: '' }), [], ''],
]) {
  assert.throws(() => parseArticleBlocks(raw, pictures, text), error => error.status === 400 && error.code === 'ARTICLE_LAYOUT_INVALID');
}
console.log('PASS: ordered article blocks, line endings, legacy articles, stale text, missing/duplicate/out-of-range images and layout limits.');
