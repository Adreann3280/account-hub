'use strict';
// Executes the real frontend functions with in-memory account/API/storage fixtures.
// No server, browser, account profiles or platform network requests are used.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const raw = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8').replace(/\r\n/g, '\n');
function sourceOf(name) {
  const expression = new RegExp('(?:async )?function ' + name + '\\(');
  const start = raw.search(expression), end = raw.indexOf('\n}\n', start) + 2;
  assert.ok(start >= 0 && end > start, 'frontend function exists: ' + name);
  return raw.slice(start, end);
}
const names = ['platformOf', 'canSyncAccountIdentity', 'persistIdentitySync', 'restoreIdentitySync', 'queueIdentitySync',
  'setIdentitySyncMessage', 'syncPendingIdentities', 'actOpen', 'submitNewAccount'];
const program = names.map(sourceOf).join('\n');
const flush = () => new Promise(resolve => setImmediate(resolve));

function fixture() {
  const platforms = [
    { id: 'wechat', name: '微信公众号', loginDetection: 'manual' },
    { id: 'cap-manual', name: '手动平台', capabilities: { autoLoginDetection: false } },
    { id: 'toutiao', name: '今日头条' },
  ];
  const accounts = platforms.map(p => ({ id: p.id + '-account', platform: p.id, running: true }));
  const S = { accounts, meta: { platforms }, identitySyncTasks: {}, identitySyncBusy: false, busy: new Set(),
    distBusy: false, distJob: null, view: 'accounts', drawerId: null, newPlatform: 'wechat' };
  const data = new Map(), writes = [], calls = [], messages = [];
  const fields = Object.fromEntries(['modalSubmit', 'fProxyServer', 'fGroup', 'fNote', 'fSeed', 'fProxyUser', 'fProxyPass', 'fBrowserProvider']
    .map(id => ['#' + id, { disabled: false, value: '' }]));
  fields['#fBrowserProvider'].value = 'local';
  fields['#newBitbrowserPicker .bb-profile-id'] = { value: '' };
  let failOpen = false;
  const c = vm.createContext({ S, console, IDENTITY_SYNC_KEY: 'fixture-pending-identities',
    localStorage: { getItem: key => data.get(key) || null, setItem(key, value) { data.set(key, value); writes.push(JSON.parse(value)); } },
    $: selector => { assert.ok(fields[selector], selector); return fields[selector]; },
    renderAccounts() {}, refreshSilently: async () => {}, handleAccountMergeResponse: () => false,
    openDrawer() {}, closeModal() {}, setView(view) { S.view = view; },
    toast(message, type) { messages.push({ message, type }); },
    async api(url, options) {
      calls.push({ url, options });
      if (url === '/api/accounts') {
        const body = JSON.parse(options.body);
        const account = { id: body.platform + '-created', platform: body.platform, running: true };
        accounts.push(account);
        return { ok: true, account };
      }
      if (url.endsWith('/open')) {
        if (failOpen) throw new Error('fixture window unavailable');
        return { ok: true, reused: false, login: { state: 'unknown', source: 'manual' } };
      }
      if (url.endsWith('/login')) return { ok: true, login: { state: 'logged_in' } };
      if (url.endsWith('/profile')) return { name: '自动平台昵称', avatar: '/fixture-avatar.png' };
      throw new Error('Unexpected fixture API: ' + url);
    },
  });
  vm.runInContext(program, c);
  return { c, S, accounts, data, writes, calls, messages, failOpen(value) { failOpen = value; } };
}

