'use strict';
// Build a self-contained DOCX from the current, validated article. No Office,
// original documents, network URLs, credentials or external relationships.
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { execFileSync } = require('node:child_process');
const ffmpeg = require('ffmpeg-static');
const { DOMParser } = require('@xmldom/xmldom');
const { sanitizeArticleHTML } = require('./article-format');
const { prepareArticleBlocks } = require('./article-images');

const MB = 1024 * 1024;
const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PKG = 'http://schemas.openxmlformats.org/package/2006/relationships';
const escape = text => String(text).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[ch]));
const compact = text => String(text || '').replace(/\s/g, '');
const crcTable = Array.from({ length: 256 }, (_, n) => {
  for (let i = 0; i < 8; i++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});
function crc32(bytes) {
  let n = 0xffffffff;
  for (const byte of bytes) n = crcTable[(n ^ byte) & 255] ^ (n >>> 8);
  return (n ^ 0xffffffff) >>> 0;
}
function zip(entries) {
  const local = [], central = []; let offset = 0;
  for (const [name, raw] of entries) {
    const filename = Buffer.from(name), bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    const data = zlib.deflateRawSync(bytes), crc = crc32(bytes);
    const h = Buffer.alloc(30); h.writeUInt32LE(0x04034b50); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x800, 6);
    h.writeUInt16LE(0x21, 12); // ZIP DOS date: 1980-01-01 (zero is invalid).
    h.writeUInt16LE(8, 8); h.writeUInt32LE(crc, 14); h.writeUInt32LE(data.length, 18); h.writeUInt32LE(bytes.length, 22); h.writeUInt16LE(filename.length, 26);
    local.push(h, filename, data);
    const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x800, 8);
    c.writeUInt16LE(0x21, 14);
    c.writeUInt16LE(8, 10); c.writeUInt32LE(crc, 16); c.writeUInt32LE(data.length, 20); c.writeUInt32LE(bytes.length, 24); c.writeUInt16LE(filename.length, 28); c.writeUInt32LE(offset, 42);
    central.push(c, filename); offset += h.length + filename.length + data.length;
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}
// Formats the upload layer accepts but Word's import converters do not embed
// reliably. They are transcoded to a single PNG frame before packing.
const BMP_DIB_SIZES = new Set([12, 16, 40, 52, 56, 64, 108, 124]);
function nativeImageType(bytes) {
  if (bytes.length >= 24 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    return { ext: 'png', mime: 'image/png', width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }
  if (bytes.length >= 4 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) {
    let width = 0, height = 0, offset = 2;
    while (offset + 8 < bytes.length) {
      if (bytes[offset++] !== 255) break;
      while (bytes[offset] === 255) offset++;
      const marker = bytes[offset++]; if (marker === 217 || marker === 218) break;
      const size = bytes.readUInt16BE(offset); if (size < 2 || offset + size > bytes.length) break;
      if ([192, 193, 194, 195, 197, 198, 199, 201, 202, 203, 205, 206, 207].includes(marker)) {
        height = bytes.readUInt16BE(offset + 3); width = bytes.readUInt16BE(offset + 5); break;
      }
      offset += size;
    }
    if (width && height) return { ext: 'jpg', mime: 'image/jpeg', width, height };
  }
  return null;
}
function convertibleImage(bytes) {
  if (bytes.length < 16) return false;
  const ascii = (start, end) => bytes.toString('latin1', start, Math.min(end, bytes.length));
  if (/^GIF8[79]a$/.test(ascii(0, 6))) return true;
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return true;
  // 'BM' alone is only two bytes: require a known DIB header like the upload
  // validator does, so plain text starting with BM is not treated as a bitmap.
  if (ascii(0, 2) === 'BM' && bytes.length >= 18 && BMP_DIB_SIZES.has(bytes.readUInt32LE(14))) return true;
  if (ascii(4, 8) === 'ftyp' && /(avif|avis)/.test(ascii(8, 64))) return true;
  return false;
}
// Same launch style as the image-identity fingerprint: ffmpeg-static's binary,
// source bytes on stdin, error log level only, hidden window, bounded output.
// -frames:v 1 keeps a single frame of an animated GIF/WebP; ffmpeg's built-in
// BMP decoder needs no extra filter. Nothing is written under data/.
function convertToPng(bytes) {
  try {
    return execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0',
      '-frames:v', '1', '-f', 'image2pipe', '-c:v', 'png', 'pipe:1'],
    { input: bytes, maxBuffer: 64 * MB, timeout: 20000, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  } catch (error) {
    return null;
  }
}
function embeddedImage(bytes, position) {
  const native = nativeImageType(bytes);
  if (native) return { type: native, bytes };
  const png = convertibleImage(bytes) ? convertToPng(bytes) : null;
  const converted = png ? nativeImageType(png) : null;
  if (converted && converted.ext === 'png') return { type: converted, bytes: png };
  // Name the position and the fix; never leak a path or an English system error.
  throw new Error('第 ' + position + ' 张图片转换失败，请改用 PNG/JPG 图片或删除该图片后重试');
}
function buildArticleDocx(content, adapted = content) {
  const images = Array.isArray(content.images) ? content.images : [];
  const blocks = content.articleBlocks == null
    ? [{ type: 'text', text: String(content.desc || '') }, ...images.map((_, imageIndex) => ({ type: 'image', imageIndex }))]
    : content.articleBlocks;
  const plan = prepareArticleBlocks(blocks, images, content.desc, adapted.desc);
  if (!plan.ok) throw new Error(plan.detail);
  const media = images.map((image, i) => {
    if (!image || typeof image.path !== 'string') throw new Error('文章配图缺少本地文件');
    const stat = fs.statSync(image.path);
    if (!stat.isFile() || stat.size > 10 * MB) throw new Error('文章配图不存在或超过单张 10MB');
    const bytes = fs.readFileSync(image.path), embedded = embeddedImage(bytes, i + 1);
    return { ...embedded.type, bytes: embedded.bytes, name: 'image-' + (i + 1) + '.' + embedded.type.ext };
  });
  if (media.reduce((n, image) => n + image.bytes.length, 0) > 24 * MB) throw new Error('Word 内嵌图片总量过大，请压缩后重新导入');
  const formatting = []; let position = 0;
  const run = (text, flags = 0) => {
    const length = compact(text).length;
    if (length && flags) formatting.push({ start: position, end: position + length, flags });
    position += length;
    const properties = (flags & 1 ? '<w:b/>' : '') + (flags & 2 ? '<w:u w:val="single"/>' : '') +
      (flags & 4 ? '<w:i/>' : '') + (flags & 8 ? '<w:strike/>' : '');
    return '<w:r>' + (properties ? '<w:rPr>' + properties + '</w:rPr>' : '') + '<w:t xml:space="preserve">' + escape(text) + '</w:t></w:r>';
  };
  const paragraph = (runs, alignment) => '<w:p>' + (alignment ? '<w:pPr><w:jc w:val="' + alignment + '"/></w:pPr>' : '') + runs + '</w:p>';
  function richParagraphs(html) {
    const document = new DOMParser().parseFromString('<div>' + sanitizeArticleHTML(html) + '</div>', 'text/html');
    const output = []; let parts = [], align = '';
    const flush = () => { if (parts.length) { output.push(paragraph(parts.join(''), align)); parts = []; } };
    function visit(node, flags = 0) {
      if (node.nodeType === 3) { parts.push(run(node.nodeValue, flags)); return; }
      if (node.nodeType !== 1) return;
      const tag = node.tagName.toLowerCase(), style = node.getAttribute('style') || '';
      const block = /^(p|div|h[1-6]|blockquote|li|pre|tr|section|article|main|figure|figcaption)$/.test(tag);
      if (block) flush();
      if (/^(b|strong|h[1-6])$/.test(tag)) flags |= 1;
      if (/^(i|em)$/.test(tag)) flags |= 4;
      if (tag === 'u') flags |= 2;
      if (/^(s|strike|del)$/.test(tag)) flags |= 8;
      if (/font-weight\s*:\s*(bold|[6-9]00)/i.test(style)) flags |= 1;
      if (/font-style\s*:\s*(italic|oblique)/i.test(style)) flags |= 4;
      if (/text-decoration(?:-line)?\s*:[^;]*underline/i.test(style)) flags |= 2;
      if (/text-decoration(?:-line)?\s*:[^;]*line-through/i.test(style)) flags |= 8;
      const previousAlign = align, foundAlign = style.match(/text-align\s*:\s*(left|center|right|justify)/i);
      if (foundAlign) align = foundAlign[1].toLowerCase();
      if (tag === 'br') parts.push('<w:r><w:br/></w:r>');
      else for (let child = node.firstChild; child; child = child.nextSibling) visit(child, flags);
      if (block) flush(); align = previousAlign;
    }
    for (let node = document.documentElement.firstChild; node; node = node.nextSibling) visit(node);
    flush(); return output.join('');
  }
  let pictureId = 0;
  const body = plan.blocks.map(block => {
    if (block.type === 'text') return block.html ? richParagraphs(block.html) : block.text.split('\n').map(text => paragraph(run(text))).join('');
    const image = media[block.imageIndex], scale = Math.min(1, 600 / image.width), cx = Math.max(1, Math.round(image.width * scale * 9525)), cy = Math.max(1, Math.round(image.height * scale * 9525));
    const id = ++pictureId;
    return paragraph('<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="' + cx + '" cy="' + cy + '"/><wp:docPr id="' + id + '" name="Article image ' + id + '" descr="' + escape(images[block.imageIndex].name || image.name) + '"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="' + id + '" name="' + image.name + '"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="image' + block.imageIndex + '"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="' + cx + '" cy="' + cy + '"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>');
  }).join('');
  const types = [...new Map(media.map(image => [image.ext, image.mime])).entries()].map(([ext, mime]) => '<Default Extension="' + ext + '" ContentType="' + mime + '"/>').join('');
  // Server-side Office converters commonly assume the default style/settings
  // parts exist, even though a minimal DOCX can omit them.
  const styleTypes = ['styles', 'settings', 'fontTable'].map(name => '<Override PartName="/word/' + name + '.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.' + name + '+xml"/>').join('');
  const styleRels = ['styles', 'settings', 'fontTable'].map(name => '<Relationship Id="' + name + '" Type="' + R + '/' + name + '" Target="' + name + '.xml"/>').join('');
  const entries = [
    ['[Content_Types].xml', XML + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>' + types + styleTypes + '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/><Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'],
    ['_rels/.rels', XML + '<Relationships xmlns="' + PKG + '"><Relationship Id="document" Type="' + R + '/officeDocument" Target="word/document.xml"/><Relationship Id="core" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/><Relationship Id="app" Type="' + R + '/extended-properties" Target="docProps/app.xml"/></Relationships>'],
    ['docProps/core.xml', XML + '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>' + escape(adapted.title || '') + '</dc:title><dc:creator>AccountHub</dc:creator></cp:coreProperties>'],
    ['docProps/app.xml', XML + '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>AccountHub</Application></Properties>'],
    ['word/styles.xml', XML + '<w:styles xmlns:w="' + W + '"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="宋体"/><w:sz w:val="24"/><w:lang w:val="en-US" w:eastAsia="zh-CN"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr/></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style><w:style w:type="character" w:default="1" w:styleId="DefaultParagraphFont"><w:name w:val="Default Paragraph Font"/></w:style></w:styles>'],
    ['word/settings.xml', XML + '<w:settings xmlns:w="' + W + '"><w:compat/><w:defaultTabStop w:val="720"/></w:settings>'],
    ['word/fontTable.xml', XML + '<w:fonts xmlns:w="' + W + '"><w:font w:name="Calibri"/><w:font w:name="宋体"/></w:fonts>'],
    ['word/document.xml', XML + '<w:document xmlns:w="' + W + '" xmlns:r="' + R + '" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><w:body>' + body + '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body></w:document>'],
    ['word/_rels/document.xml.rels', XML + '<Relationships xmlns="' + PKG + '">' + styleRels + media.map((image, i) => '<Relationship Id="image' + i + '" Type="' + R + '/image" Target="media/' + image.name + '"/>').join('') + '</Relationships>'],
    ...media.map(image => ['word/media/' + image.name, image.bytes]),
  ];
  const buffer = zip(entries);
  if (buffer.length > 25 * MB) throw new Error('生成 Word 超过 25MB，请压缩文章配图');
  const filename = String(adapted.title || '文章').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 100) + '.docx';
  return { buffer, name: path.basename(filename), mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    layout: { ...plan.layout, formatting }, blocks: plan.blocks };
}
module.exports = { buildArticleDocx };
