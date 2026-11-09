'use strict';
// A small, dependency-free XLSX writer for content reports. No remote images,
// formulas or browser/profile data are included in the workbook.
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { getPlatform } = require('./platforms');

const FIELDS = [
  ['title', '标题', 36], ['account', '账号', 20], ['platform', '平台', 14],
  ['publishedAt', '发布时间', 22], ['views', '播放量', 14], ['likes', '点赞', 12],
  ['comments', '评论', 12], ['shares', '分享', 12], ['favorites', '收藏', 12],
  ['url', '作品 / 分享链接', 48], ['linkStatus', '链接状态', 22], ['source', '数据来源', 14],
  ['collectedAt', '采集时间', 22], ['extId', '作品ID', 26],
];
const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PKG_REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const MAX_IMAGE_BYTES = 100 * 1024 * 1024;

function xml(value) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function httpUrl(value) {
  try { return ['http:', 'https:'].includes(new URL(value).protocol) ? String(value) : ''; }
  catch (_) { return ''; }
}

function formatDate(value) {
  if (!value) return '';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(date);
}

function numeric(value) { const n = Number(value); return Number.isFinite(n) ? n : 0; }

function contentValues(c) {
  const st = c.stats || {}, platform = getPlatform(c.platform);
  const metric = key => c.source === 'distribution' && st[key] == null ? '' : numeric(st[key]);
  const publication = { uploaded: '已上传待发布', published: '已发布', reviewing: '审核中', failed: '上传后处理失败' }[c.publicationStatus] || '待核验';
  const links = [httpUrl(c.url), httpUrl(c.shareUrl)].filter((url, i, list) => url && list.indexOf(url) === i).join(' ');
  return { title: c.title, account: c.accountName, platform: platform ? platform.name : c.platform,
    publishedAt: formatDate(c.publishedAt), views: metric('views'), likes: metric('likes'),
    comments: metric('comments'), shares: metric('shares'), favorites: metric('favs'),
    url: links, linkStatus: c.linkError || (links ? '已获取' : c.source === 'distribution' && !c.extId ?
      ['uploaded', 'failed'].includes(c.publicationStatus) ? '发布后获取作品链接' : '等待核验作品链接' : '平台暂未提供链接'),
    source: c.source === 'distribution' ? '分发自动记录（' + publication + '）' : c.source === 'demo' ? '示例数据' : '真实采集',
    collectedAt: formatDate(c.collectedAt), extId: c.extId };
}

function columnName(index) {
  let result = '';
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) result = String.fromCharCode(65 + (n - 1) % 26) + result;
  return result;
}

function cell(value, col, row, style = 1) {
  const ref = columnName(col) + row;
  if (typeof value === 'number' && Number.isFinite(value)) return `<c r="${ref}" s="${style}" t="n"><v>${value}</v></c>`;
  // inlineStr is deliberately used for every text cell, including =/+/-/@ prefixes.
  return `<c r="${ref}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${xml(String(value == null ? '' : value).slice(0, 32767))}</t></is></c>`;
}

function readScreenshot(c, result, screenshotDir) {
  const shot = c.dataScreenshot;
  if (result && result.ok !== true) return { status: c.screenshotError || result.error || '本次截图失败' };
  if (c.screenshotError) return { status: c.screenshotError };
  if (!shot) return { status: '尚未截图' };
  if (c.screenshotAttemptedAt && Date.parse(c.screenshotAttemptedAt) > Date.parse(shot.capturedAt)) {
    return { status: '本次截图尚未完成，未使用历史截图' };
  }
  const match = /^\/content-screenshots\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.png)$/i.exec(String(shot.url || ''));
  if (!match || !screenshotDir) return { status: '截图文件地址无效' };
  try {
    // Realpath also rejects an image symlink/junction pointing out of this directory.
    const root = fs.realpathSync(screenshotDir);
    const file = fs.realpathSync(path.join(root, match[1]));
    if (path.dirname(file).toLowerCase() !== root.toLowerCase()) return { status: '截图文件地址无效' };
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > 20 * 1024 * 1024) return { status: '截图文件过大或无效' };
    const data = fs.readFileSync(file);
    if (data.length < 24 || !data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
      data.toString('ascii', 12, 16) !== 'IHDR') return { status: '截图文件不是有效的 PNG 图片' };
    const width = data.readUInt32BE(16), height = data.readUInt32BE(20);
    if (!width || !height || width > 100000 || height > 100000) return { status: '截图尺寸无效' };
    const scale = Math.min(440 / width, 260 / height, 1);
    return { data, width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)),
      status: shot.kind === 'list-row' ? '已截图（作品列表数据）' : '已截图（作品数据详情）',
      capturedAt: formatDate(shot.capturedAt), backendUrl: httpUrl(shot.backendUrl) };
  } catch (_) { return { status: '截图文件缺失或无法读取，请重新截图' }; }
}

