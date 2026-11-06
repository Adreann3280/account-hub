'use strict';
// Isolated regression: no real browser, account store, network or avatar download.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../lib/profile.js'), 'utf8');

function fixture(options = {}) {
  const calls = { newPages: 0, navigations: [], pageCloses: 0, existingNavigations: 0,
    existingCloses: 0, browserOpens: 0, browserCloses: 0, requests: [], updates: [] };
  const existing = {
    goto: async () => { calls.existingNavigations++; throw new Error('Existing editor must not navigate'); },
    close: async () => { calls.existingCloses++; throw new Error('Existing editor must not close'); },
  };
  const page = {
    goto: async url => { calls.navigations.push(url); if (options.navigationError) throw new Error('Fixture navigation failed'); },
    waitForTimeout: async () => {}, url: () => (options.weibo ? 'https://weibo.com/' : 'https://cp.kuaishou.com/profile'),
    evaluate: async () => {
      if (options.domError) throw new Error('Fixture DOM failed');
      // 微博首页的 $CONFIG；weiboConfigNone 用来模拟"未登录/没挂上"
      if (options.weibo) return options.weiboConfigNone ? null : { uid: '7873620341', name: '星车场直击', avatar: 'https://fixture.invalid/avatar.png' };
      return { name: '快手测试昵称', id: '', avatar: '' };
    },
    close: async () => { calls.pageCloses++; if (options.closeError) throw new Error('Fixture closed tab'); },
  };
  const context = {
    pages: () => [existing],
    newPage: async () => { calls.newPages++; if (options.newPageError) throw new Error('Fixture page creation failed'); return page; },
    request: { get: async url => {
      calls.requests.push(url);
      if (url === 'https://fixture.invalid/profile') return { json: async () => options.apiIdentity || null };
      if (url.startsWith('https://weibo.com/ajax/profile/info')) {
        return { ok: () => !options.weiboApiDown, status: () => (options.weiboApiDown ? 400 : 200), json: async () => (options.weiboApiDown ? null : options.weiboUser || null) };
      }
      assert.equal(url, 'https://fixture.invalid/avatar.png', 'Unexpected mocked request');
      // Refuse the mocked avatar response: no disk write or real download is possible.
      return { ok: () => false };
    } },
  };
  const browser = {
    isRunning: () => !options.temporaryContext,
    sessions: new Map([['fixture-account', { context }]]),
    open: async (_, opts) => { calls.browserOpens++; assert.equal(opts.headless, true); },
    close: async () => { calls.browserCloses++; },
  };
  const platform = { id: 'kuaishou', homeUrl: 'https://cp.kuaishou.com/profile' };
  if (options.apiIdentity) platform.profile = { url: 'https://fixture.invalid/profile', name: 'name', id: 'id', avatar: 'avatar' };
  // 微博：接口必须先拿 uid（页面 $CONFIG），拿不到就不许用通用 DOM 猜
  if (options.weibo) {
    const weibo = require('../lib/weibo');
    platform.id = 'weibo';
    platform.homeUrl = 'https://weibo.com';
    platform.profile = {
      url: 'https://weibo.com/ajax/profile/info',
      needsPage: true,
      resolveUrl: async (p) => {
        const got = await weibo.readIdentity(p, { timeout: 120 });
        return got && got.uid ? 'https://weibo.com/ajax/profile/info?uid=' + got.uid : '';
      },
      name: 'data.user.screen_name',
      id: 'data.user.idstr',
      avatar: 'data.user.avatar_large',
      readFromPage: (p) => weibo.readIdentity(p, { timeout: 120 }),
      allowDom: false,
    };
  }
  const dependencies = {
    fs: new Proxy({}, { get: () => () => { throw new Error('Filesystem writes forbidden in isolated test'); } }), path,
    './store': { DATA_DIR: 'fixture', updateAccount: (_, patch) => calls.updates.push(patch), addLog() {} },
    './account-merge': {
      mergeDuplicates: async () => ({ merged: false, account: { id: 'fixture-account' }, mergedAccountIds: [] }),
      responseFields: () => ({ duplicate: false, merged: false, mergedAccountIds: [] }),
    },
    './browser': browser, './platforms': { getPlatform: () => platform },
  };
  const sandbox = { module: { exports: {} }, require: id => {
    if (!(id in dependencies)) throw new Error('Unexpected dependency: ' + id);
    return dependencies[id];
  } };
  vm.runInNewContext(source, sandbox, { filename: 'lib/profile.js' });
  return { calls, fetch: opts => sandbox.module.exports.fetchProfile({ id: 'fixture-account', platform: 'kuaishou', nickname: '快手' }, opts) };
}

