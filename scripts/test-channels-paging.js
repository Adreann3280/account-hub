'use strict';
/**
 * 视频号作品列表游标翻页回归（2026-11-07）
 *
 * 背景：内容与流量页里视频号只拿到最近 20 条。根因是探针只取单页（body 是静态对象、
 * 游标传不进去）。实测破案：
 *   · 游标字段是响应 data.lastBuff（不是 lastBuffer），回填到 body.lastBuff 才生效；
 *   · 回填 body.lastBuffer 会返回与第 1 页完全重复的 20 条（旧结论「翻页调不通」的来源）；
 *   · data.continueFlag 判到底，data.totalCount 是平台真实总数；
 *   · 响应 HTTP 状态码是 201。
 *
 * 本用例纯离线：ctx.request.post 全部 mock，不触网、不开浏览器。
 */
const assert = require('node:assert/strict');
const { probeAll, ADAPTERS } = require('../lib/collect');
const platform = require('../lib/platforms').getPlatform('channels');
const p = ADAPTERS.channels.probes[0];

const work = (id) => ({
  objectId: 'work' + String(id).padStart(4, '0'),
  objectNonce: 'nonce' + id,
  desc: { description: '视频号作品 ' + id },
  createTime: 1792659107,
  readCount: 100 + id,
  likeCount: 5,
  commentCount: 1,
  forwardCount: 0,
  favCount: 2,
});

/** mock browser context：handler(body) 返回 { status?, json } */
function context(handler) {
  const posts = [];
  return {
    posts,
    request: {
      post: async (url, opts) => {
        assert.equal(url, p.url, '必须打到作品列表接口');
        posts.push(opts.data);
        assert.equal(typeof opts.data, 'object', 'body 必须是对象');
        const { status = 201, json } = await handler(opts.data);
        return {
          status: () => status,
          text: async () => JSON.stringify(json),
          headers: () => ({}),
        };
      },
    },
  };
}
const page1 = (count = 20, total = 67, cursor = 'BUF1') => ({
  errCode: 0,
  data: { list: Array.from({ length: count }, (_, i) => work(i)), continueFlag: true, lastBuff: cursor, totalCount: total },
});
const page2 = (count, total, more, base = 100) => ({
  errCode: 0,
  data: { list: Array.from({ length: count }, (_, i) => work(base + i)), continueFlag: more, lastBuff: more ? 'BUF2' : '', totalCount: total },
});

