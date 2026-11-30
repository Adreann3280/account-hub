'use strict';
/**
 * 采集适配器回归：2026-11-06 修复的七个平台
 *   weibo（原来两个接口全 400）、zhihu（视频接口已 404）、baijiahao（老列表接口 404）、
 *   qq / autohome / yidian / dongchedi（原来没有适配器）
 *
 * fixture 全部来自当天在各账号真实登录态下抓到的响应（已裁剪），
 * 本用例不启动浏览器、不请求任何接口。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const dependencies = {
  './platforms': require('../lib/platforms'), './authlike': require('../lib/authlike'),
  './kuaishou': require('../lib/kuaishou'), './browser': {}, './store': {},
  './douyin': require('../lib/douyin'), './sohu': {}, './yiche': {},
  './collect-policy': require('../lib/collect-policy'),
  './content-interaction': require('../lib/content-interaction'),
};
const sandbox = {
  module: { exports: {} },
  require(id) {
    if (!(id in dependencies)) throw Error('Unexpected dependency: ' + id);
    return dependencies[id];
  },
  console, URL, setTimeout, clearTimeout,
};
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../lib/collect.js'), 'utf8'), sandbox);
const { ADAPTERS } = sandbox.module.exports;

// vm 沙箱里的对象来自另一个 realm，deepStrictEqual 会因原型不同失败，改比 JSON
const sameStats = (a, b) => assert.equal(JSON.stringify(a), JSON.stringify(b));
const probeOf = (platform, index = 0) => ADAPTERS[platform].probes[index];
const run = (platform, json, index = 0) => probeOf(platform, index).parse(json);

/* ---------------- 每个平台都要能被 collectAccount 找到 ---------------- */
for (const id of ['weibo', 'zhihu', 'baijiahao', 'qq', 'autohome', 'yidian', 'dongchedi']) {
  assert.ok(ADAPTERS[id], id + ' 必须注册采集适配器');
  assert.ok(ADAPTERS[id].probes.length > 0, id + ' 必须至少有一个探针');
}

/* ---------------- 微博：uid 拼地址 + 翻页 + 解析 ---------------- */
{
  const p = probeOf('weibo');
  const acc = { platformProfile: { id: '7436904515' } };
  assert.match(p.url(acc, 0), /uid=7436904515&page=1&feature=0/);
  assert.match(p.url(acc, 2), /&page=3&feature=0/, '第 3 页要带 page=3（pg 从 0 起算）');
  assert.throws(() => p.url({ platformProfile: {} }, 0), /未能确定微博 uid/, '没有 uid 必须报可执行的错误');
  // 主页标识也能兜底
  assert.match(p.url({ homeId: '7873620341' }, 0), /uid=7873620341/);

  const json = {
    data: {
      total: 444,
      list: [{
        idstr: '5361944714545149', mblogid: 'RpZsPj4oR',
        created_at: 'Thu Nov 05 17:25:03 +0800 2026',
        text: '<a href="/k/吉利">#吉利汽车#</a>  利润跑赢销量，这一份财报的底层不在产品',
        attitudes_count: 12, comments_count: 3, reposts_count: 5, reads_count: 793,
        user: { idstr: '7436904515' },
      }],
    },
  };
  const [it] = run('weibo', json);
  assert.equal(it.extId, '5361944714545149');
  assert.equal(it.title, '#吉利汽车# 利润跑赢销量，这一份财报的底层不在产品');
  assert.equal(it.url, 'https://weibo.com/7436904515/5361944714545149');
  assert.equal(it.publishedAt, '2026-11-05T09:25:03.000Z');
  sameStats(it.stats, { views: 793, likes: 12, comments: 3, shares: 5 });

  assert.equal(p.validate({ data: { list: [] } }), true);
  assert.equal(p.validate({ data: { total: 0 } }), false, '没有 list 字段不能当成"没作品"');
  assert.equal(p.isEmpty({ data: { list: [], total: 0 } }), true);
  assert.equal(p.isEmpty({ data: { list: [], total: 444 } }), false);
  assert.equal(p.totalOf(json), 444);
  assert.equal(p.pageSize, 20);
}

