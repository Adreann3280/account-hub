'use strict';
// Buffer-only importer. It never opens Office, runs embedded objects or fetches
// document relationships. Call in a bounded worker when handling HTTP uploads.
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const yauzl = require('yauzl');
const mammoth = require('mammoth');
const sanitizeHtml = require('sanitize-html');
const { DOMParser } = require('@xmldom/xmldom');
const { ARTICLE_HTML_OPTIONS } = require('./article-format');

const MB = 1024 * 1024;
const LIMIT = { input: 100 * MB, expanded: 160 * MB, entries: 2000, xml: 8 * MB,
  image: 10 * MB, imageTotal: 100 * MB, images: 20, text: 2 * MB };

function problem(code, message, status = 422) {
  return Object.assign(new Error(message), { code, status });
}

const CRC_TABLE = Array.from({ length: 256 }, (_, value) => {
  let crc = value;
  for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  return crc >>> 0;
});
function crcUpdate(crc, buffer) {
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 255] ^ (crc >>> 8);
  return crc >>> 0;
}

function xmlText(buffer) {
  if (buffer[0] === 0xff && buffer[1] === 0xfe) return buffer.subarray(2).toString('utf16le');
  if (buffer[0] === 0xfe && buffer[1] === 0xff) {
    if ((buffer.length - 2) % 2) throw problem('WORD_XML_INVALID', 'Word XML 编码无效');
    return Buffer.from(buffer.subarray(2)).swap16().toString('utf16le');
  }
  if (buffer[0] === 60 && buffer[1] === 0) return buffer.toString('utf16le');
  if (buffer[0] === 0 && buffer[1] === 60) {
    if (buffer.length % 2) throw problem('WORD_XML_INVALID', 'Word XML 编码无效');
    return Buffer.from(buffer).swap16().toString('utf16le');
  }
  const text = buffer.toString('utf8');
  if (text.includes('\0')) throw problem('WORD_XML_INVALID', '不支持此 Word XML 编码，请另存为标准 DOCX');
  return text;
}

function inspectAlternateImages(text) {
  if (!text.includes('AlternateContent')) return;
  let invalid = false;
  const document = new DOMParser({ errorHandler: {
    warning() {}, error() { invalid = true; }, fatalError() { invalid = true; },
  } }).parseFromString(text, 'application/xml');
  if (invalid || !document.documentElement) throw problem('WORD_XML_INVALID', 'Word 图文结构损坏，请重新另存为标准 DOCX');
  const compatibility = 'http://schemas.openxmlformats.org/markup-compatibility/2006';
  const drawing = new Set(['http://schemas.openxmlformats.org/drawingml/2006/main', 'http://purl.oclc.org/ooxml/drawingml/main']);
  function countPictures(node, depth = 0) {
    if (depth > 256) throw problem('WORD_XML_LIMIT', 'Word 图文结构嵌套过深，请拆分后重新导入', 413);
    if (node.nodeType !== 1) return 0;
    if (node.namespaceURI === compatibility && node.localName === 'AlternateContent') {
      let selected = 0, choices = 0;
      for (let child = node.firstChild; child; child = child.nextSibling) {
        if (child.nodeType !== 1 || child.namespaceURI !== compatibility) continue;
        if (child.localName === 'Fallback') selected += countPictures(child, depth + 1);
        if (child.localName === 'Choice') choices = Math.max(choices, countPictures(child, depth + 1));
      }
      // Mammoth selects Fallback, even when it is absent. Do not accept a
      // text-only result after it silently discards a Choice-only picture.
      if (choices > selected) throw problem('WORD_IMAGE_UNSUPPORTED', 'Word 含缺少兼容图片的绘图内容，不能完整识别；请将该图片另存为 PNG/JPEG 后重新插入文档再上传');
      return selected;
    }
    if (drawing.has(node.namespaceURI) && node.localName === 'blip' ||
        node.namespaceURI === 'urn:schemas-microsoft-com:vml' && node.localName === 'imagedata') return 1;
    let total = 0;
    for (let child = node.firstChild; child; child = child.nextSibling) total += countPictures(child, depth + 1);
    return total;
  }
  countPictures(document.documentElement);
}

