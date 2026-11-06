'use strict';
/**
 * 后台搜索框抓包：找出各平台「内容管理页搜索框」对应的真实接口
 *
 * 思路：不猜参数名，直接打开管理页 → 在搜索框里打词 → 截页面自己发出的请求。
 * 对比搜索前后发出去的 URL，新增/变化的那条就是搜索接口。
 *
 * 用法：
 *   node scripts/probe-search-box.js <platform> [accountId] [keyword]
 *   node scripts/probe-search-box.js sohu
 *
 * 输出：
 *   ① 页面上找到的所有输入框（判断哪个是搜索框）
 *   ② 搜索动作之后发出的 JSON 请求（URL / 状态 / 条目数 / 前 3 个标题）
 *   ③ 与列表请求的 URL 差异（新增了哪些 query 参数）
 */
const fs = require('fs');
const path = require('path');
const store = require('../lib/store');
const browser = require('../lib/browser');
const { getPlatform } = require('../lib/platforms');

const PAGES = {
  sohu: 'https://mp.sohu.com/mpfe/v4/contentManagement/news/articlelist',
  yiche: 'https://mp.yiche.com/detailManage',
  kuaishou: 'https://cp.kuaishou.com/article/manage/video',
  xiaohongshu: 'https://creator.xiaohongshu.com/new/note-manager',
  baijiahao: 'https://baijiahao.baidu.com/builder/rc/content',
  // 以下六个是「上一轮断言没有搜索框」的平台，需要逐个核实
  zhihu: 'https://www.zhihu.com/creator/manage/creation/all',
  dongchedi: 'https://mp.dcdapp.com/profile_v2/manage/content/article',
  channels: 'https://channels.weixin.qq.com/platform/post/list',
  douyin: 'https://creator.douyin.com/creator-micro/content/manage',
  toutiao: 'https://mp.toutiao.com/profile_v4/manage/content/video',
  // 微博没有创作者后台，个人主页顶部的搜索框才是「搜我的微博」的入口
  weibo: (acc) => 'https://weibo.com/u/' + ((acc.platformProfile && acc.platformProfile.id) || acc.homeId || ''),
};

const argv = process.argv.slice(2);
const platform = argv[0];
const forcedAcc = argv[1];
const KW = argv[2] || process.env.AUDIT_KW || '极狐';
if (!platform || !PAGES[platform]) {
  console.error('用法: node scripts/probe-search-box.js <' + Object.keys(PAGES).join('|') + '> [accountId] [keyword]');
  process.exit(2);
}

const isStatic = (u) => /\.(png|jpe?g|webp|gif|css|js|woff2?|svg|ico|mp4|map)(\?|$)/i.test(u);

function qs(u) {
  try {
    const url = new URL(u);
    const out = {};
    url.searchParams.forEach((v, k) => (out[k] = v));
    return { path: url.pathname, q: out };
  } catch (e) {
    return { path: u, q: {} };
  }
}

function parseAny(json) {
  // 不依赖平台解析器，粗暴找第一个「对象数组」当条目列表
  const found = [];
  const walk = (node, depth) => {
    if (depth > 4 || !node || typeof node !== 'object') return;
    for (const [k, v] of Object.entries(node)) {
      if (Array.isArray(v) && v.length && typeof v[0] === 'object' && v[0] !== null) {
        const hasTitle = v.some((x) => x && (x.title || x.display_title || x.name || x.article_title || x.postTitle));
        if (hasTitle) found.push({ key: k, arr: v });
      } else if (v && typeof v === 'object') walk(v, depth + 1);
    }
  };
  walk(json, 0);
  if (!found.length) return null;
  found.sort((a, b) => b.arr.length - a.arr.length);
  return found[0];
}

function titleOf(o) {
  return String(o.title || o.display_title || o.name || o.article_title || o.postTitle || o.desc || '').slice(0, 26);
}