(async () => {
  /* ---------- 1. 第 1 页 continueFlag=true → 必须带 lastBuff 发第 2 页，两页合并去重 ---------- */
  {
    const ctx = context((body) => (body.lastBuff ? { json: page2(7, 27, false) } : { json: page1(20, 27, 'BUF1') }));
    const r = await probeAll(ctx, p, platform);
    assert.equal(ctx.posts.length, 2, 'continueFlag=true 时必须发第 2 页（不能只取单页）');
    assert.equal(ctx.posts[0].lastBuff, '', '第 1 页游标必须为空');
    assert.equal(ctx.posts[0].pageSize, 100, 'pageSize 必须是实测上限 100');
    assert.equal(ctx.posts[1].lastBuff, 'BUF1', '第 2 页必须把第 1 页的 lastBuff 回填进 body');
    assert.equal(r.ok, true);
    assert.equal(r.items.length, 27, '两页必须合并（20 + 7）');
    assert.equal(r.pages, 2);
    assert.equal(r.total, 27, '平台总数要带出来（data.totalCount）');
    assert.equal(r.partial, undefined, '正常到底不能标 partial');
    // 去重：第 2 页有 3 条与第 1 页重复时，总数不能虚高
    const dupCtx = context((body) => (body.lastBuff
      ? { json: { errCode: 0, data: { list: [work(18), work(19), work(100)], continueFlag: false, lastBuff: '', totalCount: 21 } } }
      : { json: page1(20, 21, 'BUF1') }));
    const dup = await probeAll(dupCtx, p, platform);
    assert.equal(dup.ok, true);
    assert.equal(dup.items.length, 21, '重复作品必须按 extId 去重（20 + 1 条新的）');
  }

  /* ---------- 2. 逐页 continueFlag 为 true/true/false → 第 3 页到底立刻停，不再发第 4 页 ---------- */
  {
    const ctx = context((body) => (body.lastBuff && body.lastBuff === 'BUF2'
      ? { json: page2(5, 45, false, 200) }
      : body.lastBuff ? { json: page2(20, 45, true) } : { json: page1(20, 45, 'BUF1') }));
    const r = await probeAll(ctx, p, platform);
    assert.equal(ctx.posts.length, 3, '有下一页就继续翻，到底就停（正好 2 次翻页）');
    assert.equal(r.ok, true);
    assert.equal(r.pages, 3, 'continueFlag=false 后必须立刻停止');
    assert.equal(r.items.length, 45);
  }

  /* ---------- 3. 中途翻页失败不能丢掉已采数据 ---------- */
  {
    // 3a. 第 1 页拿到了 20 条，第 2 页返回 500（非 2xx、非风控）→ 必须 ok:true + partial，20 条不能丢
    let seq = 0;
    const ctx = context(() => {
      seq++;
      if (seq === 1) return { json: page1(20, 67, 'BUF1') };
      return { status: 500, json: { errCode: 500, errMsg: 'internal error' } };
    });
    const r = await probeAll(ctx, p, platform);
    assert.equal(ctx.posts.length, 2, '第 2 页失败就不要继续发第 3 页');
    assert.equal(r.ok, true, '已拿到第 1 页数据时不能判失败（否则上层判「所有采集方式均未取到数据」）');
    assert.equal(r.partial, true, '中途失败必须标 partial');
    assert.equal(r.items.length, 20, '第 1 页的 20 条必须保留');
    assert.equal(r.pages, 1, 'pages 只算已完成的页数');
    assert.equal(r.total, 67, '失败也要把平台总数带出来');
    assert.match(r.note, /第 2 页失败/, 'note 要说明是第几页失败的');
    assert.match(r.note, /仅采集最近 20 条/);

    // 3b. 第 2 页返回重复游标 → 同样 ok:true + partial，第 1 页数据保留
    const dup = context((body) => (body.lastBuff
      ? { json: page1(20, 999, 'SAME') } // 第 2 页原样返回第 1 页（游标不前进）
      : { json: page1(20, 999, 'SAME') }));
    const d = await probeAll(dup, p, platform);
    assert.equal(dup.posts.length, 2, '重复游标只允许试一次');
    assert.equal(d.ok, true, '已拿到数据时游标重复不能判死');
    assert.equal(d.partial, true);
    assert.equal(d.items.length, 20, '第 1 页数据必须保留（不能因为游标异常就丢）');
    assert.match(d.note, /第 2 页游标异常/);

    // 3c. 一条都没拿到时才维持原来的 ok:false 诊断
    const dead = context(() => ({ status: 500, json: { errCode: 500, errMsg: 'internal error' } }));
    const z = await probeAll(dead, p, platform);
    assert.equal(dead.posts.length, 1, '第 1 页就失败时不该继续发请求');
    assert.equal(z.ok, false, '没有数据时必须判失败（不能假装成功）');
    assert.match(z.reason, /第 1 页失败/);

    // 3d. 第 1 页就游标异常（空列表 + 游标不前进）→ items 为空，保持 ok:false
    const stuck = context(() => ({ json: { errCode: 0, data: { list: [], continueFlag: true, lastBuff: '0', totalCount: 5 } } }));
    const s = await probeAll(stuck, p, platform);
    assert.equal(s.ok, false, '没有任何数据时游标异常仍判失败');
    assert.equal(s.kind, 'shape');
  }

  /* ---------- 4. 翻到 pages 上限 → ok:true + partial:true，不能判死 ---------- */
  {
    let seq = 0;
    const ctx = context(() => {
      seq++;
      return { json: { errCode: 0, data: { list: [work(seq)], continueFlag: true, lastBuff: 'C' + seq, totalCount: 500 } } };
    });
    const r = await probeAll(ctx, { ...p, pages: 3 }, platform);
    assert.equal(ctx.posts.length, 3, '上限 3 页就只能发 3 次');
    assert.equal(r.ok, true, '已拿到数据时必须 ok:true（否则上层判「所有采集方式均未取到数据」）');
    assert.equal(r.partial, true, '必须标 partial 说明不完整');
    assert.equal(r.items.length, 3);
    assert.equal(r.pages, 3);
    assert.equal(r.total, 500, '上限中断也要把平台总数带出来');
    assert.match(r.note, /分页上限/);
  }

  /* ---------- 5. 状态码 201 不能被当成失败 ---------- */
  {
    const ctx = context(() => ({ status: 201, json: { errCode: 0, data: { list: [work(1)], continueFlag: false, lastBuff: '', totalCount: 1 } } }));
    const r = await probeAll(ctx, p, platform);
    assert.equal(r.ok, true, '视频号列表返回 201，不是 200，不能判失败');
    assert.equal(r.status, 201);
    assert.equal(r.items.length, 1);
  }

  /* ---------- 6. 真正没有作品 vs 接口形状变了 ---------- */
  {
    const empty = context(() => ({ json: { errCode: 0, data: { list: [], continueFlag: false, lastBuff: '', totalCount: 0 } } }));
    const r = await probeAll(empty, p, platform);
    // probeAll 只汇总 items，不搬 empty 标记；上层 saveItems 见到 0 条同样会落「暂无已发布作品」
    assert.equal(r.ok, true);
    assert.equal(r.items.length, 0, 'totalCount=0 且 list 为空 = 确实没有作品（ok + 0 条）');
    assert.equal(r.total, 0);

    const broken = context(() => ({ json: { errCode: 0, data: { postListV2: [] } } }));
    const bad = await probeAll(broken, p, platform);
    assert.equal(bad.ok, false, 'list / postList 都没有时不能判定为「没有作品」');
    assert.equal(bad.kind, 'shape');

    // validate / isEmpty 必须与 parse 口径一致：接口只回 data.postList 时也算正常形状
    const postList = context(() => ({ json: { errCode: 0, data: { postList: [work(1)], continueFlag: false, lastBuff: '', totalCount: 1 } } }));
    const pl = await probeAll(postList, p, platform);
    assert.equal(pl.ok, true, '只回 data.postList 不能被判成接口形状变化');
    assert.equal(pl.items.length, 1);

    // 末页空列表但 totalCount>0（分页越界）→ 是「到底」，不是 shape 失败
    const overrun = context(() => ({ json: { errCode: 0, data: { list: [], continueFlag: false, lastBuff: '', totalCount: 67 } } }));
    const ov = await probeAll(overrun, p, platform);
    assert.equal(ov.ok, true, '末页空列表 + totalCount>0 是分页到底，不能判 shape 失败');
    assert.equal(ov.items.length, 0);
  }

  console.log('PASS: 视频号游标翻页 —— body 带 lastBuff 翻第 2 页、两页 extId 去重、continueFlag 到底即停、'
    + '中途失败/游标异常保留已采数据（ok+partial）、空数据才判 shape 失败、页数上限返回 partial、'
    + 'HTTP 201 接受、真空 vs 形状变化（list/postList 双口径）。未触网。');
})().catch((e) => { console.error(e); process.exitCode = 1; });