async function inspectPackage(buffer) {
  const zip = await new Promise((resolve, reject) => yauzl.fromBuffer(buffer,
    { lazyEntries: true, strictFileNames: true, validateEntrySizes: true }, (error, value) => error ? reject(error) : resolve(value)));
  const names = new Set();
  const layoutParts = {};
  let entries = 0, declared = 0, expanded = 0, mediaCount = 0, mediaTotal = 0;
  try {
    await new Promise((resolve, reject) => {
      let finished = false;
      const fail = error => {
        if (finished) return;
        finished = true; zip.close(); reject(error);
      };
      zip.once('error', fail);
      zip.on('entry', entry => {
        (async () => {
          if (++entries > LIMIT.entries) throw problem('WORD_ZIP_LIMIT', 'Word 文件包含过多项目，最多支持 2000 项', 413);
          const name = entry.fileName, lower = name.toLowerCase();
          if (Buffer.byteLength(name) > 512 || /[\\:\0]/.test(name) || name.startsWith('/') || name.split('/').some(part => part === '..' || part === '.')) {
            throw problem('WORD_ZIP_PATH', 'Word 文件包含不安全的内部路径');
          }
          if (names.has(lower)) throw problem('WORD_ZIP_DUPLICATE', 'Word 文件包含重复的内部项目');
          names.add(lower);
          if (entry.generalPurposeBitFlag & 1) throw problem('WORD_ENCRYPTED', '不支持加密 Word 文件，请取消密码后另存为 DOCX');
          if (![0, 8].includes(entry.compressionMethod)) throw problem('WORD_ZIP_METHOD', 'Word 文件采用了不支持的压缩格式');
          if (/(?:^|\/)vbaproject(?:signature)?\.bin$|(?:^|\/)(?:embeddings|activex)\//i.test(name)) {
            throw problem('WORD_ACTIVE_CONTENT', '不支持包含宏、ActiveX 或嵌入对象的 Word 文件，请另存为仅含文字和图片的 DOCX');
          }
          if (!Number.isSafeInteger(entry.uncompressedSize) || entry.uncompressedSize < 0) throw problem('WORD_ZIP_INVALID', 'Word 压缩项目大小无效');
          declared += entry.uncompressedSize;
          if (declared > LIMIT.expanded) throw problem('WORD_ZIP_LIMIT', 'Word 解压后的内容超过 160MB', 413);
          const isXml = /\.(?:xml|rels)$/i.test(name);
          const isMedia = /^word\/media\//i.test(name) && !name.endsWith('/');
          const partLimit = isXml ? LIMIT.xml : LIMIT.image;
          if (entry.uncompressedSize > partLimit) throw problem('WORD_PART_LIMIT', isXml ? 'Word XML 项目超过 8MB' : 'Word 内部单个文件超过 10MB', 413);
          if (isMedia) {
            if (++mediaCount > LIMIT.images) throw problem('WORD_IMAGE_LIMIT', 'Word 最多支持 20 张内嵌图片', 413);
            mediaTotal += entry.uncompressedSize;
            if (mediaTotal > LIMIT.imageTotal) throw problem('WORD_IMAGE_BYTES', 'Word 内嵌图片总大小超过 100MB', 413);
          }
          if (name.endsWith('/')) {
            if (entry.uncompressedSize) throw problem('WORD_ZIP_INVALID', 'Word 目录项目包含异常数据');
            return;
          }
          const stream = await new Promise((yes, no) => zip.openReadStream(entry, (error, value) => error ? no(error) : yes(value)));
          const chunks = []; let bytes = 0, crc = 0xffffffff;
          for await (const chunk of stream) {
            bytes += chunk.length; expanded += chunk.length;
            if (bytes > partLimit || expanded > LIMIT.expanded) throw problem('WORD_ZIP_LIMIT', 'Word 解压内容超出允许大小', 413);
            crc = crcUpdate(crc, chunk);
            if (isXml) chunks.push(chunk);
          }
          if (bytes !== entry.uncompressedSize || ((crc ^ 0xffffffff) >>> 0) !== entry.crc32) throw problem('WORD_ZIP_INVALID', 'Word 压缩内容不完整或校验失败');
          if (isXml) {
            const text = xmlText(Buffer.concat(chunks));
            if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(text)) throw problem('WORD_XML_ENTITIES', 'Word 文件含不支持的 XML 实体或外部声明');
            if (/\[content_types\]\.xml$/i.test(name) && /macroEnabled|vbaProject|activeX|oleObject/i.test(text)) {
              throw problem('WORD_ACTIVE_CONTENT', '不支持包含宏或嵌入对象的 Word 文件');
            }
            if (/^word\/.*\.xml$/i.test(name) && /<(?:[\w.-]+:)?(?:object|OLEObject|altChunk)\b/i.test(text)) {
              throw problem('WORD_ACTIVE_CONTENT', '不支持 Word 嵌入对象或外部内容块，请先转换为普通段落和图片');
            }
            if (lower === 'word/document.xml') inspectAlternateImages(text);
            if (lower === 'word/document.xml' || lower === 'word/styles.xml') layoutParts[lower] = { name, text };
          }
        })().then(() => { if (!finished) zip.readEntry(); }).catch(fail);
      });
      zip.once('end', () => {
        if (finished) return;
        finished = true;
        if (!names.has('[content_types].xml') || !names.has('word/document.xml')) reject(problem('WORD_DOCX_INVALID', '文件不是有效的 DOCX 文档'));
        else resolve();
      });
      zip.readEntry();
    });
  } finally { zip.close(); }
  return layoutParts;
}

