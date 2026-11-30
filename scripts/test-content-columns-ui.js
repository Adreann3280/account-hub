'use strict';
// 内容与流量 · 表格维度显示（浏览器用例）
// 依赖 127.0.0.1:5178 上有运行中的实例（与其它 UI 用例一致），账号与内容接口用夹具拦截。
const assert = require('node:assert/strict');
const path = require('node:path');
const OUT = process.env.AH_TEST_DATA_DIR || path.join(__dirname, '..', 'shots');
const { chromium } = require('playwright-core');
const BASE = process.env.AH_BASE || 'http://127.0.0.1:5178';
const HIDDEN_KEY = 'ah-content-hidden-columns-v1';

(async () => {
  const browser = await chromium.launch({ executablePath: require('../lib/browser').EXEC.path, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));

    const accounts = [
      { id: 'a1', nickname: '阿蓝', platform: 'douyin', platformName: '抖音', group: '餐饮探店号', platformProfile: { name: '阿蓝' } },
      { id: 'a2', nickname: '阿绿', platform: 'xiaohongshu', platformName: '小红书', group: '服饰种草号', platformProfile: { name: '阿绿' } },
    ].map(a => ({ ...a, summary: {}, running: false, createdAt: new Date().toISOString() }));

    const now = Date.now();
    const rows = Array.from({ length: 8 }, (_, i) => {
      const account = accounts[i % 2];
      return {
        id: 'c' + i,
        extId: 'ext' + i,
        accountId: account.id,
        accountName: account.nickname,
        platform: account.platform,
        title: '维度测试作品 ' + (i + 1) + ' · 一个够长的标题用来撑住标题列',
        url: 'https://example.com/work/' + i,
        shareUrl: 'https://example.com/share/' + i,
        publishedAt: new Date(now - i * 3600e3).toISOString(),
        publicationStatus: i % 3 === 0 ? 'published' : 'uploaded',
        source: i % 4 === 0 ? 'distribution' : 'live',
        stats: { views: 1000 + i * 137, likes: 80 + i, comments: 5 + i, shares: 2 + i, favs: 9 + i },
      };
    });

    let contentRequests = 0;
    await page.route('**/api/accounts', r => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, accounts }) }));
    await page.route('**/api/contents?**', r => {
      contentRequests++;
      const p = new URL(r.request().url()).searchParams;
      const found = rows.filter(c => (!p.get('accountId') || c.accountId === p.get('accountId')) && (!p.get('platform') || c.platform === p.get('platform')));
      return r.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, total: found.length, contents: found }) });
    });

    const enterContent = async () => {
      await page.goto(BASE + '/', { waitUntil: 'networkidle' });
      await page.click('[data-view="content"]');
      await page.waitForFunction(() => !S.contentsLoading && S.contents.length === 8);
    };
    const visibleHeads = () => page.locator('.content-data-table thead th:not([hidden])').count();
    const headTexts = () => page.locator('.content-data-table thead th:not([hidden])').evaluateAll(l => l.map(x => x.textContent.trim()).filter(Boolean));
    const tableMinWidth = () => page.locator('.content-data-table').evaluate(el => el.style.minWidth);
    const tableWidth = () => page.locator('.content-data-table').evaluate(el => el.getBoundingClientRect().width);
    const colWidth = key => page.locator(`.content-data-table thead th[data-col="${key}"]`).evaluate(el => el.getBoundingClientRect().width);
    const colHidden = key => page.locator(`.content-data-table [data-col="${key}"]`).evaluateAll(l => l.every(x => x.hidden));
    const summaryText = () => page.locator('#filterColumnsSummary').innerText();
    const openPanel = async () => {
      if (!await page.locator('#filterColumns').evaluate(el => el.open)) await page.locator('#filterColumns summary').click();
    };
    // 点表格里任何地方都会关掉下拉（document 上的外点关闭），所以每次操作面板前先确认它是开着的
    const setColumn = async (key, checked) => {
      await openPanel();
      const sel = `[data-content-column="${key}"]`;
      if (checked) await page.check(sel); else await page.uncheck(sel);
    };
    // 组头可能是半选状态：click() 是原生切换，半选 → 先全选，再点一次才全不选
    const setGroup = async (group, checked) => {
      await openPanel();
      const input = page.locator(`[data-content-column-group="${group}"]`);
      for (let i = 0; i < 3; i++) {
        const st = await input.evaluate(el => ({ checked: el.checked, indeterminate: el.indeterminate }));
        if (!st.indeterminate && st.checked === checked) return;
        await input.click();
      }
      throw new Error('组头状态没有到达预期：' + group + ' → ' + checked);
    };
    const clickAllColumns = async () => { await openPanel(); await page.click('#btnContentColumnsAll'); };

    await enterContent();
    await openPanel();

    // 1) 初始：14 列全显示，13 个维度全勾选，4 个组头全选
    assert.equal(await visibleHeads(), 14, '默认 14 列（含勾选列）');
    assert.equal(await page.locator('[data-content-column]').count(), 13, '13 个可隐藏维度');
    assert.equal(await page.locator('[data-content-column]:checked').count(), 13, '默认全勾选');
    assert.equal(await page.locator('[data-content-column-group]:checked').count(), 4, '默认 4 组全选');
    assert.equal(await summaryText(), '显示维度');
    assert.equal(await tableMinWidth(), '1620px', '全显示时表格下限 1620');
    assert.equal(await tableWidth(), 1620, '全显示时表格宽 1620（超出容器横向滚动）');
    assert.equal(await page.evaluate(k => localStorage.getItem(k), HIDDEN_KEY), null, '默认不写存档');
    assert.deepEqual(await headTexts(), ['标题', '后台数据截图', '作品 / 分享链接', '账号', '平台', '播放', '点赞', '评论', '分享', '收藏', '发布时间 / 上传时间', '发布状态', '来源']);
    await page.screenshot({ path: path.join(OUT, 'content-columns-initial.png'), clip: { x: 0, y: 0, width: 1600, height: 620 } });

    // 2) 隐藏单个指标列：表头/单元格一起消失，表格下限与组计数跟着变，且不重新请求数据
    const requestsBefore = contentRequests;
    await setColumn('likes', false);
    assert.equal(await colHidden('likes'), true, '点赞列整列 hidden');
    assert.equal(await page.locator('.content-data-table [data-col="likes"]').count(), 9, '1 个表头 + 8 行');
    assert.equal(await visibleHeads(), 13);
    assert.equal(await summaryText(), '已隐藏 1 项');
    assert.equal(await tableMinWidth(), '1556px');
    assert.equal(await page.locator('[data-content-column-group="metrics"]').evaluate(el => el.indeterminate), true, '指标组头半选');
    assert.equal(await page.locator('[data-content-column-count="metrics"]').innerText(), '4/5');
    assert.deepEqual(await page.evaluate(k => JSON.parse(localStorage.getItem(k)), HIDDEN_KEY), ['likes']);
    assert.equal(contentRequests, requestsBefore, '隐藏维度不重新拉数据');

    // 3) 行勾选在隐藏/显示之间保持
    await page.check('.content-data-table tbody tr:first-child [data-content-select]');
    await setColumn('comments', false);
    await setColumn('comments', true);
    assert.equal(await page.evaluate(() => S.contentSelected.size), 1, '勾选不因重绘丢失');
    assert.equal(await page.locator('.content-data-table tbody tr:first-child').evaluate(el => el.classList.contains('is-checked')), true);

    // 4) 整组隐藏（指标组）→ 5 项；再隐藏截图 → 6 项，下限 1100
    await setGroup('metrics', false);
    assert.equal(await page.locator('[data-content-column="likes"]').evaluate(el => el.checked), false);
    assert.equal(await page.locator('[data-content-column-group="metrics"]').evaluate(el => el.indeterminate), false);
    assert.equal(await page.locator('[data-content-column-count="metrics"]').innerText(), '0/5');
    assert.equal(await visibleHeads(), 9);
    assert.equal(await tableMinWidth(), '1300px', '只剩 9 列时下限 1300');
    await setColumn('screenshot', false);
    assert.equal(await visibleHeads(), 8);
    assert.equal(await colHidden('screenshot'), true);
    assert.equal(await summaryText(), '已隐藏 6 项');
    assert.equal(await tableMinWidth(), '1100px');
    assert.equal(await tableWidth(), 1100, '列少时表格按可见列总宽收缩，不把宽度摊给剩下的列');
    assert.ok(Math.abs(await colWidth('dates') - 132) <= 1, '隐藏后时间列仍按 132px 渲染：' + await colWidth('dates'));
    assert.ok(Math.abs(await colWidth('title') - 220) <= 1, '标题列不被拉伸：' + await colWidth('title'));
    assert.equal(await page.locator('[data-content-column-group="content"]').evaluate(el => el.indeterminate), true);
    assert.equal(await page.locator('[data-content-column-count="content"]').innerText(), '2/3');
    await page.screenshot({ path: path.join(OUT, 'content-columns-hidden.png'), clip: { x: 0, y: 0, width: 1600, height: 620 } });

    // 5) 刷新后保持：表格仍隐藏 6 列，面板勾选同步
    await page.reload({ waitUntil: 'networkidle' });
    await page.click('[data-view="content"]');
    await page.waitForFunction(() => !S.contentsLoading && S.contents.length === 8);
    assert.equal(await visibleHeads(), 8, '刷新后仍是 8 列');
    assert.equal(await page.locator('[data-content-column]:checked').count(), 7);
    assert.equal((await page.locator('[data-content-column-count="metrics"]').textContent()).trim(), '0/5');
    assert.equal(await page.locator('[data-content-column="likes"]').evaluate(el => el.checked), false, '刷新后点赞仍未勾选');
    assert.equal(await page.locator('[data-content-column-group="metrics"]').evaluate(el => el.checked), false);
    assert.equal(await summaryText(), '已隐藏 6 项');

    // 6) 全部显示：一键恢复，存档删除
    await clickAllColumns();
    assert.equal(await visibleHeads(), 14);
    assert.equal(await page.locator('[data-content-column]:checked').count(), 13);
    assert.equal(await summaryText(), '显示维度');
    assert.equal(await page.evaluate(k => localStorage.getItem(k), HIDDEN_KEY), null);
    assert.equal(await tableMinWidth(), '1620px');

    // 7) 至少保留一项：整组关到只剩时间组那一组时被拒绝并提示
    await setGroup('content', false);
    await setGroup('owner', false);
    await setGroup('metrics', false);
    assert.equal(await summaryText(), '已隐藏 10 项');
    // 这一下会被拒绝：点完组头由 syncContentColumnIndicators 拨回全选（所以不能用 setGroup 的收敛循环）
    await openPanel();
    await page.locator('[data-content-column-group="time"]').click();
    await page.waitForSelector('#toasts .toast.warn');
    assert.match(await page.locator('#toasts .toast.warn').first().innerText(), /至少保留一项维度/);
    assert.equal(await summaryText(), '已隐藏 10 项', '拒绝后隐藏数不变');
    assert.equal(await page.locator('[data-content-column-group="time"]').evaluate(el => el.checked), true, '组头被拨回全选');
    assert.equal(await page.locator('[data-content-column-count="time"]').innerText(), '3/3');
    assert.equal(await visibleHeads(), 4, '只剩勾选列 + 3 个时间列');
    assert.equal(await tableWidth(), 348, '只剩 4 列时表格宽 348，勾选列不会被撑开');
    assert.ok(Math.abs(await colWidth('pick') - 36) <= 1, '勾选列保持 36px：' + await colWidth('pick'));
    await page.screenshot({ path: path.join(OUT, 'content-columns-guard.png'), clip: { x: 0, y: 0, width: 1600, height: 620 } });

    // 8) 导出字段与维度解耦：隐藏了指标列，导出字段表里仍有点赞/播放
    const fields = await page.evaluate(() => CONTENT_CSV_FIELDS.map(f => f.key));
    assert.ok(fields.includes('likes') && fields.includes('views'), '导出字段不受隐藏影响');
    assert.ok(fields.includes('title') && fields.includes('account'));
    assert.equal(await page.locator('#btnContentExport').isEnabled(), true);

    // 9) 整表重画的入口（改每页条数）也要把隐藏状态落回去
    await clickAllColumns();  // 先把上一段留下的 10 项隐藏恢复，便于断言 12
    await setColumn('likes', false);
    await setColumn('source', false);
    assert.equal(await visibleHeads(), 12);
    await page.selectOption('#contentTable [data-content-page-size]', '50');
    assert.equal(await visibleHeads(), 12, '改每页条数重画后仍保持隐藏');
    assert.equal(await summaryText(), '已隐藏 2 项');
    await page.selectOption('#contentTable [data-content-page-size]', '100');
    assert.equal(await colHidden('source'), true);
    assert.equal(await page.evaluate(() => S.contents.length), 8, '换页不重新拉数据');

    // 收尾：恢复到全显示，便于手工查看
    await clickAllColumns();
    assert.equal(await page.evaluate(k => localStorage.getItem(k), HIDDEN_KEY), null);
    assert.deepEqual(errors, []);
    console.log('PASS: 维度隐藏 / 组头半选与计数 / 整组开关 / 刷新保持 / 全部显示 / 至少保留一项 / 不重拉数据 / 导出不受影响');
  } finally {
    await browser.close();
  }
})().catch(e => { console.error(e); process.exitCode = 1; });
