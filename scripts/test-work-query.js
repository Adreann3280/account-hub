'use strict';
// All requests and browser sessions below are local in-memory fixtures.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
process.env.AH_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-work-query-'));
const collect = require('../lib/collect');
const query = require('../lib/work-query');
const records = require('../lib/work-record');
const reconcile = require('../lib/job-reconcile');
const receipts = require('../lib/publish-receipt');
const store = require('../lib/store');
const browser = require('../lib/browser');
const risk = require('../lib/platform-risk');
const lease = require('../lib/account-lease');
const auto = require('../lib/auto-confirm');
const share = require('../lib/auto-share');
const { policy } = require('../lib/collect-policy');

const submittedAt = new Date().toISOString();
const state = { submittedAt, expectedTexts: ['Expected title'], knownExtIds: [] };
const post = { extId: 'new', title: 'Expected title', publishedAt: submittedAt, stats: {} };
function response(json, status = 200) {
  return { status: () => status, text: async () => JSON.stringify(json), headers: () => ({}) };
}
let opens = 0, closes = 0, requests = 0;
let request = async () => { throw Error('Unexpected fixture request'); };
let reuse = false;
let managerRows = [];
let managerPayload = null;
const human = { close() { throw Error('Human editor must stay open'); } };
browser.open = async (account, options) => {
  opens++;
  assert.equal(options.headless, true);
  assert.equal(options.newPage, true);
  assert.equal(options.navigateIfReused, false);
  let pages = reuse ? [human] : [];
  const page = { close: async () => { pages = pages.filter(p => p !== page); },
    url: () => account.platform === 'wechat' ? 'https://mp.weixin.qq.com/cgi-bin/home?token=123' : 'about:blank' };
  pages.push(page);
  return { page, reused: reuse, context: { pages: () => pages,
    newPage: async () => {
      const child = new EventEmitter();
      Object.assign(child, { async goto(url) {
        if (managerPayload) child.emit('response', { url: () => new URL('/list', url).href, status: () => 200,
          headers: () => ({}), json: async () => managerPayload });
      }, waitForTimeout: async () => {}, evaluate: async () => managerRows,
      close: async () => { pages = pages.filter(p => p !== child); } });
      pages.push(child);
      return child;
    },
    close: async () => { assert.equal(pages.length, 0); closes++; },
    request: { get: async (url, options) => { requests++; return request(url, options); },
      post: async (url, options) => { requests++; return request(url, options); } },
  } };
};

