'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');
const picker = require('../public/schedule-picker');
const now = Date.parse('2026-11-03T04:00:00.000Z');
assert.equal(picker.localValue(now), '2026-11-03T12:00');
assert.equal(picker.toISO('2026-11-03T12:30'), '2026-11-03T04:30:00.000Z');
assert.equal(picker.shortcut(30, now), '2026-11-03T12:30');
assert.equal(picker.shortcut(60, now), '2026-11-03T13:00');
assert.equal(picker.shortcut('tomorrow', Date.parse('2026-12-31T15:50:00Z')), '2027-01-01T09:00');
assert.equal(picker.validate('2026-11-03T12:00', now), '定时时间须晚于当前时间至少 5 秒');
assert.equal(picker.validate('2026-11-03T12:01', now), '');
assert.equal(picker.validate('', now), '');
for (const bad of ['2026-02-30T09:00', '2026-13-01T09:00', '2026-11-03T24:00', '2026-11-03T09:60', 'nonsense', '2026-11-03T']) assert.ok(picker.validate(bad, now));
assert.equal(picker.toISO('2028-02-29T09:00'), '2028-02-29T01:00:00.000Z');
for (const tz of ['America/Los_Angeles', 'Asia/Shanghai', 'Europe/London']) {
  const code = `const p=require('./public/schedule-picker');process.stdout.write(p.toISO('2026-11-03T12:30'))`;
  const child = spawnSync(process.execPath, ['-e', code], { cwd: path.resolve(__dirname, '..'), encoding: 'utf8', windowsHide: true, env: { ...process.env, TZ: tz } });
  assert.equal(child.status, 0); assert.equal(child.stdout, '2026-11-03T04:30:00.000Z');
}
class Element {
  constructor(value = '') { this.value = value; this.listeners = {}; this.classList = { toggle() {} }; }
  addEventListener(name, fn) { (this.listeners[name] ||= []).push(fn); }
  dispatchEvent(event) { for (const fn of this.listeners[event.type] || []) fn(event); }
  setCustomValidity(error) { this.error = error; }
  setAttribute() {}
}
const elements = Object.fromEntries(['distScheduleMode', 'distSchedule', 'distScheduleDate', 'distScheduleTime', 'distSchedulePanel', 'distScheduleHint', 'distScheduleClear'].map(id => [id, new Element()]));
elements.distScheduleMode.value = 'immediate';
const quick = new Element(); quick.dataset = { scheduleQuick: '30' };
let calls = 0;
const sandbox = { module: { exports: {} }, Event: class { constructor(type) { this.type = type; } }, setInterval() {} };
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/schedule-picker.js'), 'utf8'), sandbox);
const widget = sandbox.module.exports;
widget.init({ getElementById: id => elements[id], querySelectorAll: () => [quick] }, () => calls++);
assert.equal(elements.distSchedulePanel.hidden, true);
elements.distScheduleMode.value = 'scheduled'; elements.distScheduleMode.dispatchEvent({ type: 'change' });
assert.equal(elements.distSchedulePanel.hidden, false); assert.ok(elements.distSchedule.value); assert.equal(widget.getError(), '');
quick.dispatchEvent({ type: 'click' }); assert.ok(calls >= 2);
elements.distScheduleTime.value = ''; elements.distScheduleTime.dispatchEvent({ type: 'input' });
assert.match(widget.getError(), /完整/); assert.equal(elements.distScheduleDate.value.length, 10, 'incomplete edit preserves date');
widget.setValue('2020-01-01T09:00'); assert.ok(widget.getError());
elements.distScheduleClear.dispatchEvent({ type: 'click' });
assert.equal(elements.distSchedule.value, ''); assert.equal(elements.distScheduleMode.value, 'immediate'); assert.equal(widget.getError(), ''); assert.equal(elements.distSchedulePanel.hidden, true);
console.log('PASS: Beijing timezone independent of host, shortcuts/year rollover/leap validation, past and partial input guards, mode/clear synchronization. No publishing.');