// Mammoth exposes w:firstLine on paragraphs, but discards firstLineChars
// and inherited indentation. Resolve these from the already-validated XML.
async function resolveWordIndents(buffer, parts) {
  const { name, text } = parts['word/document.xml'];
  const stylesText = parts['word/styles.xml']?.text || '';
  if (!/\b(?:firstLine|firstLineChars)\s*=/.test(text + stylesText)) return buffer;
  const parser = new DOMParser();
  const document = parser.parseFromString(text, 'application/xml');
  const namespace = document.documentElement.namespaceURI;
  const styles = stylesText ? parser.parseFromString(stylesText, 'application/xml').documentElement : null;
  const child = (node, tag) => Array.from(node?.childNodes || [])
    .find(element => element.namespaceURI === namespace && element.localName === tag);
  const attr = (node, key) => node?.getAttributeNS(namespace, key) || '';
  function indent(properties) {
    const element = child(properties, 'ind');
    const chars = attr(element, 'firstLineChars'), twips = attr(element, 'firstLine');
    if (Number(attr(element, 'hangingChars')) > 0 || Number(attr(element, 'hanging')) > 0) return '0';
    if (/^[+-]?\d+$/.test(chars)) return Number(chars) / 100 + 'em';
    return /^[+-]?\d+$/.test(twips) ? twips : undefined;
  }
  const defaults = indent(child(child(child(styles, 'docDefaults'), 'pPrDefault'), 'pPr'));
  const definitions = new Map(Array.from(styles?.childNodes || []).filter(node => node.localName === 'style' && attr(node, 'type') === 'paragraph')
    .map(node => [attr(node, 'styleId'), node]));
  const defaultStyle = Array.from(definitions).find(([, node]) => /^(1|true|on)$/.test(attr(node, 'default')))?.[0];
  const values = new Map();
  function inherited(styleId) {
    const seen = new Set();
    let value;
    while (definitions.has(styleId) && !seen.has(styleId)) {
      if (values.has(styleId)) { value = values.get(styleId); break; }
      seen.add(styleId);
      const style = definitions.get(styleId);
      value = indent(child(style, 'pPr'));
      if (value !== undefined) break;
      styleId = attr(child(style, 'basedOn'), 'val');
    }
    value ??= defaults;
    for (const id of seen) values.set(id, value);
    return value;
  }
  let changed = false;
  for (const paragraph of Array.from(document.getElementsByTagNameNS(namespace, 'p'))) {
    let properties = child(paragraph, 'pPr');
    const styleId = attr(child(properties, 'pStyle'), 'val') || defaultStyle;
    const value = indent(properties) ?? inherited(styleId);
    let element = child(properties, 'ind');
    if (value === undefined || value === attr(element, 'firstLine') || (!element && !parseFloat(value))) continue;
    if (!properties) {
      properties = document.createElementNS(namespace, 'w:pPr');
      paragraph.insertBefore(properties, paragraph.firstChild);
    }
    if (!element) {
      element = document.createElementNS(namespace, 'w:ind');
      properties.appendChild(element);
    }
    element.setAttributeNS(namespace, 'w:firstLine', value);
    changed = true;
  }
  if (!changed) return buffer;
  const zip = await require('mammoth/lib/zipfile').openArrayBuffer(buffer);
  zip.write(name, document.toString().replace(/^<\?xml[^?]*\?>/, ''));
  return Buffer.from(await zip.toArrayBuffer());
}

