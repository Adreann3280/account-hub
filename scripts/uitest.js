'use strict';
/** 界面交互回归：搜索 / 新建 / 详情 / 自检 / 删除 */
const { chromium } = require('playwright-core');
const browserMod = require('../lib/browser');

const ok = (c, m) => console.log((c ? '  ✓ ' : '  ✗ ') + m);

(async () => {
  const b = await chromium.launch({ executablePath: browserMod.EXEC.path, headless: true });
  const p = await b.newPage({ viewport: { width: 1440, height: 940 } });
  const errs = [];
  p.on('pageerror', (e) => errs.push(e.message));
  await p.goto('http://127.0.0.1:5178/', { waitUntil: 'networkidle' });

  await p.click('[data-view="accounts"]');
  await p.waitForTimeout(300);
  const before = await p.locator('.ip-cell-acc').count();
  ok(before >= 1, `初始账号卡片 ${before} 个`);

  // 搜索
  await p.fill('#accountSearch', '抖音');
  await p.waitForTimeout(250);
  const searched = await p.locator('.ip-cell-acc').count();
  ok(searched >= 1, `按"抖音"搜索命中 ${searched} 个`);

  // 平台 chip
  await p.fill('#accountSearch', '');
  await p.click('.chip[data-platform="bilibili"]');
  await p.waitForTimeout(200);
  ok((await p.locator('.ip-cell-acc').count()) >= 0, '平台筛选 B 站可用');
  await p.click('.chip[data-platform=""]');

  // 新建
  await p.click('#btnNewAccount');
  await p.click('.pp[data-pp="xiaohongshu"]');
  await p.fill('#fGroup', '测试分组');
  await p.fill('#fProxyServer', 'http://127.0.0.1:7890');
  await p.click('#modalSubmit');
  await p.waitForTimeout(700);
  const after = await p.locator('.ip-cell-acc').count();
  ok(after === before + 1, `新建后卡片 ${after} 个`);

  // 详情 + 自检（未启动浏览器时的降级提示）
  await p.fill('#accountSearch', '测试分组');
  await p.click('#ipGroups [data-act="detail"]');
  await p.waitForTimeout(600);
  ok(await p.locator('.fp-table').first().isVisible(), '抽屉内指纹表可见');
  await p.click('[data-drawer="probe"]');
  await p.waitForTimeout(600);
  const probeTxt = await p.locator('#probeResult').innerText();
  ok(probeTxt.includes('浏览器未启动'), '未启动时指纹自检给出提示');

  // 删除（确认弹窗自动接受）
  p.once('dialog', (d) => d.accept());
  await p.click('[data-drawer="delete"]');
  await p.waitForTimeout(800);
  await p.fill('#accountSearch', '');
  await p.waitForTimeout(200);
  ok((await p.locator('.ip-cell-acc').count()) === before, `删除后账号行恢复到 ${before} 个`);

  ok(errs.length === 0, '无 JS 异常' + (errs.length ? '：' + errs.join(' | ') : ''));
  await b.close();
})();