/* ---------- 7. saveItems 条数对账：平台总数比采到的多必须留 warn 日志 ---------- */
{
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');
  const logs = [];
  const updates = [];
  const storeMock = {
    updateAccount(id, patch) { updates.push(patch); },
    upsertContents: () => ({ added: 0, updated: 0 }),
    addLog: (accId, kind, message, level) => logs.push({ kind, message, level }),
  };
  const deps = {
    './platforms': require('../lib/platforms'), './authlike': require('../lib/authlike'),
    './browser': {}, './store': storeMock, './douyin': require('../lib/douyin'),
    './sohu': require('../lib/sohu'), './yiche': require('../lib/yiche'), './kuaishou': require('../lib/kuaishou'),
    './collect-policy': require('../lib/collect-policy'),
    './content-interaction': require('../lib/content-interaction'),
  };
  const sandbox = {
    module: { exports: {} },
    require(id) { if (!(id in deps)) throw Error('Unexpected dependency: ' + id); return deps[id]; },
    console, URL, setTimeout, clearTimeout,
  };
  // saveItems 不对外导出（内部函数），沙箱末尾补一行导出，不改生产代码
  vm.runInNewContext(
    fs.readFileSync(path.join(__dirname, '../lib/collect.js'), 'utf8') + '\nmodule.exports.saveItems = saveItems;',
    sandbox
  );
  const { saveItems } = sandbox.module.exports;
  const acc = { id: 'acc_test', platform: 'channels' };
  const rows = Array.from({ length: 20 }, (_, i) => ({ extId: 'w' + i, title: '作品 ' + i }));

  // 平台说 67 条、只采到 20 条 → 必须 warn，并回传 platformTotal
  logs.length = 0;
  const r1 = saveItems(acc, 'post_list', rows, [], { total: 67 });
  assert.equal(r1.platformTotal, 67, '返回对象要带 platformTotal');
  const warn = logs.find((l) => l.level === 'warn');
  assert.ok(warn, '条数不足必须留 warn 日志');
  assert.match(warn.message, /采集到 20 条，平台显示共 67 条（可能存在截断）/, 'warn 文案要能直接看懂');

  // 条数一致 / total=0 / 不传 meta → 不许写 warn（别制造噪音）
  logs.length = 0;
  const r2 = saveItems(acc, 'post_list', rows, [], { total: 20 });
  assert.equal(r2.platformTotal, 20);
  const r3 = saveItems(acc, 'post_list', rows, [], { total: 0 });
  assert.equal(r3.platformTotal, 0);
  const r4 = saveItems(acc, 'post_list', rows, []);
  assert.equal(r4.platformTotal, 0, '老调用点（没有 total）不能崩，platformTotal 归 0');
  assert.equal(logs.filter((l) => l.level === 'warn').length, 0, '条数一致或 total=0 时不能写 warn');
  assert.equal(logs.filter((l) => l.level === 'success').length, 3, '三次都要正常记采集成功');

  console.log('PASS: saveItems 条数对账 —— 平台总数大于采集数才 warn，条数一致/total=0 不写噪音，platformTotal 回传。未触网。');

  /* ---------- 8. 探针 partial 必须落到 lastCollectResult，不能被「采集成功」掩盖 ---------- */
  {
    const lastResult = () => updates.map((u) => u.lastCollectResult).filter(Boolean).pop();

    updates.length = 0;
    const rp = saveItems(acc, 'post_list', rows, [], { total: 0, partial: true, note: '作品列表达到分页上限，仅采集最近 20 条' });
    assert.equal(rp.partial, true, '返回值要带 partial（上层和界面才能看到截断）');
    assert.match(rp.note, /分页上限/, '返回值要带 note');
    const lc = lastResult();
    assert.equal(lc.partial, true, 'lastCollectResult 必须落 partial');
    assert.match(lc.note, /分页上限/, 'lastCollectResult 必须落 note');

    updates.length = 0;
    const rn = saveItems(acc, 'post_list', rows, [], { total: 20 });
    assert.equal(rn.partial, false, '正常采完不能标 partial');
    assert.equal(lastResult().partial, undefined, '正常采完 lastCollectResult 不许出现 partial 字段');

    console.log('PASS: partial/note 透传 —— 探针报不完整时 saveItems 落 lastCollectResult（partial+note）并回传，正常采完不加字段。未触网。');
  }
}