/* ---------------- 知乎：创作中心统一列表 ---------------- */
{
  const p = probeOf('zhihu');
  assert.match(p.url({}, 0), /offset=0&need_co_creation=1/);
  assert.match(p.url({}, 1), /offset=20&/);

  const json = {
    paging: { totals: 172 },
    data: [
      { type: 'article', data: { id: '2100627003422594116', title: '预售火爆、上市热销', created_time: 1793608506, sub_type: '' } },
      { type: 'pin', data: { id: '2100993438007219463', created_time: 1793695870, content: [{ title: '利润跑赢销量，吉利这一份财报的底层不在产品', type: 'text' }] } },
      { type: 'zvideo', data: { id: '1926945098295390564', title: '用户是最好的产品经理', created_time: 1793600000, video_info: { play_count: 88 }, voteup_count: 7 } },
      { type: 'answer', data: { id: '123', excerpt: '回答摘要…', created_time: 1793000000 } },
    ],
  };
  const items = run('zhihu', json);
  assert.equal(items.length, 4);
  assert.equal(items[0].url, 'https://zhuanlan.zhihu.com/p/2100627003422594116');
  assert.equal(items[0].publishedAt, '2026-11-02T08:35:06.000Z');
  assert.equal(items[1].title, '利润跑赢销量，吉利这一份财报的底层不在产品', '想法标题要取 content[].title');
  assert.equal(items[1].url, 'https://www.zhihu.com/pin/2100993438007219463');
  assert.equal(items[2].url, 'https://www.zhihu.com/zvideo/1926945098295390564');
  assert.equal(items[2].stats.views, 88);
  assert.equal(items[3].url, 'https://www.zhihu.com/answer/123');
  assert.equal(items[3].title, '回答摘要…', '没有标题时退回摘要');

  assert.equal(p.validate({ data: [] }), true);
  assert.equal(p.validate({ paging: { totals: 0 } }), false);
  assert.equal(p.isEmpty({ data: [], paging: { totals: 0 } }), true);
  assert.equal(p.isEmpty({ data: [], paging: { totals: 172 } }), false);
  assert.equal(p.totalOf(json), 172);
}

/* ---------------- 百家号：pcui/article/lists ---------------- */
{
  const p = probeOf('baijiahao');
  assert.match(p.url({}, 0), /currentPage=1&pageSize=20/);
  assert.match(p.url({}, 1), /currentPage=2&pageSize=20/);

  const json = {
    errno: 0,
    data: {
      page: { currentPage: 1, pageSize: 20, totalCount: 15264, totalPage: 764 },
      list: [{
        nid: '1883571853714491512', title: '每公里低至2毛吉利银河星耀6EF省钱低碳更省心',
        publish_time: '2026-11-06 18:24:03', type: 'ugc_video',
        read_amount: 11, like_amount: 2, comment_amount: 4, share_amount: 1,
      }],
    },
  };
  const [it] = run('baijiahao', json);
  assert.equal(it.extId, '1883571853714491512');
  assert.equal(it.url, 'https://baijiahao.baidu.com/s?id=1883571853714491512');
  assert.equal(it.publishedAt, '2026-11-06T10:24:03.000Z');
  sameStats(it.stats, { views: 11, likes: 2, comments: 4, shares: 1 });

  assert.equal(p.validate({ data: { list: [] } }), true);
  assert.equal(p.validate({ data: {} }), false);
  assert.equal(p.isEmpty({ data: { list: [], page: { totalCount: 0 } } }), true);
  assert.equal(p.isEmpty({ data: { list: [], page: { totalCount: 15264 } } }), false);
  assert.equal(p.totalOf(json), 15264);
}

/* ---------------- 企鹅号 ---------------- */
{
  const p = probeOf('qq');
  assert.match(p.url({}, 0), /num=20&index=1&readChannel=all/);
  assert.match(p.url({}, 3), /index=4&/);

  const json = {
    response: { code: 0, msg: 'suc' },
    data: {
      totalNumber: 8210,
      articles: [{
        article_id: '20261104V0ER1Z', title: '车市寒流里月销31万，吉利靠什么穿越周期？',
        pub_time: '2026-11-04 22:57:24', alt_time: '2026-11-04 22:57:24',
        url: 'https://page.om.qq.com/page/OEjy3pgEMrgUu-yeHjcLimHA0',
        read: 138, like_count: 6, commentnum: 2, type: '56', vid: 'u33723j80ev',
      }],
    },
  };
  const [it] = run('qq', json);
  assert.equal(it.extId, '20261104V0ER1Z');
  assert.equal(it.url, 'https://page.om.qq.com/page/OEjy3pgEMrgUu-yeHjcLimHA0');
  assert.equal(it.publishedAt, '2026-11-04T14:57:24.000Z');
  sameStats(it.stats, { views: 138, likes: 6, comments: 2 });

  assert.equal(p.validate({ data: { articles: [] } }), true);
  assert.equal(p.validate({ data: {} }), false);
  assert.equal(p.isEmpty({ data: { articles: [], totalNumber: 0 } }), true);
  assert.equal(p.isEmpty({ data: { articles: [], totalNumber: 8210 } }), false);
  assert.equal(p.totalOf(json), 8210);
}