(async () => {
  const accs = store.listAccounts().filter((a) => a.platform === platform);
  const acc = forcedAcc ? store.getAccount(forcedAcc) : accs.find((a) => a.loginState === 'logged_in') || accs[0];
  if (!acc) return console.error('该平台没有账号: ' + platform);

  const plat = getPlatform(platform);
  // 头条号后台、视频号 iframe 在 headless 下都渲染不出来（白屏 / 只有 0 个 input），
  // 这两个必须用有头模式（PROBE_HEADED=1）才能看到真实 DOM。
  const headed = process.env.PROBE_HEADED === '1';
  if (headed) console.log('（有头模式：会弹出浏览器窗口）');
  console.log('════ ' + platform + ' · ' + (acc.nickname || acc.id) + ' · 关键词「' + KW + '」════');
  const opened = await browser.open(acc, { headless: !headed, newPage: true });
  const page = opened.page;
  const ctx = opened.context;

  const seen = [];      // 所有 JSON 响应（含搜索前）
  let phase = 'before'; // before | after
  ctx.on('response', async (res) => {
    try {
      const u = res.url();
      if (isStatic(u)) return;
      const ct = (res.headers()['content-type'] || '').toLowerCase();
      if (!ct.includes('json') && !/\/api\/|\/rest\/|\/model\/|action=/.test(u)) return;
      let json = null;
      try { json = await res.json(); } catch (e) { return; }
      if (!json) return;
      const list = parseAny(json);
      const req = res.request();
      let post = '';
      try { post = req.postData() || ''; } catch (e) {}
      seen.push({
        phase,
        url: u,
        method: req.method(),
        post: post.slice(0, 1200),
        status: res.status(),
        items: list ? list.arr.length : 0,
        listKey: list ? list.key : '',
        first: list ? list.arr.slice(0, 3).map(titleOf) : [],
      });
    } catch (e) {}
  });

  try {
    const pageUrl = typeof PAGES[platform] === 'function' ? PAGES[platform](acc) : PAGES[platform];
    await page.goto(pageUrl, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch((e) => console.log('打开失败: ' + e.message));
    await page.waitForTimeout(8000);
    console.log('标题: ' + (await page.title().catch(() => '')) + ' | 当前地址: ' + page.url());

    /* ① 列出页面上的输入框 */
    const inputs = await page.evaluate(() =>
      Array.from(document.querySelectorAll('input')).map((el, i) => {
        const r = el.getBoundingClientRect();
        return {
          i,
          type: el.type || 'text',
          ph: el.placeholder || '',
          cls: String(el.className || '').slice(0, 60),
          visible: r.width > 0 && r.height > 0,
          val: el.value || '',
        };
      })
    );
    console.log('\n---- 页面输入框 ----');
    if (!inputs.length) {
      // 找不到 input 时别急着下结论：可能是自定义组件、contenteditable、iframe 或还没渲染完
      const diag = await page.evaluate(() => {
        const txt = (document.body && document.body.innerText) || '';
        const hit = txt.split('\n').map((s) => s.trim()).filter((s) => /搜索|筛选|查找/.test(s)).slice(0, 10);
        return {
          inputs: document.querySelectorAll('input').length,
          textareas: document.querySelectorAll('textarea').length,
          editable: document.querySelectorAll('[contenteditable="true"]').length,
          iframes: Array.from(document.querySelectorAll('iframe')).map((f) => f.src).slice(0, 5),
          searchish: hit,
          bodyLen: txt.length,
        };
      }).catch((e) => ({ err: e.message }));
      console.log('  （没有 input）诊断: ' + JSON.stringify(diag));
    }
    inputs.forEach((x) => console.log('  [' + x.i + '] ' + (x.visible ? '可见' : '隐藏') + ' type=' + x.type + ' ph="' + x.ph + '" cls=' + x.cls + ' val="' + x.val + '"'));

    /* ② 选搜索框并输入 */
    const forceIdx = process.env.PROBE_INPUT !== undefined ? Number(process.env.PROBE_INPUT) : null;
    const pick = forceIdx !== null && inputs[forceIdx]
      ? inputs[forceIdx]
      : inputs.find((x) => x.visible && /搜索|标题|关键词|请输入|内容|作品/i.test(x.ph)) ||
        inputs.find((x) => x.visible && x.type === 'search') ||
        inputs.find((x) => x.visible && /search/i.test(x.cls)) ||
        inputs.find((x) => x.visible);
    if (!pick) {
      console.log('\n!! 没找到可用的搜索框（请结合上面的诊断判断是 iframe / 自定义组件 / 还是真没有）');
    } else {
      console.log('\n---- 用第 [' + pick.i + '] 个输入框（ph="' + pick.ph + '"）搜索「' + KW + '」----');
      phase = 'after';
      const loc = page.locator('input').nth(pick.i);
      await loc.click({ timeout: 5000 }).catch(() => {});
      await loc.fill(KW, { timeout: 5000 }).catch((e) => console.log('  填充失败: ' + e.message.slice(0, 80)));
      await page.waitForTimeout(800);
      await loc.press('Enter').catch(() => {});
      await page.waitForTimeout(1200);
      // 有些后台是「点搜索按钮」才发请求：试几个常见按钮文案
      for (const label of ['搜索', '查询', '搜 索']) {
        const btn = page.locator('button:has-text("' + label + '")').first();
        if (await btn.count().catch(() => 0)) {
          await btn.click({ timeout: 4000 }).then(() => console.log('  点击按钮「' + label + '」')).catch(() => {});
          break;
        }
      }
      await page.waitForTimeout(6000);
    }

    /* ③ 报告搜索后的请求 */
    const before = seen.filter((s) => s.phase === 'before');
    const after = seen.filter((s) => s.phase === 'after');
    console.log('\n---- 搜索前已发出的 JSON 请求（' + before.length + ' 条）----');
    before.slice(-8).forEach((s) => console.log('  ' + s.status + ' n=' + String(s.items).padEnd(3) + ' ' + s.url.slice(0, 130)));

    console.log('\n---- 搜索后发出的 JSON 请求（' + after.length + ' 条）----');
    if (!after.length) console.log('  （一条都没截到 —— 搜索可能是前端本地过滤，或接口被缓存）');
    after.forEach((s) => {
      console.log('\n  ★ ' + s.status + ' 条目=' + s.items + ' 列表字段=' + s.listKey + ' [' + s.method + ']');
      console.log('    ' + s.url.slice(0, 260));
      if (s.post) console.log('    body: ' + s.post.replace(/\s+/g, ' ').slice(0, 600));
      if (s.first.length) console.log('    ' + s.first.join(' | '));
    });

    /* ④ 与列表请求做参数差异对比 */
    const base = before.filter((s) => s.items > 0).slice(-1)[0];
    const hit = after.filter((s) => s.items > 0)[0];
    if (base && hit) {
      const a = qs(base.url);
      const b = qs(hit.url);
      console.log('\n---- 参数差异（列表 → 搜索）----');
      console.log('  路径: ' + a.path + (a.path === b.path ? '（相同）' : ' → ' + b.path));
      const keys = new Set([...Object.keys(a.q), ...Object.keys(b.q)]);
      for (const k of keys) {
        if (String(a.q[k] ?? '') !== String(b.q[k] ?? '')) {
          console.log('  ' + k + ': "' + String(a.q[k] ?? '') + '" → "' + String(b.q[k] ?? '') + '"   ← 关键词参数');
        }
      }
    } else {
      console.log('\n---- 没有可比对的「列表请求 vs 搜索请求」 ----');
    }

    const out = path.join(__dirname, '..', 'tmp-sniff', 'searchbox-' + platform + '-' + Date.now() + '.json');
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify({ platform, account: acc.id, keyword: KW, inputs, seen }, null, 1));
    console.log('\n明细: ' + out);
  } finally {
    await browser.close(acc.id).catch(() => {});
    process.exit(0);
  }
})();
