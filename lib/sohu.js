'use strict';

// Current official content manager uses code=2000000 and status=4 for published.
function parseContents(json, opts = {}) {
  if (Number(json?.code) !== 2000000 || !json.data || typeof json.data !== 'object') return [];
  const rows = ['news', 'albums', 'videos', 'moments'].flatMap(key => Array.isArray(json.data[key]) ? json.data[key] : []);
  const seen = new Set();
  const count = value => Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : 0;
  return rows.filter(row => row && (opts.includeUnpublished || Number(row.status) === 4) && /^\d+$/.test(String(row.id)) && typeof row.title === 'string' && row.title.trim()).flatMap(row => {
    const id = String(row.id);
    if (seen.has(id)) return [];
    seen.add(id);
    const raw = row.postTime;
    let time = null;
    if (raw !== null && raw !== undefined && raw !== '') {
      const s = String(raw).trim();
      time = /^\d{9,14}$/.test(s) ? new Date(Number(s) > 1e12 ? Number(s) : Number(s) * 1000) : new Date(/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2})?$/.test(s) ? s.replace(' ', 'T') + (s.length === 16 ? ':00' : '') + '+08:00' : s);
    }
    return [{ extId: id, title: row.title.replace(/<[^>]*>/g, '').trim(),
      url: /^\d+$/.test(String(row.userId)) ? `https://www.sohu.com/a/${id}_${row.userId}` : '',
      publishedAt: time && !Number.isNaN(time.getTime()) ? time.toISOString() : null,
      stats: { views: count(row.pv), comments: count(row.cmt), likes: 0, shares: 0, favs: 0 },
    }];
  });
}
async function fillRequired(page, platform, content = {}) {
  const row = page.locator('#container-section-1 > div').filter({ hasText: '频道分类' }).first();
  if (!await row.count()) return { ok: true, detail: '本页没有频道分类控件' };
  const placeholder = row.getByText('请选择', { exact: true });
  if (!await placeholder.count()) return { ok: true, detail: '频道分类已有选择：' + await row.innerText() };
  const category = content.category || '汽车体验';
  await placeholder.first().click({ timeout: 5000 });
  await page.getByText(category, { exact: true }).last().click({ timeout: 5000 });
  const selected = !(await row.getByText('请选择', { exact: true }).count()) && (await row.innerText()).includes(category);
  return { ok: selected, detail: selected ? '频道分类已选「' + category + '」' : '频道分类未生效，请选择后再提交' };
}

module.exports = { parseContents, fillRequired };
