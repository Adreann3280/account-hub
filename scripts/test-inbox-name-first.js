'use strict';
// Executes the actual inbox functions with isolated DOM fixtures; no account/network actions.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const groups = require('../public/account-groups');
const window = { AccountGroups: groups };
const source = fs.readFileSync(path.join(__dirname, '../public/inbox.js'), 'utf8').replace(/\r\n/g, '\n')
  .replace("  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);\n  else boot();",
    '  window.fixture = { S, accountChoices, syncAccountGroups, rememberDraft, readCard, card };');
vm.runInNewContext(source, { window, document: { querySelector: () => null } });
const f = window.fixture, S = f.S;
S.accounts = [
  { id: 'a', platform: 'kuaishou', platformName: '快手', nickname: '同名甲' },
  { id: 'b', platform: 'kuaishou', platformName: '快手', nickname: '同名甲' },
  { id: 'c', platform: 'new-platform', platformName: '新增国内平台', nickname: '同名甲' },
  { id: 'd', platform: 'toutiao', platformName: '今日头条', nickname: '名称乙' },
  { id: 'u1', platform: 'kuaishou', platformName: '快手', nickname: '快手 · 待同步昵称' },
  { id: 'u2', platform: 'kuaishou', platformName: '快手', nickname: '快手 · 待同步昵称' },
  { id: 'archived', platform: 'kuaishou', nickname: '归档', archived: true },
];
const item = { id: 'draft', status: 'pending', accountIds: [], title: '标题', desc: '正文', topics: [] };
S.items = [item];
let html = f.accountChoices(item, false);
assert.equal(html.includes('data-acc='), false, 'initial step must not expose platform targets');
assert.ok(html.includes('account:u1') && html.includes('account:u2'), 'unnamed accounts stay independent');
assert.ok(!html.includes('归档'));

const inputs = ['a', 'b', 'c'].map(id => ({ dataset: { acc: id }, checked: false, disabled: false }));
const name = { checked: true, focus() {}, matches: selector => selector === '[data-select-name-group]', closest: () => group };
const aggregate = { checked: false, indeterminate: false, matches: selector => selector === '[data-select-platform]', closest: () => platform };
const counter = {};
const platform = { querySelectorAll: () => inputs.slice(0, 2), querySelector: () => aggregate };
const group = { dataset: { inboxNameGroup: 'name:同名甲', accountCount: '3' }, classList: { toggle() {} },
  querySelectorAll: selector => selector === '[data-acc]' ? inputs : selector === '[data-inbox-platform]' ? [platform] : [],
  querySelector: selector => selector === '[data-select-name-group]' ? name : counter };
let rendered = '';
const container = { set innerHTML(value) { rendered = value; } };
const selected = {}, message = { style: {} };
const el = { dataset: { id: item.id },
  closest: () => null,
  querySelectorAll: selector => selector === '[data-acc]' ? inputs : selector === '[data-inbox-name-group]' ? [group] : [],
  querySelector(selector) {
    if (selector === '.inbox-account-groups') return container;
    if (selector.includes('selected')) return selected;
    if (selector.includes('msg')) return message;
    const field = selector.match(/data-f="([^"]+)"/); return field ? { value: { title: '保留中的标题', desc: '编辑中的正文', topics: '汽车' }[field[1]] } : null;
  } };
const event = target => ({ target: { ...target, closest: selector => selector === '[data-id]' ? el : target.closest(selector) } });
f.rememberDraft(event(name));
assert.equal(S.selectedNames.get(item.id).has('name:同名甲'), true);
assert.equal(S.drafts.get(item.id).accountIds.length, 0, 'name selection must not select targets');
assert.ok(rendered.includes('新增国内平台'), 'platform label comes from account metadata');
assert.ok(!rendered.includes('data-acc="d"'), 'only chosen name exposes platforms');
assert.equal(S.drafts.get(item.id).title, '保留中的标题');
aggregate.checked = true; f.rememberDraft(event(aggregate));
assert.deepEqual(Array.from(S.drafts.get(item.id).accountIds), ['a', 'b']);
inputs[1].checked = false;
f.syncAccountGroups(el);
assert.equal(aggregate.indeterminate, true, 'partial platform selection needs indeterminate state');
assert.equal(aggregate.checked, false);
assert.equal(name.checked, true, 'name remains selected even for partial target selection');
name.checked = false; f.rememberDraft(event(name));
assert.equal(S.drafts.get(item.id).accountIds.length, 0, 'unselecting name clears all its targets');
assert.equal(rendered.includes('data-acc='), false);

// Existing saved account IDs reopen only the associated name, exact checked IDs stay intact.
const restored = { ...item, id: 'restore', accountIds: ['b', 'd'] };
html = f.accountChoices(restored, false);
assert.equal(S.selectedNames.get('restore').size, 2);
assert.ok(/data-acc="b"[^>]*checked/.test(html));
assert.ok(!/data-acc="a"[^>]*checked/.test(html));
S.collapsedGroups.set(JSON.stringify(['restore', 'name:同名甲']), true);
assert.ok(f.accountChoices(restored, false).includes('inbox-name-group-members hidden'));
// A refresh must keep name-only selection with zero platforms.
S.selectedNames.set('refresh', new Set(['name:同名甲']));
html = f.accountChoices({ ...item, id: 'refresh' }, false);
assert.ok(html.includes('data-acc="a"')); assert.ok(!/data-acc="a"[^>]*checked/.test(html));
const locked = { ...item, id: 'locked', status: 'submitted', accountIds: ['c'] };
html = f.accountChoices(locked, true);
assert.ok(/data-acc="c"[^>]*checked[^>]*disabled/.test(html));
S.items.push(locked);
f.rememberDraft({ target: { closest: () => ({ dataset: { id: 'locked' } }) } });
assert.equal(S.drafts.has('locked'), false);
console.log('PASS inbox: name-first gating, no automatic target selection, platform multi-select/indeterminate, deselection clears IDs, metadata labels, unnamed isolation, drafts/restore/lock/collapse preservation.');
