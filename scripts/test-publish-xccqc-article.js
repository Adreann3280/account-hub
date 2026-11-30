'use strict';
/**
 * 星车场「文章 → 资讯」分支：正文顺序、封面回退、模式映射、失败守卫。
 * 全部在内存里 stub 掉 HTTP 通道，不碰真实凭据、不产生任何上传/提交。
 */
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-xccqc-article-'));
const imgA = path.join(tmpDir, 'a.png');
const imgB = path.join(tmpDir, 'b.png');
fs.writeFileSync(imgA, '89504e470d0a1a0a', 'hex');
fs.writeFileSync(imgB, '89504e470d0a1a0a', 'hex');

const xccqc = require('../lib/xccqc');
const uploads = [];
let captured = null;
xccqc.hasCredential = () => true;
xccqc.uploadImage = async (p) => {
  uploads.push(p);
  return 'https://file.example/' + path.basename(p);
};
xccqc.newsCategories = async () => [{ hid: 'cate1', name: '行业资讯' }];
xccqc.appUserList = async () => [{ hid: 'u1', name: '星车场直击' }];
xccqc.request = async (url, opts) => {
  captured = { url, opts };
  return { code: 10000, data: { hid: 'news123' } };
};

const { runItem } = require('../lib/publish-xccqc');
const { getPlatform } = require('../lib/platforms');
const platform = getPlatform('xccqc');

function makeJob(extraContent, contentType = 'article') {
  return {
    id: 'job1',
    contentType,
    content: Object.assign({
      title: '星车场文章适配验证标题',
      desc: '第一段正文内容。\n\n第二段正文内容。',
      images: [{ path: imgA, width: 800, height: 600 }, { path: imgB, width: 800, height: 600 }],
      articleBlocks: [
        { type: 'text', text: '第一段正文内容。', html: '<p><strong>第一段正文内容。</strong></p>' },
        { type: 'image', imageIndex: 0 },
        { type: 'text', text: '第二段正文内容。' },
        { type: 'image', imageIndex: 1 },
      ],
      articleCovers: { xccqc: { main: { path: imgB } } },
    }, extraContent || {}),
  };
}

(async () => {
  const steps = [];
  const step = (name, ok, detail) => steps.push({ name, ok, detail });

  /* [1] 正式发布：顺序、封面、状态、回执 */
  const r = await runItem(makeJob(), { accountId: 'acc1' }, 'submit', platform, step);
  assert.equal(r.status, 'success', JSON.stringify(r));
  assert.equal(r.extId, 'news123');
  assert.equal(captured.url, '/v1/news/replace');
  const body = captured.opts.body;
  assert.equal(body.cate_hid, 'cate1');
  assert.equal(body.user_hid, 'u1');
  assert.equal(body.status, 1);
  assert.equal(body.show_time, '');
  assert.equal(body.covers[0], 'https://file.example/b.png', '文章主封面应优先于正文首图');
  assert.deepEqual(body.content.map((c) => c.cate), [1, 2, 1, 2], '图文顺序必须保持原稿顺序');
  const html = body.content_html;
  assert.ok(html.indexOf('第一段正文内容。') < html.indexOf('https://file.example/a.png'));
  assert.ok(html.indexOf('https://file.example/a.png') < html.indexOf('第二段正文内容。'));
  assert.ok(html.indexOf('第二段正文内容。') < html.indexOf('https://file.example/b.png'));
  assert.ok(html.includes('<strong>第一段正文内容。</strong>'), '有 html 的文本块应保留排版并清洗');
  assert.equal(uploads.length, 2, '封面复用正文图时不应重复上传');

  /* [2] 草稿模式 + 无主封面：回退正文首图 */
  uploads.length = 0;
  captured = null;
  const d = await runItem(makeJob({ articleCovers: {} }), { accountId: 'acc1' }, 'fill', platform, step);
  assert.equal(d.status, 'success');
  assert.equal(captured.opts.body.status, 4);
  assert.equal(captured.opts.body.covers[0], 'https://file.example/a.png');
  assert.equal(uploads.length, 2);

  /* [3] 预览：只校验，不上传 */
  uploads.length = 0;
  captured = null;
  const p = await runItem(makeJob(), { accountId: 'acc1' }, 'preview', platform, step);
  assert.equal(p.status, 'success');
  assert.equal(captured, null);
  assert.equal(uploads.length, 0);
  assert.ok(steps.some((s) => s.name === '规则校验' && /图文块 4 段/.test(s.detail || '')));

  /* [4] 没有封面也没有配图：明确失败 */
  const noCover = await runItem(makeJob({ images: [], articleBlocks: [], articleCovers: {} }), { accountId: 'acc1' }, 'submit', platform, step);
  assert.equal(noCover.status, 'failed');
  assert.ok(/封面/.test(noCover.message), noCover.message);

  /* [5] 配图文件缺失：提交前拦住 */
  const broken = makeJob({ images: [{ path: path.join(tmpDir, 'missing.png') }] });
  const br = await runItem(broken, { accountId: 'acc1' }, 'submit', platform, step);
  assert.equal(br.status, 'failed');
  assert.ok(/配图文件不完整/.test(br.message), br.message);

  fs.rmSync(tmpDir, { recursive: true, force: true });
  console.log('PASS xccqc article branch: 5 cases, order/cover/status/steps/guards all good');
})().catch((e) => {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  console.error(e);
  process.exit(1);
});
