'use strict';
// 前端能力过滤回归：切换内容类型后，不能发这种内容的平台要从目标账号里自动消失并取消勾选。
// 静态 fixture 服务 + 真实 public 脚本，不连接线上服务、不访问平台、不建任务。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { chromium } = require('playwright-core');
const { PLATFORMS } = require('../lib/platforms');

const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-capability-ui-'));
process.env.AH_DATA_DIR = isolated;

const common = { summary: {}, running: false, createdAt: '2026-11-04T00:00:00Z', loginState: 'logged_in' };
const accounts = [
  { id: 'cap-channels-1', platform: 'channels', nickname: '视频号主号' },
  { id: 'cap-douyin-1', platform: 'douyin', nickname: '抖音主号' },
  { id: 'cap-zhihu-1', platform: 'zhihu', nickname: '知乎主号' },
  { id: 'cap-wechat-1', platform: 'wechat', nickname: '公众号（仅登录环境）' },
].map(a => ({ ...common, ...a, platformName: PLATFORMS.find(p => p.id === a.platform).name }));

const mutations = [];
const app = express();
app.use('/api', (req, res) => {
  if (req.method !== 'GET') {
    mutations.push(req.method + ' ' + req.path);
    return res.json({ ok: true, items: [] });
  }
  if (req.path === '/meta') return res.json({ ok: true, platforms: PLATFORMS, engine: null });
  if (req.path === '/accounts') return res.json({ ok: true, accounts });
  if (req.path === '/analytics') return res.json({ ok: true, totals: {}, series: [], platforms: [], top: [], days: 30 });
  if (req.path === '/wechat-sync') return res.json({ ok: true, sync: { manualOnly: true, lastBatch: null } });
  return res.json({ ok: true, items: [], jobs: [], total: 0 });
});
app.use(express.static(path.join(__dirname, '..', 'public')));

(async () => {
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  let browser;
  try {
    browser = await chromium.launch({ executablePath: require('../lib/browser').EXEC.path, headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort());
    await page.goto(origin, { waitUntil: 'networkidle' });
    await page.click('[data-view="distribute"]');
    await page.locator('#distAccounts input[data-acc]').first().waitFor();

    const selected = () => page.evaluate(() => S.distAccountIds.slice().sort());
    const shown = () => page.locator('#distAccounts input[data-acc]').evaluateAll(inputs => inputs.map(i => i.dataset.acc).sort());
    const input = id => page.locator(`#distAccounts input[data-acc="${id}"]`);
    const summary = () => page.locator('#distAccountFilterSummary').innerText();

    // 1) 视频模式：能发视频的平台都在；公众号这类只有登录环境的平台本来就不能分发，直接不出现
    assert.deepEqual(await shown(), ['cap-channels-1', 'cap-douyin-1', 'cap-zhihu-1']);
    assert.equal(await input('cap-wechat-1').count(), 0, '没有 publish 配置的平台不应出现在分发目标里');
    assert.match(await summary(), /已隐藏 1 个不支持视频的平台（微信公众号）/);

    // 2) 先选视频号 + 抖音，再切图文：视频号必须自动取消并从列表消失
    await input('cap-channels-1').check();
    await input('cap-douyin-1').check();
    assert.deepEqual(await selected(), ['cap-channels-1', 'cap-douyin-1']);

    await page.check('#distTypes input[value="imageText"]');
    assert.deepEqual(await selected(), ['cap-douyin-1'], '切换图文后视频号应被自动取消');
    assert.equal(await input('cap-channels-1').count(), 0, '视频号不应再出现在图文目标账号里');
    assert.deepEqual(await shown(), ['cap-douyin-1'], '只有抖音配了图文规则，其余平台（含没配图文的知乎）都要隐藏');
    assert.match(await page.locator('#toasts').innerText(), /已自动取消 1 个不支持图文的账号：微信视频号/);
    assert.match(await summary(), /已隐藏 3 个不支持图文的平台（微信视频号、知乎、微信公众号）/, '提示里要说明隐藏了哪些平台');
    await page.locator('#distAccounts').scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(process.env.AH_TEST_DATA_DIR || path.join(__dirname, '..', 'shots'), 'dist-capability-imageText.png') });

    // 3) 切回视频：平台重新出现，但不会替用户重新勾上
    await page.check('#distTypes input[value="video"]');
    assert.equal(await input('cap-channels-1').count(), 1);
    assert.equal(await input('cap-channels-1').isChecked(), false, '切回来不自动恢复选择');
    assert.deepEqual(await selected(), ['cap-douyin-1']);

    // 4) 切文章：抖音不支持文章，同样被取消并隐藏
    await page.check('#distTypes input[value="article"]');
    assert.deepEqual(await selected(), [], '抖音不支持文章，应被自动取消');
    assert.equal(await input('cap-douyin-1').count(), 0);
    assert.deepEqual(await shown(), ['cap-zhihu-1']);
    assert.match(await summary(), /已隐藏 3 个不支持文章的平台（微信视频号、抖音、微信公众号）/);

    // 5) 兜底：一条能发的账号都没有时，说明原因而不是笼统说"还没有账号"
    await page.evaluate(() => {
      S.accounts = S.accounts.filter(a => a.platform !== 'zhihu');
      renderDistAccounts();
    });
    assert.match(await page.locator('#distAccounts').innerText(), /没有能发文章的账号/);
    assert.match(await page.locator('#distAccounts').innerText(), /微信视频号、抖音/);

    assert.deepEqual(errors, []);
    assert.deepEqual(mutations, [], '本测试不应触发任何建任务/保存请求');
    console.log('PASS: 视频/图文/文章切换自动取消并隐藏不支持的平台、说明隐藏原因、切回不自动恢复、无平台的账号默认不可分发；无建任务请求。');
  } finally {
    if (browser) await browser.close();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(isolated, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