function imageMime(buffer) {
  const ascii = (start, end) => buffer.toString('ascii', start, end);
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255) return 'image/jpeg';
  if (['GIF87a', 'GIF89a'].includes(ascii(0, 6))) return 'image/gif';
  if (ascii(0, 2) === 'BM') return 'image/bmp';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  if (ascii(4, 8) === 'ftyp' && /avif|avis/.test(ascii(8, 64))) return 'image/avif';
  return null;
}

function validateRaster(buffer, mime) {
  const invalid = () => { throw problem('WORD_IMAGE_INVALID', 'Word 内嵌图片损坏或结构不完整，请替换图片后重新上传'); };
  const dimensions = (width, height) => {
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) invalid();
    if (width > 32768 || height > 32768 || width * height > 100000000) throw problem('WORD_IMAGE_DIMENSIONS', 'Word 内嵌图片像素过大，请先缩小后重新上传', 413);
  };
  if (mime === 'image/png') {
    let offset = 8, header = false, data = 0, end = false, palette = false, color;
    const depths = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
    while (offset + 12 <= buffer.length) {
      const size = buffer.readUInt32BE(offset), name = buffer.toString('ascii', offset + 4, offset + 8);
      if (size > buffer.length - offset - 12 || !/^[a-zA-Z]{4}$/.test(name)) invalid();
      const limit = offset + 8 + size;
      const crc = (crcUpdate(0xffffffff, buffer.subarray(offset + 4, limit)) ^ 0xffffffff) >>> 0;
      if (crc !== buffer.readUInt32BE(limit)) invalid();
      if (!header && name !== 'IHDR') invalid();
      if (name === 'IHDR') {
        if (header || size !== 13) invalid();
        dimensions(buffer.readUInt32BE(offset + 8), buffer.readUInt32BE(offset + 12));
        color = buffer[offset + 17];
        if (!depths[color]?.includes(buffer[offset + 16]) || buffer[offset + 18] !== 0 || buffer[offset + 19] !== 0 || buffer[offset + 20] > 1) invalid();
        header = true;
      } else if (name === 'PLTE') {
        if (palette || data || size < 3 || size > 768 || size % 3) invalid();
        palette = true;
      } else if (name === 'IDAT') {
        if (color === 3 && !palette) invalid();
        data += size;
      } else if (name === 'IEND') {
        if (size !== 0 || !data) invalid();
        end = true; break;
      } else if (name[0] === name[0].toUpperCase()) invalid();
      offset = limit + 4;
    }
    if (!header || !data || !end) invalid();
  } else if (mime === 'image/jpeg') {
    let offset = 2, frame = false, scan = false, entropy = false, end = false;
    while (offset < buffer.length) {
      if (buffer[offset++] !== 255) invalid();
      while (buffer[offset] === 255) offset++;
      if (offset >= buffer.length) invalid();
      const marker = buffer[offset++];
      if (marker === 0xd9) { end = true; break; }
      if (marker === 0 || marker === 0xd8 || marker >= 0xd0 && marker <= 0xd7) invalid();
      if (marker === 1) continue;
      if (offset + 2 > buffer.length) invalid();
      const size = buffer.readUInt16BE(offset);
      if (size < 2 || size > buffer.length - offset) invalid();
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        if (size < 11 || !buffer[offset + 7] || size !== 8 + buffer[offset + 7] * 3) invalid();
        dimensions(buffer.readUInt16BE(offset + 5), buffer.readUInt16BE(offset + 3));
        frame = true;
      }
      if (marker === 0xda) {
        if (!frame || size < 8 || !buffer[offset + 2] || size !== 6 + buffer[offset + 2] * 2) invalid();
        scan = true; offset += size;
        while (offset < buffer.length) {
          if (buffer[offset] !== 255) { entropy = true; offset++; continue; }
          let next = offset + 1;
          while (buffer[next] === 255) next++;
          if (next >= buffer.length) invalid();
          if (buffer[next] === 0 || buffer[next] >= 0xd0 && buffer[next] <= 0xd7) { entropy = true; offset = next + 1; continue; }
          break;
        }
      } else offset += size;
    }
    if (!frame || !scan || !entropy || !end) invalid();
  } else if (mime === 'image/gif') {
    if (buffer.length < 14 || buffer.indexOf(0x2c, 13) < 0 || buffer.lastIndexOf(0x3b) < 13) invalid();
    dimensions(buffer.readUInt16LE(6), buffer.readUInt16LE(8));
  } else if (mime === 'image/bmp') {
    if (buffer.length < 26 || buffer.readUInt32LE(2) > buffer.length || buffer.readUInt32LE(10) >= buffer.length) invalid();
    const header = buffer.readUInt32LE(14);
    if (header === 12) dimensions(buffer.readUInt16LE(18), buffer.readUInt16LE(20));
    else {
      if (header < 40 || header > buffer.length - 14 || buffer.length < 54) invalid();
      dimensions(buffer.readInt32LE(18), Math.abs(buffer.readInt32LE(22)));
    }
  } else if (mime === 'image/webp') {
    if (buffer.length < 20 || buffer.readUInt32LE(4) + 8 > buffer.length) invalid();
    let offset = 12, image = false;
    while (offset + 8 <= buffer.readUInt32LE(4) + 8) {
      const size = buffer.readUInt32LE(offset + 4), name = buffer.toString('ascii', offset, offset + 4);
      if (size > buffer.readUInt32LE(4) + 8 - offset - 8) invalid();
      if (['VP8 ', 'VP8L', 'ANMF'].includes(name) && size >= 5) image = true;
      offset += 8 + size + size % 2;
    }
    if (!image) invalid();
  } else if (mime === 'image/avif' && buffer.length < 24) invalid();
  // These are bounded structural checks, not a complete pixel decoder. The
  // client also calls Image.decode() before committing imported pictures.
}