function queueAndStorageTests() {
  const f = fixture();
  for (const id of ['wechat-account', 'cap-manual-account']) {
    f.c.queueIdentitySync(id);
    assert.equal(Object.hasOwn(f.S.identitySyncTasks, id), false, 'manual platform must not queue: ' + id);
  }
  f.c.queueIdentitySync('toutiao-account');
  assert.ok(f.S.identitySyncTasks['toutiao-account'], 'automatic platforms retain queue behavior');
  f.S.identitySyncTasks['wechat-account'] = { attempts: 99, nextAttemptAt: Date.now() + 60000 };
  f.c.persistIdentitySync();
  assert.equal(Object.hasOwn(f.S.identitySyncTasks, 'wechat-account'), false, 'old manual task removed before persistence');
  f.S.identitySyncTasks = {};
  f.data.set('fixture-pending-identities', JSON.stringify({
    'wechat-account': { attempts: 3 }, 'cap-manual-account': { attempts: 4 }, 'toutiao-account': { attempts: 5 },
  }));
  f.c.restoreIdentitySync();
  assert.deepEqual(Object.keys(f.S.identitySyncTasks), ['toutiao-account']);
  assert.equal(f.S.identitySyncTasks['toutiao-account'].attempts, 5);
  assert.deepEqual(Object.keys(JSON.parse(f.data.get('fixture-pending-identities'))), ['toutiao-account'],
    'restore removes stale manual tasks from persistent storage');
  assert.ok(f.writes.every(row => !Object.hasOwn(row, 'wechat-account') && !Object.hasOwn(row, 'cap-manual-account')),
    'manual platform jobs must never be persisted');
  console.log('PASS queue/storage: both manual capability flags, old-task removal and automatic-platform queue preservation');
}

async function pollingTests() {
  const f = fixture();
  f.S.identitySyncTasks = {
    'wechat-account': { attempts: 0, nextAttemptAt: Date.now() + 60000 },
    'cap-manual-account': { attempts: 0, nextAttemptAt: 0 },
    'toutiao-account': { attempts: 0, nextAttemptAt: 0 },
  };
  f.S.busy.add('cap-manual-account');
  await f.c.syncPendingIdentities();
  assert.deepEqual(f.calls.map(call => call.url), ['/api/accounts/toutiao-account/login', '/api/accounts/toutiao-account/profile']);
  assert.deepEqual(Object.keys(f.S.identitySyncTasks), []);
  assert.equal(f.S.identitySyncBusy, false);
  console.log('PASS polling: stale manual jobs are pruned before busy/backoff checks; only automatic platform calls login/profile');
}

async function openAndCreateTests() {
  const f = fixture();
  await f.c.actOpen('wechat-account'); await flush();
  assert.deepEqual(f.calls.map(call => call.url), ['/api/accounts/wechat-account/open']);
  assert.deepEqual(Object.keys(f.S.identitySyncTasks), []);
  assert.ok(f.messages.some(row => /手动确认登录/.test(row.message) && /尚未接入/.test(row.message)));
  assert.ok(f.messages.every(row => !/登录后自动同步|等待.*自动同步/.test(row.message)));
  f.calls.length = 0; f.messages.length = 0;
  await f.c.submitNewAccount(); await flush();
  assert.deepEqual(f.calls.map(call => call.url), ['/api/accounts', '/api/accounts/wechat-created/open']);
  assert.deepEqual(Object.keys(f.S.identitySyncTasks), []);
  assert.ok(f.messages.some(row => /账号已创建/.test(row.message) && /手动扫码登录/.test(row.message) && /尚未接入/.test(row.message)));
  assert.ok(f.messages.every(row => !/登录后自动同步|等待.*自动同步/.test(row.message)));
  const failure = fixture(); failure.failOpen(true);
  await failure.c.actOpen('wechat-account'); await flush();
  assert.deepEqual(Object.keys(failure.S.identitySyncTasks), []);
  assert.ok(failure.messages.some(row => row.type === 'err' && /启动失败/.test(row.message)));
  const auto = fixture();
  auto.S.newPlatform = 'toutiao';
  await auto.c.submitNewAccount(); await flush();
  assert.ok(auto.messages.some(row => /账号已创建.*登录后自动同步/.test(row.message)));
  assert.ok(auto.calls.some(call => call.url === '/api/accounts/toutiao-created/login'));
  assert.ok(auto.calls.some(call => call.url === '/api/accounts/toutiao-created/profile'));
  assert.deepEqual(Object.keys(auto.S.identitySyncTasks), []);
  console.log('PASS open/create: manual login notices, no identity requests or queued work, honest opening failure, automatic flow preserved');
}

(async () => { queueAndStorageTests(); await pollingTests(); await openAndCreateTests(); })()
  .catch(error => { console.error(error); process.exitCode = 1; });
