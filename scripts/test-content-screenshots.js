'use strict';
// Disposable Chromium, fully intercepted pages and a temporary screenshot directory. No live accounts.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { createContentScreenshotCapture } = require('../lib/content-screenshots');
const { EXEC } = require('../lib/browser');
const row = (title = '完整作品标题', id = '', metrics = '播放 123 点赞 4') => '<article class="work-card" ' + (id ? 'data-work-id="' + id + '"' : '') + '><h3>' + title + '</h3><p>' + metrics + '</p></article>';
const html = contents => '<!doctype html><html><head><meta charset="utf-8"><style>body{font:16px sans-serif;margin:20px}article{border:1px solid #ccc;padding:20px;margin:20px;width:500px}</style></head><body>' + contents + '</body></html>';
const content = { id: 'work-1', accountId: 'account-fixture', platform: 'douyin', title: '完整作品标题', extId: '123456789', source: 'live' };

(async () => {
  const tempRoot = fs.realpathSync(os.tmpdir());
  const directory = fs.mkdtempSync(path.join(tempRoot, 'account-hub-content-shots-'));
  let browser;
  try {
    browser = await chromium.launch({ executablePath: EXEC.path, headless: true });
    async function fixture(body, settings = {}) {
      const context = await browser.newContext({ viewport: { width: 1200, height: 900 } });
      const original = await context.newPage();
      await original.setContent('<textarea>untouched editor</textarea>');
      let page, opens = 0, pageCloses = 0, contextCloses = 0;
      const navigations = [];
      const backend = 'https://creator.douyin.com/creator-micro/content/manage';
      await context.route('**/*', route => {
        navigations.push(route.request().url());
        if (settings.redirectTo && route.request().url() === backend) return route.fulfill({ status: 302, headers: { location: settings.redirectTo } });
        return route.fulfill({ status: settings.status || 200, contentType: 'text/html', body: html(settings.bodyForUrl ? settings.bodyForUrl(route.request().url()) : body) });
      });
      const screenshotDir = path.join(directory, String(Math.random()).slice(2));
      const capture = createContentScreenshotCapture({
        store: { DATA_DIR: screenshotDir, getAccount: id => id === content.accountId ? { id, platform: settings.platformInfo?.id || 'douyin' } : null },
        getPlatform: () => settings.platformInfo || ({ id: 'douyin', contentUrl: backend }), adapters: settings.adapters || {}, settleMs: 5,
        workTimeoutMs: settings.timeoutMs || 10000,
        browser: { open: async (_, options) => {
          opens++; assert.equal(options.headless, true); assert.equal(options.newPage, true); assert.equal(options.navigateIfReused, false);
          if (settings.openDelay) await new Promise(resolve => setTimeout(resolve, settings.openDelay));
          page = await context.newPage();
          const close = page.close.bind(page); page.close = async () => { pageCloses++; await close(); };
          return { reused: !settings.temporary, page, context: { close: async () => { contextCloses++; await context.close(); } } };
        } },
      });
      const run = async (item = content, options) => {
        const result = await capture(item, options);
        if (!settings.temporary) {
          assert.equal(original.isClosed(), false, 'existing editor is preserved');
          assert.equal(await original.locator('textarea').inputValue(), 'untouched editor');
          assert.equal(original.url(), 'about:blank');
        }
        return result;
      };
      const files = () => fs.existsSync(path.join(screenshotDir, 'content-screenshots')) ? fs.readdirSync(path.join(screenshotDir, 'content-screenshots')) : [];
      return { run, context, files, navigations, stats: () => ({ opens, pageCloses, contextCloses }) };
    }

    const unique = await fixture(row() + row('别的作品标题', '987654321'));
    const uniqueResult = await unique.run();
    assert.equal(uniqueResult.ok, true, JSON.stringify(uniqueResult));
    assert.equal(uniqueResult.screenshot.kind, 'list-row');
    assert.match(uniqueResult.screenshot.url, /^\/content-screenshots\/[a-f0-9-]+\.png$/);
    assert.match(uniqueResult.screenshot.backendUrl, /content\/manage$/);
    assert.equal(unique.files().length, 1); assert.equal(unique.stats().pageCloses, 1); assert.equal(unique.stats().contextCloses, 0);
    await unique.context.close();

    const exactId = await fixture(row('完整作品标题', '987654321') + row('完整作品标题', content.extId));
    assert.equal((await exactId.run()).ok, true, 'ID distinguishes same-title works');
    await exactId.context.close();

    for (const [body, message] of [
      [row() + row(), /多个同名/],
      [row('完整作品标题的后续部分'), /未找到/],
      ['<h3>完整作品标题</h3><div>账号累计播放 9999</div>', /未找到/],
      [row('完整作品标题', '987654321'), /未找到/],
      ['<section class="works-card">' + row('完整作品标题', '', '发布于 2026-11-05') + row('其它作品', '', '播放 789') + '</section>', /未找到/],
      [row('完整作品标题', '', '发布于 2026-11-05'), /未找到/],
    ]) {
      const f = await fixture(body), result = await f.run();
      assert.equal(result.ok, false, JSON.stringify(result)); assert.match(result.error, message);
      assert.equal(f.files().length, 0); assert.equal(f.stats().pageCloses, 1); await f.context.close();
    }
    for (const [body, key] of [['<h2>请先登录</h2>', 'needLogin'], ['<div role="dialog">请完成安全验证</div>' + row(), 'riskLimited']]) {
      const f = await fixture(body), result = await f.run(); assert.equal(result[key], true); assert.equal(f.files().length, 0); await f.context.close();
    }
    const limited = await fixture(row(), { status: 429 });
    assert.equal((await limited.run()).riskLimited, true); assert.equal(limited.files().length, 0); await limited.context.close();

    const loginHtml = await fixture('<p>' + '导航帮助'.repeat(250) + '</p>', { redirectTo: 'https://creator.douyin.com/login.html' });
    const loginHtmlResult = await loginHtml.run();
    assert.equal(loginHtmlResult.needLogin, true, 'login.html redirect is identified even on a large login shell');
    assert.equal(loginHtml.files().length, 0);
    await loginHtml.context.close();

    const nestedStats = await fixture('<article class="work-card"><h3>完整作品标题</h3><div class="stat-item">播放 123</div><div class="stat-item">点赞 4</div></article>');
    assert.equal((await nestedStats.run()).ok, true, 'nested metric items are not separate works'); await nestedStats.context.close();
    const titleAboutRisk = await fixture(row('安全验证说明', '', '播放 12'));
    assert.equal((await titleAboutRisk.run({ ...content, title: '安全验证说明' })).ok, true, 'a work title does not imply a verification challenge'); await titleAboutRisk.context.close();
    const table = await fixture('<table><thead><tr><th>标题</th><th>播放</th><th>点赞</th><th>发布</th></tr></thead><tbody><tr data-id="123456789"><td>完整作品标题</td><td>123</td><td>4</td><td>2026-11-05</td></tr><tr data-id="987654321"><td>完整作品标题</td><td>999</td><td>8</td><td>2026-11-05</td></tr></tbody></table>');
    assert.equal((await table.run()).ok, true, 'numeric table metrics use corresponding header and exact ID'); await table.context.close();
    const titleNumber = await fixture(row('播放100次', '', '发布于 2026-11-05'));
    assert.equal((await titleNumber.run({ ...content, title: '播放100次' })).ok, false, 'title and date numbers are not metrics'); await titleNumber.context.close();

    const search = await fixture('<input placeholder="搜索作品标题"><div id="results">' + row('其它作品') + '</div><script>document.querySelector("input").addEventListener("keydown",e=>{if(e.key==="Enter")document.querySelector("#results").innerHTML=' + JSON.stringify(row()) + '})</script>');
    assert.equal((await search.run()).ok, true, 'read-only labelled title search can locate older work'); await search.context.close();

    const paginated = await fixture(row('其它作品') + '<button>下一页</button><script>document.querySelector("button").onclick=()=>{document.querySelector("article").outerHTML=' + JSON.stringify(row()) + '}</script>');
    assert.equal((await paginated.run()).ok, true, 'exact read-only next-page button can locate work'); await paginated.context.close();

    const dcdArticle = 'https://mp.dcdapp.com/profile_v2/manage/content/article';
    const dcdVideo = 'https://mp.dcdapp.com/profile_v2/manage/content/video';
    const videoList = await fixture('', { platformInfo: { id: 'dongchedi', contentUrl: dcdArticle },
      adapters: { dongchedi: { probes: [{ headers: { referer: dcdArticle } }, { headers: { referer: dcdVideo } },
        { headers: { referer: 'https://mp.dcdapp.com/profile_v2/publish/video' } }] } },
      bodyForUrl: url => url === dcdVideo ? row() : row('其它作品'),
    });
    const videoResult = await videoList.run({ ...content, platform: 'dongchedi' });
    assert.equal(videoResult.ok, true, 'video work falls back from declared article to declared video management list');
    assert.equal(videoResult.screenshot.backendUrl, dcdVideo);
    assert.deepEqual(videoList.navigations, [dcdArticle, dcdVideo], 'no publishing or guessed detail URL is visited');
    await videoList.context.close();

    const ttVideo = 'https://mp.toutiao.com/profile_v4/manage/content/video';
    const ttArticle = 'https://mp.toutiao.com/profile_v4/manage/content/article';
    const articleList = await fixture('', { platformInfo: { id: 'toutiao', contentUrl: ttVideo, publish: { imageText: { url: ttArticle } } },
      bodyForUrl: url => url === ttArticle ? row() : row('其它作品'),
    });
    const articleResult = await articleList.run({ ...content, platform: 'toutiao' });
    assert.equal(articleResult.ok, true, 'article work falls back to already-declared article management list');
    assert.deepEqual(articleList.navigations, [ttVideo, ttArticle]);
    await articleList.context.close();

    const temporary = await fixture(row(), { temporary: true });
    assert.equal((await temporary.run()).ok, true); assert.equal(temporary.stats().contextCloses, 1);
    const unsupported = await fixture(row());
    assert.equal((await unsupported.run({ ...content, source: 'demo' })).ok, false);
    assert.equal((await unsupported.run({ ...content, accountId: 'other-account' })).ok, false);
    assert.equal(unsupported.stats().opens, 0); await unsupported.context.close();

    const timeout = await fixture(row(), { openDelay: 80, timeoutMs: 20 });
    const timeoutResult = await timeout.run(); assert.equal(timeoutResult.timedOut, true);
    await new Promise(resolve => setTimeout(resolve, 120));
    assert.equal(timeout.stats().pageCloses, 1, 'late-opening disposable page closes after cancellation');
    assert.equal(timeout.stats().contextCloses, 0); await timeout.context.close();
    const aborted = await fixture(row());
    const controller = new AbortController(); controller.abort();
    assert.equal((await aborted.run(content, { signal: controller.signal })).cancelled, true);
    assert.equal(aborted.stats().opens, 0); await aborted.context.close();

    console.log('PASS: real isolated DOM matching, unique full title, exact ID, duplicate/substrings/aggregate rejection, no-metrics rejection, login/risk refusal, search/pagination, PNG output, editor preservation, temporary-context cleanup and late-open cancellation. No live accounts or network.');
  } finally {
    if (browser) await browser.close();
    const cleanupPath = fs.realpathSync(directory);
    assert.equal(path.dirname(cleanupPath), tempRoot, 'only the isolated temporary fixture directory may be removed');
    assert.ok(path.basename(cleanupPath).startsWith('account-hub-content-shots-'));
    fs.rmSync(cleanupPath, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