/* ---------------- 车家号：中文时间格式 ---------------- */
{
  const p = probeOf('autohome');
  assert.match(p.url({}, 0), /pageno=1&infotype=0/);
  assert.match(p.url({}, 1), /pageno=2&/);

  const json = {
    returncode: 0,
    result: {
      totalcount: 11921,
      result: [{
        biz_id: 26807060, title: '车市寒流里月销31万，吉利靠什么穿越周期？',
        publish_time: '2026年11月04日 22:57', biz_update_time: '2026/11/04 22:57:33',
        pc_url: 'https://chejiahao.autohome.com.cn/info/26807060#pvareaid=6834132',
        pv: 1200, vv: 3400, like_count: 8, reply_count: 3, biz_types: 14,
      }],
    },
  };
  const [it] = run('autohome', json);
  assert.equal(it.extId, '26807060');
  assert.equal(it.publishedAt, '2026-11-04T14:57:00.000Z', '「2026年11月04日 22:57」要按 +08:00 解析');
  assert.equal(it.url, 'https://chejiahao.autohome.com.cn/info/26807060#pvareaid=6834132');
  assert.equal(it.stats.views, 3400, '有 vv 时优先取播放量');
  assert.equal(it.stats.comments, 3);

  // 斜杠格式（biz_update_time）也要能解析
  const [it2] = run('autohome', { result: { result: [{ biz_id: 1, title: 'x', biz_update_time: '2026/11/04 22:57:33' }] } });
  assert.equal(it2.publishedAt, '2026-11-04T14:57:33.000Z');

  assert.equal(p.validate({ result: { result: [] } }), true);
  assert.equal(p.validate({ result: {} }), false);
  assert.equal(p.isEmpty({ result: { result: [], totalcount: 0 } }), true);
  assert.equal(p.isEmpty({ result: { result: [], totalcount: 11921 } }), false);
  assert.equal(p.totalOf(json), 11921);
}

/* ---------------- 一点号：model/Article ---------------- */
{
  const p = probeOf('yidian');
  assert.match(p.url({}, 0), /model\/Article\?action=simply_query&page=1/);
  assert.match(p.url({}, 1), /page=2/);

  const json = {
    total: 8210,
    page_total: 821,
    posts: [{
      id: 1142945884542080, news_id: 'V_000003ak2gk3n', title: '不造“速成车”',
      created_time: 1793775522592, status: 2, type: 5, media_id: 2551447,
    }],
  };
  const [it] = run('yidian', json);
  assert.equal(it.extId, '1142945884542080');
  assert.equal(it.url, 'https://www.yidianzixun.com/article/V_000003ak2gk3n');
  assert.equal(it.publishedAt, new Date(1793775522592).toISOString());

  assert.equal(p.validate({ posts: [] }), true);
  assert.equal(p.validate({ result: [] }), false);
  assert.equal(p.isEmpty({ posts: [], total: 0 }), true);
  assert.equal(p.isEmpty({ posts: [], total: 8210 }), false);
  assert.equal(p.totalOf(json), 8210);
  assert.equal(p.pageSize, 10, '一点号一页固定 10 条');
}

/* ---------------- 懂车帝：文章 + 视频要合并 ---------------- */
{
  const [art, vid] = ADAPTERS.dongchedi.probes;
  assert.equal(art.merge, true);
  assert.equal(vid.merge, true, '两个列表都必须标 merge，否则只会拿到一半');
  assert.match(art.url, /feature=0&sort=2&status=0&page_size=20/);
  assert.match(vid.url, /feature=1&sort=2&status=0&page_size=20/);

  const row = extra => ({
    item_id: '7702327367456539161', title: '敢闯龙门大峡谷的轿车？一车三用到底有多爽',
    create_time: '2026-10-30 13:26:51', share_url: 'https://m.toutiaoimg.com/i7702327367456539161/',
    play_count: 20703, digg_count: 506, comment_count: 4, forward_count: 1, ...extra,
  });
  const [it] = art.parse({ data: { total: 21, list: [row()] } });
  assert.equal(it.extId, '7702327367456539161');
  assert.equal(it.publishedAt, '2026-10-30T05:26:51.000Z');
  sameStats(it.stats, { views: 20703, likes: 506, comments: 4, shares: 1 });

  assert.equal(art.validate({ data: { list: [] } }), true);
  assert.equal(art.validate({ data: {} }), false);
  assert.equal(art.isEmpty({ data: { list: [], total: 0 } }), true);
  assert.equal(art.isEmpty({ data: { list: [], total: 21 } }), false);
}

/* ---------------- 脏数据不能把整页带崩 ---------------- */
{
  const garbage = [null, undefined, [], {}, 'x', 42];
  for (const id of ['weibo', 'zhihu', 'baijiahao', 'qq', 'autohome', 'yidian', 'dongchedi']) {
    for (const json of garbage) {
      const items = run(id, json);
      assert.ok(Array.isArray(items), id + ' 对脏响应必须返回数组');
    }
  }
  // 数组里混入脏行也不能抛
  assert.equal(run('baijiahao', { data: { list: [null, {}, [], { title: '' }] } }).length, 0);
  assert.equal(run('qq', { data: { articles: [null, {}, { title: 'ok' }] } }).length, 1);
}

console.log('PASS: 微博 / 知乎 / 百家号 / 企鹅号 / 车家号 / 一点号 / 懂车帝 的地址拼装、'
  + '字段解析、空列表判定与脏数据兜底全部通过。未触网。');
