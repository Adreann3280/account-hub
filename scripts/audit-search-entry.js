'use strict';
/**
 * 搜索入口审查：用真实登录态逐个平台实测
 *
 * 目的：确认每个平台到底走哪条搜索通道，不靠猜。
 *   - keyword 参数加进去，返回条目变少且标题都含关键词 → 原生搜索生效
 *   - 加参数后条目数不变、标题不变 → 参数被忽略，只能本地过滤
 *   - 翻页参数能换出不同条目 → 可翻页
 *   - 换不出来 → 只能取首页
 *
 * 用法：
 *   node scripts/audit-search-entry.js <platform>            # 自动取该平台第一个已登录账号
 *   node scripts/audit-search-entry.js <platform> <accountId>
 *   node scripts/audit-search-entry.js all                   # 跑全部可疑平台
 *
 * 结果同时写到 tmp-sniff/audit-<stamp>.json。
 */
const fs = require('fs');
const path = require('path');
const store = require('../lib/store');
const browser = require('../lib/browser');
const { getPlatform } = require('../lib/platforms');
const { ADAPTERS } = require('../lib/collect');

const OUT_DIR = path.join(__dirname, '..', 'tmp-sniff');
const KW = process.env.AUDIT_KW || '哈弗';

/* 每个平台要对比的请求。标 keyword:<param> 表示把关键词拼到该参数上。 */
const CASES = {
  bilibili: [
    { label: 'base', url: 'https://member.bilibili.com/x/web/archives?status=is_pubing,pubed,not_pubed&pn=1&ps=30&coop=1&interactive=1' },
    { label: 'keyword', keywordParam: 'keyword', url: 'https://member.bilibili.com/x/web/archives?status=is_pubing,pubed,not_pubed&pn=1&ps=30&coop=1&interactive=1&keyword=' },
    { label: 'pn=2', url: 'https://member.bilibili.com/x/web/archives?status=is_pubing,pubed,not_pubed&pn=2&ps=30&coop=1&interactive=1' },
  ],
  zhihu: [
    { label: 'base', url: 'https://www.zhihu.com/api/v4/creators/creations/v2/all?start=0&end=0&limit=20&offset=0&need_co_creation=1&sort_type=created' },
    { label: 'keyword', keywordParam: 'keyword', url: 'https://www.zhihu.com/api/v4/creators/creations/v2/all?start=0&end=0&limit=20&offset=0&need_co_creation=1&sort_type=created&keyword=' },
    { label: 'offset=20', url: 'https://www.zhihu.com/api/v4/creators/creations/v2/all?start=0&end=0&limit=20&offset=20&need_co_creation=1&sort_type=created' },
  ],
  weibo: [
    { label: 'base', url: (acc) => 'https://weibo.com/ajax/statuses/mymblog?uid=' + acc.platformProfile.id + '&page=1&feature=0' },
    { label: 'keyword', keywordParam: 'keyword', url: (acc) => 'https://weibo.com/ajax/statuses/mymblog?uid=' + acc.platformProfile.id + '&page=1&feature=0&keyword=' },
    { label: 'q=', keywordParam: 'q', url: (acc) => 'https://weibo.com/ajax/statuses/mymblog?uid=' + acc.platformProfile.id + '&page=1&feature=0&q=' },
    { label: 'page=2', url: (acc) => 'https://weibo.com/ajax/statuses/mymblog?uid=' + acc.platformProfile.id + '&page=2&feature=0' },
  ],
  dongchedi: [
    { label: 'base', url: 'https://mp.dcdapp.com/motor/creator/api/content/v2/get_graphic?feature=0&sort=2&status=0&page_size=20' },
    { label: 'keyword', keywordParam: 'keyword', url: 'https://mp.dcdapp.com/motor/creator/api/content/v2/get_graphic?feature=0&sort=2&status=0&page_size=20&keyword=' },
    { label: 'search', keywordParam: 'search', url: 'https://mp.dcdapp.com/motor/creator/api/content/v2/get_graphic?feature=0&sort=2&status=0&page_size=20&search=' },
    { label: 'page=2', url: 'https://mp.dcdapp.com/motor/creator/api/content/v2/get_graphic?feature=0&sort=2&status=0&page_size=20&page=2' },
    { label: 'offset=20', url: 'https://mp.dcdapp.com/motor/creator/api/content/v2/get_graphic?feature=0&sort=2&status=0&page_size=20&offset=20' },
    { label: 'page_num=2', url: 'https://mp.dcdapp.com/motor/creator/api/content/v2/get_graphic?feature=0&sort=2&status=0&page_size=20&page_num=2' },
    { label: 'cursor', cursorFrom: 'data.end_cursor', cursorParam: 'cursor', url: 'https://mp.dcdapp.com/motor/creator/api/content/v2/get_graphic?feature=0&sort=2&status=0&page_size=20' },
    { label: 'end_cursor', cursorFrom: 'data.end_cursor', cursorParam: 'end_cursor', url: 'https://mp.dcdapp.com/motor/creator/api/content/v2/get_graphic?feature=0&sort=2&status=0&page_size=20' },
    { label: 'max_cursor', cursorFrom: 'data.end_cursor', cursorParam: 'max_cursor', url: 'https://mp.dcdapp.com/motor/creator/api/content/v2/get_graphic?feature=0&sort=2&status=0&page_size=20' },
    { label: 'page_size=50', url: 'https://mp.dcdapp.com/motor/creator/api/content/v2/get_graphic?feature=0&sort=2&status=0&page_size=50' },
  ],
  channels: [
    { label: 'base', method: 'POST', url: 'https://channels.weixin.qq.com/cgi-bin/mmfinderassistant-bin/post/post_list',
      body: { currentTab: '', tocTab: '', pageSize: 20, lastBuffer: '', scene: 1 } },
    { label: 'pageSize=50', method: 'POST', url: 'https://channels.weixin.qq.com/cgi-bin/mmfinderassistant-bin/post/post_list',
      body: { currentTab: '', tocTab: '', pageSize: 50, lastBuffer: '', scene: 1 } },
    { label: 'pageSize=100', method: 'POST', url: 'https://channels.weixin.qq.com/cgi-bin/mmfinderassistant-bin/post/post_list',
      body: { currentTab: '', tocTab: '', pageSize: 100, lastBuffer: '', scene: 1 } },
    { label: 'lastBuffer', cursorFrom: 'data.lastBuff', cursorInBody: 'lastBuffer', method: 'POST',
      url: 'https://channels.weixin.qq.com/cgi-bin/mmfinderassistant-bin/post/post_list',
      body: { currentTab: '', tocTab: '', pageSize: 20, lastBuffer: '', scene: 1 } },
    { label: 'lastBuff+flag', cursorFrom: 'data.lastBuff', cursorInBody: 'lastBuffer', method: 'POST',
      url: 'https://channels.weixin.qq.com/cgi-bin/mmfinderassistant-bin/post/post_list',
      body: { currentTab: '', tocTab: '', pageSize: 20, lastBuffer: '', scene: 1, continueFlag: 1 } },
    { label: 'lastBuff+ps50', cursorFrom: 'data.lastBuff', cursorInBody: 'lastBuffer', method: 'POST',
      url: 'https://channels.weixin.qq.com/cgi-bin/mmfinderassistant-bin/post/post_list',
      body: { currentTab: '', tocTab: '', pageSize: 50, lastBuffer: '', scene: 1 } },
    { label: 'kw', method: 'POST', keywordParam: 'keyword', url: 'https://channels.weixin.qq.com/cgi-bin/mmfinderassistant-bin/post/post_list',
      body: { currentTab: '', tocTab: '', pageSize: 20, lastBuffer: '', scene: 1, keyword: '' } },
  ],
  xiaohongshu: [
    { label: 'base', url: 'https://creator.xiaohongshu.com/api/galaxy/v2/creator/note/user/posted?tab=0&page=0' },
    { label: 'keyword', keywordParam: 'keyword', url: 'https://creator.xiaohongshu.com/api/galaxy/v2/creator/note/user/posted?tab=0&page=0&keyword=' },
    { label: 'page=1', url: 'https://creator.xiaohongshu.com/api/galaxy/v2/creator/note/user/posted?tab=0&page=1' },
  ],
  baijiahao: [
    { label: 'base', url: 'https://baijiahao.baidu.com/pcui/article/lists?currentPage=1&pageSize=20&search=&type=&collection=&startDate=&endDate=&clearBeforeFetch=false&dynamic=1' },
    { label: 'search', keywordParam: 'search', url: 'https://baijiahao.baidu.com/pcui/article/lists?currentPage=1&pageSize=20&search=&type=&collection=&startDate=&endDate=&clearBeforeFetch=false&dynamic=1' },
  ],
  qq: [
    { label: 'base', url: 'https://om.qq.com/marticle/article/list?category=&ftype=&search=&startDate=&endDate=&num=20&index=1&readChannel=all&source=&dstChannel=&isPartDst=0&ignoreTotal=0&relogin=1' },
    { label: 'search', keywordParam: 'search', url: 'https://om.qq.com/marticle/article/list?category=&ftype=&search=&startDate=&endDate=&num=20&index=1&readChannel=all&source=&dstChannel=&isPartDst=0&ignoreTotal=0&relogin=1' },
  ],
  autohome: [
    { label: 'base', url: 'https://creator.autohome.com.cn/openapi/ypttd/yjc/csc/creator/workslist?pageno=1&infotype=0&status=&searchtext=&pagesize=20&source=0&contenttype=0&userid=&isdel=0' },
    { label: 'searchtext', keywordParam: 'searchtext', url: 'https://creator.autohome.com.cn/openapi/ypttd/yjc/csc/creator/workslist?pageno=1&infotype=0&status=&searchtext=&pagesize=20&source=0&contenttype=0&userid=&isdel=0' },
  ],
  yidian: [
    { label: 'base', url: 'https://mp.yidianzixun.com/model/Article?action=simply_query&page=1&title=' },
    { label: 'title', keywordParam: 'title', url: 'https://mp.yidianzixun.com/model/Article?action=simply_query&page=1&title=' },
  ],
};

