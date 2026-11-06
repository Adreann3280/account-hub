'use strict';
/**
 * 发布页表单探测：用账号自己的浏览器环境打开平台发布页，把可交互元素导出来，
 * 用来校准 lib/platforms.js 里的 selectors（上传框 / 标题 / 正文 / 发布按钮）。
 *
 * 用法（先把该账号的浏览器窗口关掉，否则 profile 被占用）：
 *   node scripts/probe-publish-form.js --account acc_xxxxxxxxxxxx
 *   node scripts/probe-publish-form.js --account acc_xxxxxxxxxxxx --url https://cp.kuaishou.com/article/publish/video
 *   node scripts/probe-publish-form.js --account acc_xxxxxxxxxxxx --kind imageText
 *
 * 只读：不填写、不上传、不提交，只在目标页面停留几秒后关闭。
 */
const fs = require('fs');
const path = require('path');
const store = require('../lib/store');
const browserMod = require('../lib/browser');
const { getPlatform } = require('../lib/platforms');

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}

const accountId = arg('account');
const kind = arg('kind', 'video');
if (!accountId) {
  console.error('缺少 --account <账号ID>');
  process.exit(2);
}
const acc = store.getAccount(accountId);
if (!acc) {
  console.error('账号不存在：' + accountId);
  process.exit(2);
}
const platform = getPlatform(acc.platform);
const pub = (platform && platform.publish) || {};
const targetUrl = arg('url') || (kind === 'imageText' ? pub.imageText && pub.imageText.url : pub.url);
if (!targetUrl) {
  console.error(`平台 ${acc.platform} 没有配置 ${kind} 的发布页地址，请用 --url 指定`);
  process.exit(2);
}

const SHOT_DIR = path.join(__dirname, '..', 'shots');

(async () => {
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  const r = await browserMod.open(acc, { headless: true, url: targetUrl });
  const page = r.page;
  await page.waitForLoadState('domcontentloaded', { timeout: 20000 }).catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(2500);

  const info = await page.evaluate(() => {
    const txt = (el) => (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 24);
    const attrs = (el) => {
      const out = {};
      for (const a of ['type', 'accept', 'placeholder', 'class', 'name', 'id', 'role', 'aria-label']) {
        const v = el.getAttribute(a);
        if (v) out[a] = v.length > 90 ? v.slice(0, 90) + '…' : v;
      }
      return out;
    };
    const files = [...document.querySelectorAll('input[type=file]')].map((el) => {
      let ctx = '';
      let node = el.parentElement;
      for (let d = 0; d < 6 && node; d += 1, node = node.parentElement) {
        const t = (node.innerText || '').replace(/\s+/g, ' ').trim();
        if (t) { ctx = t.slice(0, 60); break; }
      }
      let hiddenAncestor = false;
      let anc = el.parentElement;
      for (let d = 0; d < 8 && anc; d += 1, anc = anc.parentElement) {
        const cs = getComputedStyle(anc);
        if (cs.display === 'none' || cs.visibility === 'hidden') { hiddenAncestor = true; break; }
      }
      return Object.assign(attrs(el), { context: ctx, hiddenAncestor });
    });
    const coverTriggers = [...document.querySelectorAll('button,a,span,div,label')]
      .filter((el) => {
        const t = (el.innerText || '').replace(/\s+/g, '').trim();
        if (!t || t.length > 12) return false;
        if (!/封面/.test(t)) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      })
      .slice(0, 12)
      .map((el) => ({ text: txt(el), tag: el.tagName.toLowerCase(), class: attrs(el).class || '' }));
    const inputs = [...document.querySelectorAll('input:not([type=file])')]
      .filter((el) => el.type !== 'hidden')
      .slice(0, 40)
      .map((el) => attrs(el));
    const textareas = [...document.querySelectorAll('textarea')].slice(0, 20).map((el) => attrs(el));
    const editables = [...document.querySelectorAll('[contenteditable="true"]')]
      .slice(0, 20)
      .map((el) => Object.assign(attrs(el), { text: txt(el) }));
    const buttons = [...document.querySelectorAll('button, [role=button], .ant-btn, .kx-btn')]
      .map((el) => Object.assign(attrs(el), { text: txt(el) }))
      .filter((b) => b.text)
      .slice(0, 40);
    return {
      url: location.href,
      title: document.title,
      bodyLen: document.body ? document.body.innerText.length : 0,
      files,
      coverTriggers,
      inputs,
      textareas,
      editables,
      buttons,
      iframes: [...document.querySelectorAll('iframe')].map((f) => f.src).slice(0, 5),
    };
  });

  const shot = path.join(SHOT_DIR, 'probe-' + acc.platform + '-' + kind + '.png');
  await page.screenshot({ path: shot, fullPage: false }).catch(() => {});

  console.log(JSON.stringify(info, null, 2));
  console.log('\n截图：' + shot);
  console.log('提示：本脚本不提交，页面停留结束后自动关闭');
  await page.waitForTimeout(1500);
  await browserMod.close(acc.id).catch(() => {});
  process.exit(0);
})().catch(async (e) => {
  console.error('探测失败：' + e.message);
  await browserMod.close(accIdSafe()).catch(() => {});
  process.exit(1);
});

function accIdSafe() {
  return accountId;
}