async function importWord(input, { filename = 'document.docx' } = {}) {
  if (!Buffer.isBuffer(input) || !input.length) throw problem('WORD_INPUT_INVALID', '请选择非空 Word 文件', 400);
  if (input.length > LIMIT.input) throw problem('WORD_INPUT_LIMIT', 'Word 文件不能超过 100MB', 413);
  const extension = path.extname(String(filename)).toLowerCase();
  if (extension === '.doc') throw problem('WORD_LEGACY_UNSUPPORTED', '旧版 .doc 暂不能安全识别，请在 Word 或 WPS 中另存为 .docx 后上传', 415);
  if (extension !== '.docx') throw problem('WORD_FORMAT_UNSUPPORTED', '只支持 .docx 文件，请将 Word 文件另存为 DOCX 后上传', 415);
  let buffer = Buffer.from(input);
  try { buffer = await resolveWordIndents(buffer, await inspectPackage(buffer)); }
  catch (error) {
    if (error.status) throw error;
    throw problem('WORD_DOCX_INVALID', 'DOCX 文件损坏、压缩格式无效或内部路径不安全，请重新另存后上传');
  }

  const sources = new Set();
  const indentStyles = [];
  const indentMarker = 'ah-indent-' + randomUUID() + '-';
  let imageCount = 0, imageBytes = 0, imageError = null;
  let converted;
  try {
    converted = await mammoth.convertToHtml({ buffer }, {
      externalFileAccess: false, includeEmbeddedStyleMap: false,
      styleMap: ["p[style-name='Title'] => h1:fresh", "p[style-name='标题'] => h1:fresh", 'u => u'],
      transformDocument: mammoth.transforms.paragraph(paragraph => {
        const value = String(paragraph.indent.firstLine || '');
        if (!/^[+-]?\d+(?:\.\d+)?(?:em)?$/.test(value) || parseFloat(value) <= 0 ||
            !mammoth.transforms.getDescendantsOfType(paragraph, 'text').some(node => node.value.trim())) return paragraph;
        const indent = value.endsWith('em') ? value : Number(value) / 20 + 'pt';
        const marker = indentMarker + indentStyles.push(indent) + '-end';
        return { ...paragraph, children: [{ type: 'text', value: marker }, ...paragraph.children] };
      }),
      convertImage: mammoth.images.imgElement(async image => {
        try {
          if (++imageCount > LIMIT.images) throw problem('WORD_IMAGE_LIMIT', 'Word 正文最多支持 20 张图片', 413);
          const bytes = await image.readAsBuffer();
          if (bytes.length > LIMIT.image || (imageBytes += bytes.length) > LIMIT.imageTotal) throw problem('WORD_IMAGE_BYTES', 'Word 图片超出单张 10MB 或总计 100MB 限制', 413);
          const mime = imageMime(bytes);
          if (!mime) throw problem('WORD_IMAGE_UNSUPPORTED', 'Word 包含不能识别的图片（如 SVG、EMF、WMF 或 TIFF），请转为 PNG/JPEG 后重新上传');
          validateRaster(bytes, mime);
          const src = 'data:' + mime + ';base64,' + bytes.toString('base64'); sources.add(src);
          return { src, alt: String(image.altText || '').slice(0, 500) };
        } catch (error) {
          imageError ||= error.status ? error : problem('WORD_IMAGE_MISSING', 'Word 图片缺失、损坏或引用外部资源，未读取外部文件；请将图片内嵌后重新上传');
          throw imageError;
        }
      }),
    });
  } catch (error) {
    if (imageError) throw imageError;
    throw problem('WORD_PARSE_FAILED', '无法识别此 DOCX，请重新另存为标准 DOCX 后上传');
  }
  // Mammoth recovers some image failures by omitting the image. Do not turn that
  // behaviour into an apparently successful import with missing media.
  if (imageError) throw imageError;
  const messages = (converted.messages || []).map(message => ({ type: message.type || 'warning', message: String(message.message || '').slice(0, 1000) }));
  if (messages.some(message => message.type === 'error' || /(?:could not find image|imagedata.*ignored|blip|could not read external image)/i.test(message.message))) {
    throw problem('WORD_IMAGE_MISSING', 'Word 包含无法读取的图片或外部图片引用，请将图片内嵌后重新上传');
  }
  let textBytes = 0, retainedImages = 0;
  const escapes = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" };
  const marked = new RegExp('(<(?:p|h[1-6]|li)\\b[^>]*>)?' + indentMarker + '(\\d+)-end', 'gi');
  const formatted = indentStyles.length ? converted.value.replace(marked, (_, tag, number) => tag
    ? tag.slice(0, -1) + ' style="text-indent:' + indentStyles[Number(number) - 1] + '">' : '') : converted.value;
  const html = sanitizeHtml(formatted, {
    ...ARTICLE_HTML_OPTIONS,
    allowedTags: ARTICLE_HTML_OPTIONS.allowedTags.concat('img'),
    allowedAttributes: { ...ARTICLE_HTML_OPTIONS.allowedAttributes, img: ['src', 'alt'] },
    allowedSchemesByTag: { img: ['data'] },
    exclusiveFilter(frame) {
      if (frame.tag !== 'img') return false;
      if (!sources.has(frame.attribs.src)) return true;
      retainedImages++; return false;
    },
    textFilter(text) {
      textBytes += Buffer.byteLength(text.replace(/&(?:amp|lt|gt|quot|#39);/g, value => escapes[value]));
      if (textBytes > LIMIT.text) throw problem('WORD_TEXT_LIMIT', 'Word 文字内容不能超过 2MB', 413);
      return text;
    },
  });
  if (retainedImages !== imageCount) throw problem('WORD_IMAGE_MISSING', 'Word 图片未能完整转换，请改为 PNG/JPEG 内嵌图片后上传');
  if (!textBytes && !retainedImages) throw problem('WORD_EMPTY', 'Word 中没有可识别的文字或图片');
  return { html, messages };
}

module.exports = { importWord };