function preserved(f) {
  assert.equal(f.calls.existingNavigations, 0, 'Existing editor must retain its URL and content');
  assert.equal(f.calls.existingCloses, 0, 'Existing editor must remain open');
}

(async () => {
  const success = fixture();
  const profile = await success.fetch();
  assert.equal(profile.ok, true); assert.equal(profile.name, '快手测试昵称'); assert.equal(profile.source, 'dom');
  assert.equal(success.calls.newPages, 1); assert.equal(success.calls.pageCloses, 1);
  assert.deepEqual(success.calls.navigations, ['https://cp.kuaishou.com/profile']);
  assert.equal(success.calls.browserCloses, 0); assert.equal(success.calls.updates.length, 1); preserved(success);

  for (const failure of ['domError', 'navigationError', 'newPageError']) {
    const f = fixture({ [failure]: true });
    assert.equal((await f.fetch()).ok, false);
    assert.equal(f.calls.pageCloses, failure === 'newPageError' ? 0 : 1);
    assert.equal(f.calls.browserCloses, 0); preserved(f);
  }

  const api = fixture({ apiIdentity: { name: '接口昵称', id: '123', avatar: 'https://fixture.invalid/avatar.png' } });
  const apiProfile = await api.fetch();
  assert.equal(apiProfile.ok, true); assert.equal(apiProfile.source, 'profile-api');
  assert.equal(api.calls.newPages, 0, 'Complete API identity needs no DOM page');
  assert.equal(api.calls.pageCloses, 0); preserved(api);

  const noDom = fixture({ apiIdentity: { name: '部分接口昵称' } });
  assert.equal((await noDom.fetch({ allowDom: false })).ok, true);
  assert.equal(noDom.calls.newPages, 0, 'allowDom:false must not open a DOM tab'); preserved(noDom);
  const noDomEmpty = fixture();
  assert.equal((await noDomEmpty.fetch({ allowDom: false })).ok, false);
  assert.equal(noDomEmpty.calls.newPages, 0); preserved(noDomEmpty);

  const partial = fixture({ apiIdentity: { name: '部分接口昵称' }, newPageError: true });
  const partialProfile = await partial.fetch();
  assert.equal(partialProfile.ok, true); assert.equal(partialProfile.name, '部分接口昵称'); preserved(partial);

  for (const domError of [false, true]) {
    const temporary = fixture({ temporaryContext: true, domError });
    assert.equal((await temporary.fetch()).ok, !domError);
    assert.equal(temporary.calls.browserOpens, 1); assert.equal(temporary.calls.browserCloses, 1);
    assert.equal(temporary.calls.pageCloses, 1); preserved(temporary);
  }
  const closeFailure = fixture({ closeError: true });
  assert.equal((await closeFailure.fetch()).ok, true); preserved(closeFailure);
  // 微博：接口必须先拿 uid（首页 $CONFIG），绝不能拿信息流里的博主昵称凑数
  const weiboOk = fixture({
    weibo: true,
    weiboUser: { ok: 1, data: { user: { id: 7873620341, idstr: '7873620341', screen_name: '星车场直击', avatar_large: 'https://fixture.invalid/avatar.png' } } },
  });
  const weiboProfile = await weiboOk.fetch();
  assert.equal(weiboProfile.ok, true);
  assert.equal(weiboProfile.source, 'profile-api');
  assert.equal(weiboProfile.name, '星车场直击');
  assert.equal(weiboProfile.id, '7873620341');
  assert.ok(weiboOk.calls.requests.some(url => url.includes('uid=7873620341')), '微博 profile 接口必须带 uid');
  assert.equal(weiboOk.calls.pageCloses, 1, '身份标签页用完即关');
  preserved(weiboOk);

  // 接口挂了 → 用首页 $CONFIG 兜底，仍然不去猜 DOM
  const weiboCfg = fixture({ weibo: true, weiboApiDown: true });
  const cfgProfile = await weiboCfg.fetch();
  assert.equal(cfgProfile.ok, true);
  assert.equal(cfgProfile.source, 'page-config');
  assert.equal(cfgProfile.name, '星车场直击');
  assert.equal(cfgProfile.id, '7873620341');

  // 接口挂了、$CONFIG 也没有 → 宁可认不出，也不要把别人的昵称写进账号
  const weiboEmpty = fixture({ weibo: true, weiboApiDown: true, weiboConfigNone: true });
  assert.equal((await weiboEmpty.fetch()).ok, false);

  console.log('PASS: DOM identity uses a disposable tab; existing editors preserved on success/errors; complete API and allowDom:false skip DOM; partial API survives tab failure; temporary contexts close; weibo resolves uid from $CONFIG and never scrapes feed authors. All browser/network/filesystem operations mocked.');
})().catch(error => { console.error(error); process.exitCode = 1; });
