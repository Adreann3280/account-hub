'use strict';
// A datetime-local value is explicitly Beijing time, regardless of the host TZ.
function parseScheduledAt(raw, now = Date.now()) {
  const value = String(raw == null ? '' : raw).trim();
  if (!value) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})?$/.exec(value);
  if (!match) throw Error('定时时间格式无效，请重新选择北京时间');
  const [, y, m, d, h, min, sec = '0', fraction = '', zone = '+08:00'] = match;
  const parts = [+y, +m, +d, +h, +min, +sec];
  const date = new Date(Date.UTC(+y, +m - 1, +d, +h, +min, +sec, +(fraction.padEnd(3, '0'))));
  if (+y < 1970 || [date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds()].some((n, i) => n !== parts[i])) {
    throw Error('定时日期或时间无效，请重新选择');
  }
  let offset = 0;
  if (zone !== 'Z') {
    const hours = +zone.slice(1, 3), minutes = +zone.slice(4, 6);
    if (hours > 14 || minutes > 59 || (hours === 14 && minutes !== 0)) throw Error('定时时区无效');
    offset = (hours * 60 + minutes) * (zone[0] === '-' ? -1 : 1);
  }
  const timestamp = date.getTime() - offset * 60000;
  if (timestamp <= now + 5000) throw Error('定时时间必须晚于当前时间至少 5 秒，请重新选择；不会改为立即发布');
  return new Date(timestamp).toISOString();
}
module.exports = { parseScheduledAt };