(async () => {
  for (const p of require('../lib/platforms').PLATFORMS) {
    assert.equal(query.canQuery(p.id), !['qctt', 'xigua'].includes(p.id), p.id);
  }
  assert.equal(query.canQuery('unknown'), false);
  assert.equal(reconcile.canLookup('kuaishou'), true);
  assert.equal(auto.canVerify('sohu'), true);
  console.log('PASS all 19 configured platforms share the query entry point');

  const verifiedAccount = store.createAccount({ platform: 'zhihu' });
  const verifiedJob = store.createJob({ mode: 'submit', contentType: 'article', content: { title: 'Expected title' },
    items: [{ accountId: verifiedAccount.id, platform: 'zhihu', status: 'need_confirm', platformStatus: 'submit_unknown',
      checkpoint: { nextRunAt: new Date(Date.now() + 60000).toISOString() },
      validationReport: { checks: [
        { key: 'body', label: 'Body', required: true, status: 'pass' },
        { key: 'submit', label: 'Submit', required: true, status: 'pending' },
      ] } }] });
  const verifiedItem = verifiedJob.items[0];
  await reconcile.reconcile(verifiedJob.id, verifiedAccount.id, {
    lookup: async () => ({ content: { ...post, platformStatus: 'published' }, observed: true, probes: [] }),
  });
  assert.equal(verifiedItem.status, 'success');
  assert.equal(verifiedItem.executionStatus, 'completed');
  assert.equal(verifiedItem.validationReport.status, 'pass');
  assert.equal(verifiedItem.validationReport.checks.find(c => c.key === 'submit').source, 'reconcile');
  assert.equal(verifiedItem.validationReport.checks.find(c => c.key === 'body').status, 'pass');
  assert.equal(verifiedItem.checkpoint.nextRunAt, null);
  console.log('PASS confirmed platform records settle pending submission checks and legacy task status');

  assert.equal(reconcile.matchContent([{ ...post, title: 'Changed', publishedAt: null, extIds: ['aid-42'] }],
    { publishedExtId: 'aid-42' }).extId, 'new');
  assert.equal(reconcile.matchContent([post], { ...state, publishedExtId: 'different' }), null);
  assert.equal(reconcile.matchContent([{ ...post, extIds: ['alias'] }], { publishedExtId: 'alias' }, new Set(['alias'])), null);
  assert.equal(reconcile.matchContent([post, { ...post, extId: 'other' }], state), null);
  assert.equal(reconcile.matchContent([post], state).extId, 'new');
  console.log('PASS exact IDs and aliases take precedence, with unique legacy title/time matching');

  const xhs = records.queryAdapter('xiaohongshu', collect.ADAPTERS.xiaohongshu);
  const [note] = xhs.parse({ data: { notes: [{ id: 'note1', display_title: 'Note', time: '2026-11-11 12:34:56',
    tab_status: 1, xsec_token: 'a+b/&', xsec_source: 'pc creator' }] } });
  assert.equal(note.platformStatus, 'published');
  assert.equal(new URL(note.url).searchParams.get('xsec_token'), 'a+b/&');
  assert.equal(new URL(note.url).searchParams.get('xsec_source'), 'pc creator');
  assert.equal(note.publishedAt, '2026-11-11T04:34:56.000Z');
  for (const [tab, status] of [[2, 'reviewing'], [3, 'rejected'], [4, 'scheduled']]) {
    const [n] = xhs.parse({ data: { notes: [{ id: 'note1', title: 'Note', tab_status: tab }] } });
    assert.equal(reconcile.classifyContent(n).platformStatus, status);
    if (tab === 4) assert.equal(n.url, '');
  }
  const [privateNote] = xhs.parse({ data: { notes: [{ id: 'note1', title: 'Private', tab_status: 1, permission_code: 1 }] } });
  assert.equal(privateNote.platformStatus, 'submitted');
  const [bjh] = records.queryAdapter('baijiahao', collect.ADAPTERS.baijiahao.probes[0])
    .parse({ data: { list: [{ nid: '42', title: 'Review', status: 'audit' }] } });
  assert.equal(reconcile.classifyContent(bjh).platformStatus, 'reviewing');
  assert.equal(reconcile.classifyContent({ meta: { status: '已定时' } }).platformStatus, 'scheduled');
  assert.equal(reconcile.classifyContent({ meta: { status: 1 } }).platformStatus, 'submitted');
  console.log('PASS complete Xiaohongshu security URLs, timestamps, visibility and platform states');

  const sohuJson = { code: 2000000, data: { news: [{ id: 42, title: 'Review', status: 2 }] } };
  assert.equal(collect.ADAPTERS.sohu.parse(sohuJson).length, 0);
  assert.equal(records.queryAdapter('sohu', collect.ADAPTERS.sohu).parse(sohuJson).length, 1);
  const sohuCopies = records.queryAdapter('sohu', collect.ADAPTERS.sohu).parse({ code: 2000000, data: { news: [
    { id: 43, title: 'Same article', status: 1 }, { id: 44, title: 'Same article', status: 4 },
  ] } });
  assert.equal(sohuCopies.length, 1, 'the retained draft must not make the published match ambiguous');
  assert.equal(sohuCopies[0].extId, '44');
  assert.equal(sohuCopies[0].platformStatus, 'published');
  const yicheJson = { status: 1, data: { list: [{ newsId: 42, title: 'Review', publishStatus: 0 }] } };
  assert.equal(collect.ADAPTERS.yiche.parse(yicheJson).length, 0);
  assert.equal(records.queryAdapter('yiche', collect.ADAPTERS.yiche).parse(yicheJson).length, 1);
  assert.match(query.sourceFor('yiche', { contentType: 'video' }).pageUrls[0], /videos$/);
  assert.match(query.sourceFor('bilibili', { contentType: 'article' }).probes[0].url({}, 1), /article\/creative.*pn=2/);
  assert.match(query.sourceFor('toutiao', { contentType: 'article' }).probes[0].url({}, 0), /type=2&status=8/);
  console.log('PASS verification includes unpublished rows while normal collection preserves its filters');

  const fixtures = {
    douyin: { aweme_list: [{ aweme_id: '42', desc: 'Work', status_value: 144 }] },
    channels: { data: { list: [{ objectId: '42', desc: { description: 'Work' }, status: '审核中' }] } },
    bilibili: { code: 0, data: { arc_audits: [{ Archive: { bvid: 'BV42', aid: 42, title: 'Work', state: 0 } }] } },
    weibo: { data: { list: [{ idstr: '42', text: 'Work', user: { idstr: '7' }, status: '已发布' }] } },
    zhihu: { data: [{ type: 'article', status: [{ status_type: 'reviewing' }], data: { id: '42', title: 'Work' } }] },
    toutiao: { contents: [{ article_attr: { item_id: '42', title: 'Work', status: 2 } }] },
    baijiahao: { data: { list: [{ nid: '42', title: 'Work', status: 'publish' }] } },
    qq: { data: { articles: [{ article_id: '42', title: 'Work', status: '7' }] } },
    autohome: { result: { result: [{ biz_id: '42', title: 'Work', status: 2 }] } },
    yidian: { posts: [{ id: '42', newsId: 'public42', title: 'Work', status: 2 }] },
    dongchedi: { data: { list: [{ item_id: '42', title: 'Work', status: '审核中' }] } },
    kuaishou: { result: 1, data: { list: [{ workId: '42', title: 'Work', status: '已发布' }] } },
    sohu: sohuJson,
    yiche: yicheJson,
    xiaohongshu: { data: { notes: [{ id: '42', title: 'Work', tab_status: 2 }] } },
  };
  for (const [platform, json] of Object.entries(fixtures)) {
    const source = collect.ADAPTERS[platform];
    const adapter = records.queryAdapter(platform, source.mode === 'page' ? source : source.probes[0]);
    const [item] = adapter.parse(json);
    assert.ok(item?.extId, platform + ' must retain its work record');
    assert.ok(item.extIds.length, platform + ' must retain exact ID aliases');
    assert.ok(item.meta, platform + ' must preserve work-state fields');
    assert.equal(adapter.validate({ ...json, code: -999 }), false, platform + ' must reject API error payloads');
    assert.equal(adapter.parse({ ...json, code: -999 }).length, 0);
  }
  console.log('PASS all 15 existing adapters preserve IDs/state and reject API errors');

  const first = collect.ADAPTERS.bilibili.probes[0];
  const size = first.pageSize;
  first.pageSize = 1;
  const account = store.createAccount({ platform: 'bilibili' });
  request = async url => {
    const pg = Number(new URL(url).searchParams.get('pn'));
    assert.match(url, /is_pubing,pubed,not_pubed/);
    return response({ code: 0, data: { page: { count: 2 }, arc_audits: [{ Archive: {
      bvid: pg === 1 ? 'old' : 'target', aid: pg === 1 ? 11 : 42, title: 'Changed title', state: 0, ctime: 1,
    } }] } });
  };
  const exactState = { ...state, queryKey: 'paged', contentType: 'video', publishedExtId: '42' };
  const [one, two] = await Promise.all([query.lookup(account, exactState), query.lookup(account, exactState)]);
  assert.equal(one.content.extId, 'target'); assert.equal(two.content.extId, 'target');
  assert.equal(requests, 2); assert.equal(opens, 1); assert.equal(closes, 1);
  await query.lookup(account, exactState);
  assert.equal(requests, 2, 'cached status/link observations avoid another request');
  assert.equal((await query.lookup(account, exactState, new Set(['target']))).content, null);
  first.pageSize = size;
  console.log('PASS sequential paging, early ID stop, concurrent deduplication and shared cache');

  const originalPage = collect.collectViaPage;
  const xhsAccount = store.createAccount({ platform: 'xiaohongshu' });
  reuse = true;
  collect.collectViaPage = async (ctx, adapter) => ({ items: adapter.parse({ data: { notes: [
    { id: 'signed', title: 'Expected title', time: submittedAt, tab_status: 1, xsec_token: 'secure', xsec_source: 'creator' },
  ] } }), hasListing: true });
  const signed = await query.lookup(xhsAccount, { ...state, publishedExtId: 'signed', queryKey: 'signed' });
  assert.equal(signed.content.extId, 'signed');
  assert.equal(closes, 1, 'reused human session must remain open');
  collect.collectViaPage = originalPage;
  reuse = false;
  console.log('PASS signed page mode is used for post-publish queries and preserves the human editor');

  for (const platform of ['wechat', 'netease', 'dayu']) {
    const account = store.createAccount({ platform });
    managerRows = [{ title: 'Expected title', text: '2026-11-11 12:34 已发布', url: ({
      wechat: 'https://mp.weixin.qq.com/s?mid=42&idx=2',
      netease: 'https://www.163.com/dy/article/doc42.html', dayu: 'https://mparticle.uc.cn/article/doc42',
    })[platform] }];
    managerPayload = null;
    const result = await query.lookup(account, { ...state, queryKey: 'manager', contentType: 'article',
      publishedExtId: platform === 'wechat' ? '42_2' : 'doc42' });
    assert.ok(result.content, platform + ' manager query uses observed public links');
    assert.equal(result.content.meta.status, '已发布');
  }
  const native = require('../lib/xccqc');
  const originalVideoList = native.videoList;
  native.videoList = async () => ({ list: [{ hid: 'native42', title: 'Expected title', status: 3 }], total: 1 });
  const nativeAccount = store.createAccount({ platform: 'xccqc' });
  const nativeOpens = opens;
  const nativeResult = await query.lookup(nativeAccount, { ...state, contentType: 'video', publishedExtId: 'native42' });
  assert.equal(nativeResult.content.platformStatus, 'published');
  assert.equal(opens, nativeOpens);
  native.videoList = originalVideoList;
  console.log('PASS native API and manager-page query paths work without live credentials or network');

  const oldGap = policy.pageGapMs;
  request = async () => response({ code: 429, message: 'too many requests' }, 429);
  await assert.rejects(query.lookup(account, { ...state, queryKey: 'risk' }), /限制|验证/);
  assert.equal(risk.blocked('bilibili').blocked, true);
  const before = opens;
  await assert.rejects(query.lookup(account, { ...state, queryKey: 'risk-again' }), /冷却/);
  assert.equal(opens, before);
  risk.clearAll();
  const held = await lease.acquire(account.id, { owner: 'fixture-publisher', waitMs: 0 });
  await assert.rejects(query.lookup(account, { ...state, queryKey: 'busy' }), error => error.retryable === true);
  lease.release(held);
  request = async () => response({ code: 0, data: { page: { count: 1 }, arc_audits: [{ Archive: { bvid: 'nested', title: 'Work', state: 0 } }] } });
  const manual = await lease.acquire(account.id, { owner: 'fixture-manual-recheck', waitMs: 0 });
  const nested = await query.lookup(account, { ...state, publishedExtId: 'nested', queryKey: 'manual', lease: manual });
  assert.equal(nested.content.extId, 'nested');
  assert.equal(lease.inspect(account.id).lease.id, manual.id, 'query must retain the manual endpoint lease');
  lease.release(manual);
  assert.equal(policy.pageGapMs, oldGap);
  console.log('PASS rate-limit cooldown and account leases stop competing queries');

  assert.equal(receipts.parse('xiaohongshu', { code: 0, data: { id: 'receipt-note' } }).publishId, 'receipt-note');
  assert.equal(receipts.parse('xiaohongshu', { code: -1, data: { id: 'bad' } }), null);
  assert.equal(receipts.parse('bilibili', { code: 1, data: { aid: 42 } }), null);
  assert.equal(receipts.parse('bilibili', { code: 0, data: { aid: 9007199254740992 } }), null);
  const job = store.createJob({ mode: 'submit', contentType: 'article', content: { title: 'Expected title' },
    items: [{ accountId: xhsAccount.id, platform: 'xiaohongshu', status: 'need_confirm' }] });
  const page = new EventEmitter();
  const watch = receipts.start(page, xhsAccount, job, job.items[0]);
  page.emit('response', { url: () => 'https://edith.xiaohongshu.com/web_api/sns/v2/note',
    request: () => ({ method: () => 'POST' }), status: () => 200,
    text: async () => JSON.stringify({ code: 0, data: { id: 'receipt-note' } }) });
  await watch.stop();
  assert.equal(job.items[0].publishReceipt.publishId, 'receipt-note');
  assert.equal(page.listenerCount('response'), 0);
  receipts.track(job, job.items[0], state);
  assert.equal(job.items[0].autoConfirm.status, 'pending');
  assert.equal(job.items[0].shareLink.status, 'pending');
  console.log('PASS submission receipts are persisted and article/image/video submissions use the same queue');

  const wechat = query.managerItems('wechat', { publish_page: JSON.stringify({ publish_list: [
    { publish_info: JSON.stringify({ appmsgex: [{ appmsgid: '42', itemidx: 2, title: 'Article', link: 'https://mp.weixin.qq.com/s/test' }] }) },
  ] }) });
  assert.equal(wechat[0].extId, '42_2');
  assert.equal(query.managerItems('netease', { code: 0, data: { list: [{ articleId: 'doc42', title: 'Article', contentState: 3 }] } })[0].platformStatus, 'published');
  assert.deepEqual(query.managerItems('dayu', { code: 403, data: { list: [{ id: 'fake', title: 'Bad' }] } }), []);
  console.log('PASS manager response parsing for WeChat, NetEase and Dayu rejects failed responses');

  let noncePages = 0;
  const nonce = await require('../lib/share').findNonce({ request: { post: async (url, opts) => {
    assert.equal(opts.data.lastBuff, noncePages ? 'cursor2' : '');
    noncePages++;
    return { status: () => 201, json: async () => ({ data: { list: [{ objectId: noncePages === 1 ? 'old' : 'target', objectNonce: 'nonce' }],
      continueFlag: noncePages === 1, lastBuff: 'cursor2' } }) };
  } } }, 'target');
  assert.equal(nonce.objectNonce, 'nonce'); assert.equal(noncePages, 2);
  console.log('PASS channel nonce lookup uses the established lastBuff cursor across pages');

  const oldJob = store.createJob({ mode: 'submit', contentType: 'video', content: { title: 'Expected title' },
    items: [{ accountId: account.id, platform: 'bilibili', status: 'need_confirm' }] });
  auto.register(oldJob, oldJob.items[0], state);
  oldJob.items[0].autoConfirm.nextAttemptAt = 0;
  job.items[0].autoConfirm.nextAttemptAt = Date.now() + 60000;
  await auto.tick({ lookup: async () => { throw Object.assign(new Error('Busy browser'), { retryable: true }); } });
  assert.equal(oldJob.items[0].autoConfirm.attempts, 0);
  assert.equal(oldJob.items[0].status, 'need_confirm');
  assert.equal(share.matchPublished([post], state).extId, 'new');
  console.log('PASS transient query blockers preserve retry budgets and older task matching');
  store.flush();
})().catch(error => { console.error(error); process.exitCode = 1; });
