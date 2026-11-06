'use strict';
/**
 * 星车场接口返回结构探针：打印分页形态、首条记录的完整字段、以及发布前置数据
 * 用法：node scripts/probe-xccqc-shape.js
 */
const x = require('../lib/xccqc');

function trim(v) {
  if (typeof v === 'string' && v.length > 160) return v.slice(0, 160) + `…(${v.length})`;
  if (Array.isArray(v)) return v.length > 6 ? [...v.slice(0, 6), `…(${v.length} 项)`] : v;
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, val] of Object.entries(v)) out[k] = trim(val);
    return out;
  }
  return v;
}

(async () => {
  const me = await x.whoami();
  console.log('=== whoami ===');
  console.log(trim({ id: me.id, username: me.username, email: me.email, roles: me.roles, permissionsLen: (me.permissions || []).length }));
  if (Array.isArray(me.permissions) && me.permissions.length) {
    console.log('permissions[0]:', JSON.stringify(trim(me.permissions[0])));
    console.log('permissions 是否扁平（含 parent_id）:', 'parent_id' in me.permissions[0]);
  }

  const users = await x.appUserList();
  console.log('\n=== app_user_list ===', users.length, '项');
  console.log('首项:', JSON.stringify(trim(users[0])));

  const cate = await x.newsCategories();
  console.log('\n=== /v1/cate/news ===', cate.length, '项');
  console.log('前 3 项:', JSON.stringify(trim(cate.slice(0, 3))));

  const live = await x.liveList({ page: 1, limit: 2 });
  console.log('\n=== /v1/live/list ===  total:', live.total);
  console.log('响应顶层键:', Object.keys(live.raw));
  console.log('data 键:', live.raw.data && typeof live.raw.data === 'object' && !Array.isArray(live.raw.data) ? Object.keys(live.raw.data) : '(数组)');
  console.log('首条:', JSON.stringify(trim(live.list[0]), null, 1));

  const video = await x.videoList({ page: 1 });
  console.log('\n=== /v1/video/list ===  total:', video.total);
  console.log('响应顶层键:', Object.keys(video.raw));
  console.log('首条:', JSON.stringify(trim(video.list[0]), null, 1));

  const news = await x.newsList({ page: 1 });
  console.log('\n=== /v1/news/list ===  total:', news.total);
  console.log('响应顶层键:', Object.keys(news.raw));
  console.log('首条:', JSON.stringify(trim(news.list[0]), null, 1));

  // 详情：拿首条资讯的正文结构
  if (news.list[0]) {
    const info = await x.newsInfo(news.list[0].hid);
    console.log('\n=== /v1/news/info ===');
    console.log('键:', Object.keys(info || {}));
    console.log('content（结构化段）前 2 项:', JSON.stringify(trim((info.content || []).slice(0, 2))));
    console.log('content_html 前 120 字:', String(info.content_html || info.content || '').slice(0, 120));
  }

  if (live.list[0]) {
    const d = await x.liveDetail(live.list[0].hid);
    console.log('\n=== /v1/live/details ===');
    console.log(JSON.stringify(trim(d), null, 1));
  }
})().catch((e) => {
  console.error('FAIL', e.code || '', e.message);
  process.exit(1);
});