const argv = process.argv.slice(2);
const which = argv[0];
const forcedAcc = argv[1];
if (!which) {
  console.error('用法: node scripts/audit-search-entry.js <platform|all> [accountId]');
  process.exit(2);
}

function accountsOf(platform) {
  const all = store.listAccounts ? store.listAccounts() : store.accounts ? store.accounts() : [];
  return all.filter((a) => a.platform === platform);
}

function itemCount(platform, json) {
  const adapter = ADAPTERS[platform];
  const probe = (adapter.probes || [])[0];
  if (probe && typeof probe.parse === 'function') {
    try { return probe.parse(json) || []; } catch (e) { return []; }
  }
  return [];
}

function titles(items, n) {
  return items.slice(0, n).map((i) => String(i.title || '').slice(0, 22)).join(' | ');
}

(async () => {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const targets = which === 'all' ? Object.keys(CASES) : [which];
  const report = { at: new Date().toISOString(), keyword: KW, platforms: {} };

  for (const platform of targets) {
    const cases = CASES[platform];
    if (!cases) { console.log('跳过（无审查用例）: ' + platform); continue; }
    const accs = accountsOf(platform);
    const acc = forcedAcc ? store.getAccount(forcedAcc) : accs.find((a) => a.loginState === 'logged_in') || accs[0];
    if (!acc) { console.log('跳过（无账号）: ' + platform); continue; }

    console.log('\n════════ ' + platform + ' · ' + (acc.nickname || acc.id) + '（' + acc.loginState + '）════════');
    const plat = getPlatform(platform);
    let opened;
    try {
      opened = await browser.open(acc, { headless: true, newPage: true });
    } catch (e) {
      console.log('  启动浏览器失败: ' + e.message);
      continue;
    }
    const ctx = opened.context;
    const out = { accountId: acc.id, nickname: acc.nickname, cases: [] };
    const baseItems = [];
    const bodies = {}; // label -> 响应 JSON，供链式游标取用

    for (const c of cases) {
      const rawUrl = typeof c.url === 'function' ? c.url(acc) : c.url;
      let url = c.keywordParam
        ? rawUrl.replace(new RegExp('([?&>])' + c.keywordParam + '=([^&]*)'), (m, p) => p + c.keywordParam + '=' + encodeURIComponent(KW))
        : rawUrl;
      let body = c.body ? Object.assign({}, c.body, c.keywordParam ? { [c.keywordParam]: KW } : {}) : undefined;
      // 链式游标：从 base（或其他标注的 label）响应里取游标值，再拼到本次请求
      let cursorVal = null;
      if (c.cursorFrom) {
        const src = bodies[c.cursorSource || 'base'];
        let cur = src;
        for (const seg of String(c.cursorFrom).split('.')) cur = cur && typeof cur === 'object' ? cur[seg] : undefined;
        cursorVal = cur;
        if (cursorVal !== undefined && cursorVal !== null && cursorVal !== '') {
          if (c.cursorInBody) body = Object.assign({}, body, { [c.cursorInBody]: String(cursorVal) });
          else url += '&' + c.cursorParam + '=' + encodeURIComponent(String(cursorVal));
        } else {
          cursorVal = null;
        }
      }
      const headers = { 'accept-language': 'zh-CN,zh;q=0.9', referer: plat.homeUrl + '/' };
      const started = Date.now();
      let rec = { label: c.label, url: url.slice(0, 200), keywordParam: c.keywordParam || '', cursorVal: cursorVal === null ? undefined : String(cursorVal) };
      try {
        const res = c.method === 'POST'
          ? await ctx.request.post(url, { headers: Object.assign({}, headers, { 'content-type': 'application/json' }), data: body || {}, timeout: 25000 })
          : await ctx.request.get(url, { headers, timeout: 25000 });
        const text = await res.text();
        rec.status = res.status();
        rec.ms = Date.now() - started;
        let json = null;
        try { json = JSON.parse(text); } catch (e) {}
        rec.json = !!json;
        if (json) {
          bodies[c.label] = json;
          const items = itemCount(platform, json);
          rec.items = items.length;
          rec.first = items.slice(0, 3).map((i) => String(i.title || '').slice(0, 22));
          // 顶层结构：判断有没有 lastBuffer / cursor / total 这类翻页线索
          rec.topKeys = Object.keys(json).slice(0, 12);
          const d = json.data && typeof json.data === 'object' ? json.data : null;
          rec.dataKeys = d ? Object.keys(d).slice(0, 20) : [];
          rec.hasMoreHints = JSON.stringify(json).match(/"(lastBuffer|last_buffer|hasMore|has_more|cursor|nextCursor|endCursor|end_cursor|total|totalCount|page_info|paging)"\s*:\s*"?[^,}]{0,40}/g) || [];
          if (!baseItems.length && c.label === 'base') baseItems.push(...items.map((i) => String(i.extId || i.title)));
          // 原生搜索判定：结果里含关键词的比例 vs 与 base 的重合比例
          rec.kwHit = items.filter((i) => String(i.title || '').toLowerCase().includes(KW.toLowerCase())).length;
          rec.kwRate = items.length ? Math.round((rec.kwHit / items.length) * 100) : 0;
          rec.overlap = items.filter((i) => baseItems.includes(String(i.extId || i.title))).length;
          rec.sameAsBase = !!(items[0] && baseItems.includes(String(items[0].extId || items[0].title)));
        } else {
          rec.text = text.slice(0, 160).replace(/\s+/g, ' ');
        }
      } catch (e) {
        rec.error = e.message.slice(0, 120);
      }
      out.cases.push(rec);
      const mark = rec.error ? 'ERR'
        : !rec.status || rec.status < 200 || rec.status >= 300 ? 'HTTP' + rec.status
        : rec.json === false ? '非JSON'
        : 'items=' + rec.items;
      const same = rec.sameAsBase && rec.label !== 'base' ? ' ⟵与首页同' : '';
      const kwInfo = rec.kwRate !== undefined ? ` kw${rec.kwRate}% 重合${rec.overlap}` : '';
      console.log('  ' + String(rec.label).padEnd(14) + (mark + kwInfo).padEnd(26)
        + (rec.cursorVal ? '[cur]' : '') + same + ' ' + (rec.first ? rec.first.join(' | ') : (rec.text || rec.error || '')));
    }
    report.platforms[platform] = out;
    await browser.close(acc.id).catch(() => {});
  }

  const file = path.join(OUT_DIR, 'audit-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json');
  fs.writeFileSync(file, JSON.stringify(report, null, 1));
  console.log('\n明细: ' + file);
  process.exit(0);
})();