// ZIP local records + central directory. Entries use UTF-8 names and DEFLATE;
// CRC32 and explicit sizes keep the package readable by Excel, WPS and LibreOffice.
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});
function crc32(data) { let crc = 0xffffffff; for (const byte of data) crc = CRC_TABLE[(crc ^ byte) & 255] ^ (crc >>> 8); return (crc ^ 0xffffffff) >>> 0; }
function zip(entries) {
  const local = [], central = [];
  let offset = 0;
  for (const [name, value] of entries) {
    const filename = Buffer.from(name), data = Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8');
    const compressed = zlib.deflateRawSync(data), checksum = crc32(data);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0); header.writeUInt16LE(20, 4); header.writeUInt16LE(0x800, 6);
    header.writeUInt16LE(8, 8); header.writeUInt16LE(0x21, 12); header.writeUInt32LE(checksum, 14);
    header.writeUInt32LE(compressed.length, 18); header.writeUInt32LE(data.length, 22); header.writeUInt16LE(filename.length, 26);
    local.push(header, filename, compressed);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50, 0); record.writeUInt16LE(20, 4); record.writeUInt16LE(20, 6);
    record.writeUInt16LE(0x800, 8); record.writeUInt16LE(8, 10); record.writeUInt16LE(0x21, 14);
    record.writeUInt32LE(checksum, 16); record.writeUInt32LE(compressed.length, 20); record.writeUInt32LE(data.length, 24);
    record.writeUInt16LE(filename.length, 28); record.writeUInt32LE(offset, 42); central.push(record, filename);
    offset += header.length + filename.length + compressed.length;
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}

function drawing(images, screenshotCol) {
  return XML + `<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="${REL_NS}">` + images.map((img, i) => {
    const cx = img.width * 9525, cy = img.height * 9525;
    return `<xdr:oneCellAnchor><xdr:from><xdr:col>${screenshotCol}</xdr:col><xdr:colOff>38100</xdr:colOff><xdr:row>${img.row - 1}</xdr:row><xdr:rowOff>38100</xdr:rowOff></xdr:from><xdr:ext cx="${cx}" cy="${cy}"/><xdr:pic><xdr:nvPicPr><xdr:cNvPr id="${i + 1}" name="后台数据截图 ${i + 1}" descr="${xml(img.title)}"/><xdr:cNvPicPr><a:picLocks noChangeAspect="1"/></xdr:cNvPicPr></xdr:nvPicPr><xdr:blipFill><a:blip r:embed="rId${i + 1}"/><a:stretch><a:fillRect/></a:stretch></xdr:blipFill><xdr:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></xdr:spPr></xdr:pic><xdr:clientData/></xdr:oneCellAnchor>`;
  }).join('') + '</xdr:wsDr>';
}

