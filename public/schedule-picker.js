(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SchedulePicker = factory();
})(typeof window !== 'undefined' ? window : this, function () {
  'use strict';
  const OFFSET = 8 * 60 * 60 * 1000;
  const pad = value => String(value).padStart(2, '0');
  let ui = null;
  function localValue(time = Date.now()) {
    const date = new Date(Number(time) + OFFSET);
    return date.getUTCFullYear() + '-' + pad(date.getUTCMonth() + 1) + '-' + pad(date.getUTCDate()) + 'T' + pad(date.getUTCHours()) + ':' + pad(date.getUTCMinutes());
  }
  function toISO(value) {
    const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(String(value || ''));
    if (!match) throw Error('请选择完整的定时日期和时间');
    const [, y, m, d, h, min] = match.map(Number);
    if (y < 1970 || m < 1 || m > 12 || d < 1 || d > 31 || h > 23 || min > 59) throw Error('定时日期或时间无效');
    const time = Date.UTC(y, m - 1, d, h, min) - OFFSET;
    if (localValue(time) !== value) throw Error('定时日期或时间无效');
    return new Date(time).toISOString();
  }
  function validate(value, now = Date.now()) {
    if (!value) return '';
    try { return Date.parse(toISO(value)) <= now + 5000 ? '定时时间须晚于当前时间至少 5 秒' : ''; }
    catch (error) { return error.message; }
  }
  function shortcut(kind, now = Date.now()) {
    if (kind === 'tomorrow') return localValue(now + 86400000).slice(0, 10) + 'T09:00';
    const minutes = Number(kind);
    if (![30, 60, 120].includes(minutes)) throw Error('未知时间快捷选项');
    return localValue(Math.ceil((now + minutes * 60000) / 60000) * 60000);
  }
  function format(value) {
    return localValue(Date.parse(value)).replace('T', ' ') + '（北京时间）';
  }
  function getError(now = Date.now()) {
    if (!ui) return '';
    if (ui.mode.value === 'scheduled' && !ui.value.value) return '请选择完整的定时日期和时间';
    return validate(ui.value.value, now);
  }
  function refresh(copyFields = true) {
    if (!ui) return;
    const value = ui.value.value;
    if (value) ui.mode.value = 'scheduled';
    ui.panel.hidden = ui.mode.value !== 'scheduled';
    if (copyFields && value) {
      const parts = value.split('T'); ui.date.value = parts[0] || ''; ui.time.value = parts[1] || '';
    }
    const error = getError();
    ui.hint.textContent = error || (ui.mode.value === 'scheduled' ? '将于 ' + format(toISO(value)) + '执行；请保持电脑和 AccountHub 服务运行' : '任务创建后立即执行，无需选择时间');
    ui.hint.classList.toggle('schedule-error', !!error);
    ui.value.setCustomValidity(error);
    ui.date.setAttribute('aria-invalid', String(!!error)); ui.time.setAttribute('aria-invalid', String(!!error));
    ui.date.min = localValue().slice(0, 10);
  }
  function setValue(value) {
    if (!ui) return;
    ui.mode.value = value ? 'scheduled' : 'immediate';
    ui.value.value = value;
    if (!value) { ui.date.value = ''; ui.time.value = ''; }
    refresh(); ui.value.dispatchEvent(new Event('change', { bubbles: true }));
  }
  function init(doc, onChange) {
    const $ = id => doc.getElementById(id);
    if (!$('distScheduleMode')) return;
    ui = { mode: $('distScheduleMode'), value: $('distSchedule'), date: $('distScheduleDate'), time: $('distScheduleTime'), panel: $('distSchedulePanel'), hint: $('distScheduleHint') };
    ui.mode.addEventListener('change', () => setValue(ui.mode.value === 'scheduled' ? (ui.value.value || shortcut(60)) : ''));
    for (const input of [ui.date, ui.time]) input.addEventListener('input', () => {
      ui.value.value = ui.date.value && ui.time.value ? ui.date.value + 'T' + ui.time.value : '';
      refresh(false); ui.value.dispatchEvent(new Event('change', { bubbles: true }));
    });
    doc.querySelectorAll('[data-schedule-quick]').forEach(button => button.addEventListener('click', () => setValue(shortcut(button.dataset.scheduleQuick))));
    $('distScheduleClear').addEventListener('click', () => setValue(''));
    ui.value.addEventListener('change', () => { refresh(false); if (onChange) onChange(); });
    refresh();
    setInterval(() => { refresh(false); if (onChange) onChange(); }, 15000);
  }
  return { localValue, toISO, validate, shortcut, format, init, refresh, setValue, getError };
});