function createContentWorkbook(rows, fieldKeys = FIELDS.map(f => f[0]), options = {}) {
  if (!Array.isArray(rows) || rows.length > 500) throw new Error('每次最多导出 500 条作品');
  if (!Array.isArray(fieldKeys)) throw new Error('导出字段无效');
  const selected = FIELDS.filter(f => fieldKeys.includes(f[0]));
  if (!selected.length) throw new Error('请至少选择一个导出字段');
  const columns = [...selected, ['screenshot', '后台数据截图', 65], ['screenshotAt', '截图时间', 22],
    ['screenshotStatus', '截图状态', 38], ['backendUrl', '后台页面', 48]];
  const images = [];
  let imageBytes = 0;
  const sheetRows = [`<row r="1" ht="28" customHeight="1">${columns.map((f, i) => cell(f[1], i, 1, 2)).join('')}</row>`];
  rows.forEach((c, index) => {
    const n = index + 2, values = contentValues(c);
    const result = options.screenshotResults && Object.prototype.hasOwnProperty.call(options.screenshotResults, c.id)
      ? options.screenshotResults[c.id] : null;
    const shot = readScreenshot(c, result, options.screenshotDir);
    if (shot.data) {
      imageBytes += shot.data.length;
      if (imageBytes > MAX_IMAGE_BYTES) throw new Error('截图总大小超过 100 MB，请减少勾选作品后重试');
      images.push({ ...shot, row: n, title: c.title || '' });
    }
    const data = [...selected.map(f => values[f[0]]), shot.data ? '' : shot.status,
      shot.capturedAt || formatDate(c.screenshotAttemptedAt), shot.status, shot.backendUrl || ''];
    const height = shot.data ? Math.max(54, (shot.height + 10) * 0.75) : 54;
    sheetRows.push(`<row r="${n}" ht="${height}" customHeight="1">${data.map((v, col) => cell(v, col, n)).join('')}</row>`);
  });
  const lastCell = columnName(columns.length - 1) + Math.max(1, rows.length + 1);
  const sheet = XML + `<worksheet xmlns="${NS}" xmlns:r="${REL_NS}"><dimension ref="A1:${lastCell}"/><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><sheetFormatPr defaultRowHeight="54"/><cols>${columns.map((f, i) => `<col min="${i + 1}" max="${i + 1}" width="${f[2]}" customWidth="1"/>`).join('')}</cols><sheetData>${sheetRows.join('')}</sheetData><autoFilter ref="A1:${lastCell}"/><pageMargins left="0.25" right="0.25" top="0.5" bottom="0.5" header="0.2" footer="0.2"/>${images.length ? '<drawing r:id="rId1"/>' : ''}</worksheet>`;
  const types = XML + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' + (images.length ? '<Override PartName="/xl/drawings/drawing1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>' : '') + '</Types>';
  const rel = body => XML + `<Relationships xmlns="${PKG_REL_NS}">${body}</Relationships>`;
  const styles = XML + `<styleSheet xmlns="${NS}"><fonts count="2"><font><sz val="11"/><name val="Microsoft YaHei"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Microsoft YaHei"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF315C50"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border><border><left style="thin"><color rgb="FFE1E7E4"/></left><right style="thin"><color rgb="FFE1E7E4"/></right><top style="thin"><color rgb="FFE1E7E4"/></top><bottom style="thin"><color rgb="FFE1E7E4"/></bottom><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf><xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;
  const entries = [
    ['[Content_Types].xml', types],
    ['_rels/.rels', rel(`<Relationship Id="rId1" Type="${REL_NS}/officeDocument" Target="xl/workbook.xml"/>`)],
    ['xl/workbook.xml', XML + `<workbook xmlns="${NS}" xmlns:r="${REL_NS}"><bookViews><workbookView/></bookViews><sheets><sheet name="作品数据与截图" sheetId="1" r:id="rId1"/></sheets></workbook>`],
    ['xl/_rels/workbook.xml.rels', rel(`<Relationship Id="rId1" Type="${REL_NS}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${REL_NS}/styles" Target="styles.xml"/>`)],
    ['xl/styles.xml', styles], ['xl/worksheets/sheet1.xml', sheet],
  ];
  if (images.length) {
    entries.push(['xl/worksheets/_rels/sheet1.xml.rels', rel(`<Relationship Id="rId1" Type="${REL_NS}/drawing" Target="../drawings/drawing1.xml"/>`)]);
    entries.push(['xl/drawings/drawing1.xml', drawing(images, selected.length)]);
    entries.push(['xl/drawings/_rels/drawing1.xml.rels', rel(images.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${REL_NS}/image" Target="../media/image${i + 1}.png"/>`).join(''))]);
    images.forEach((img, i) => entries.push([`xl/media/image${i + 1}.png`, img.data]));
  }
  return zip(entries);
}

module.exports = { createContentWorkbook };
