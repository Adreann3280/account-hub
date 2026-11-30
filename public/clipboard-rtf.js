(function (root) {
  'use strict';
  const MB = 1024 * 1024;
  const MAX_RTF = 100 * MB, MAX_IMAGE = 10 * MB, MAX_IMAGES = 20;
  const IGNORED = new Set(['object', 'objdata', 'fonttbl', 'colortbl', 'stylesheet', 'info', 'datastore', 'fldinst']);
  const UNSUPPORTED = new Set(['emfblip', 'wmetafile', 'macpict', 'dibitmap', 'wbitmap']);
  const whitespace = code => code === 32 || code === 9 || code === 10 || code === 13 || code === 12;
  const alpha = code => code >= 65 && code <= 90 || code >= 97 && code <= 122;
  const digit = code => code >= 48 && code <= 57;
  function hex(code) {
    if (code >= 48 && code <= 57) return code - 48;
    if (code >= 65 && code <= 70) return code - 55;
    if (code >= 97 && code <= 102) return code - 87;
    return -1;
  }
  function fail(message) { throw new Error('剪贴板 RTF：' + message); }

  // Bound UTF-8 input bytes without allocating another full-sized encoded copy.
  function checkSize(rtf) {
    if (rtf.length > MAX_RTF) fail('内容超过 100MB，请拆分内容或改为拖入 DOCX 文件');
    let bytes = 0;
    for (let i = 0; i < rtf.length; i++) {
      const code = rtf.charCodeAt(i);
      if (code < 128) bytes++;
      else if (code < 2048) bytes += 2;
      else if (code >= 0xd800 && code <= 0xdbff && rtf.charCodeAt(i + 1) >= 0xdc00 && rtf.charCodeAt(i + 1) <= 0xdfff) { bytes += 4; i++; }
      else bytes += 3;
      if (bytes > MAX_RTF) fail('内容超过 100MB，请拆分内容或改为拖入 DOCX 文件');
    }
  }

  function pictureFile(picture, rtf, index) {
    if (!picture.format || picture.format === 'unsupported') return null;
    if (!picture.hexCount || picture.hexCount % 2) fail('图片十六进制数据为空或不完整，请重新复制或拖入 DOCX');
    const bytes = new Uint8Array(picture.hexCount / 2);
    let offset = 0, high = -1;
    for (const [start, end] of picture.ranges) {
      for (let i = start; i < end; i++) {
        const value = hex(rtf.charCodeAt(i));
        if (value < 0) continue; // Only previously validated whitespace remains.
        if (high < 0) high = value;
        else { bytes[offset++] = high * 16 + value; high = -1; }
      }
    }
    if (picture.format === 'png') {
      const magic = [137, 80, 78, 71, 13, 10, 26, 10];
      if (bytes.length < 24 || magic.some((value, i) => bytes[i] !== value) ||
          bytes[8] !== 0 || bytes[9] !== 0 || bytes[10] !== 0 || bytes[11] !== 13 ||
          String.fromCharCode(...bytes.subarray(12, 16)) !== 'IHDR') fail('PNG 图片损坏或格式不符');
      const number = start => bytes[start] * 16777216 + bytes[start + 1] * 65536 + bytes[start + 2] * 256 + bytes[start + 3];
      if (!number(16) || !number(20)) fail('PNG 图片尺寸无效');
    } else if (bytes.length < 5 || bytes[0] !== 255 || bytes[1] !== 216 || bytes[2] !== 255 || bytes[bytes.length - 2] !== 255 || bytes[bytes.length - 1] !== 217) fail('JPEG 图片损坏或格式不符');
    return new root.File([bytes], 'clipboard-rtf-' + index + (picture.format === 'png' ? '.png' : '.jpg'),
      { type: picture.format === 'png' ? 'image/png' : 'image/jpeg' });
  }

  function images(rtf) {
    if (typeof rtf !== 'string') fail('内容格式无效');
    checkSize(rtf);
    if (!rtf.trim()) return [];
    const result = [], stack = [];
    let rootSeen = false, rootClosed = false, groups = 0, i = 0;
    while (i < rtf.length) {
      const code = rtf.charCodeAt(i);
      let current = stack[stack.length - 1];
      if (code === 123) {
        if (rootClosed || !stack.length && rootSeen) fail('包含多个文档分组，无法确定图片对应关系');
        if (++groups > 100000 || stack.length >= 256) fail('分组过多或嵌套过深，请改为拖入 DOCX');
        const state = { parent: current, head: true, starred: false, ignored: !!current?.ignored,
          insidePicture: !!(current?.picture || current?.insidePicture), picture: null, destination: '',
          startOutput: result.length, pendingShape: null };
        stack.push(state); rootSeen = true; i++; continue;
      }
      if (code === 125) {
        if (!current) fail('分组闭合错误');
        if (current.head && !current.parent) fail('缺少 RTF 文档头');
        if (current.picture && !current.ignored) {
          if (current.picture.format && current.picture.format !== 'unsupported' && result.length >= MAX_IMAGES) fail('最多支持 20 张图片');
          const file = pictureFile(current.picture, rtf, result.length + 1);
          if (file) result.push(file);
        }
        if (current.destination === 'shppict' && current.parent && !current.ignored) {
          current.parent.pendingShape = { supported: result.length > current.startOutput };
        }
        stack.pop(); if (!stack.length) rootClosed = true;
        i++; continue;
      }
      if (!current) {
        if (!whitespace(code)) fail('缺少有效的 RTF 文档头或尾部包含异常内容');
        i++; continue;
      }
      if (code === 92) {
        i++;
        if (i >= rtf.length) fail('转义字符不完整');
        const next = rtf.charCodeAt(i);
        if (!alpha(next)) {
          if (next === 42 && current.head) current.starred = true;
          else if (next === 39) {
            if (hex(rtf.charCodeAt(i + 1)) < 0 || hex(rtf.charCodeAt(i + 2)) < 0) fail('字节转义不完整');
            if (current.picture && !current.ignored && current.picture.format !== 'unsupported') fail('图片必须使用完整的十六进制数据，不能混用转义字节');
            i += 2;
          } else if (current.picture && !current.ignored && current.picture.format !== 'unsupported') fail('图片十六进制数据中包含无效转义');
          i++; continue;
        }
        const wordStart = i;
        while (i < rtf.length && alpha(rtf.charCodeAt(i))) i++;
        if (i - wordStart > 64) fail('控制字过长');
        const word = rtf.slice(wordStart, i).toLowerCase();
        const numberStart = i;
        if (rtf.charCodeAt(i) === 45) i++;
        const digitsStart = i;
        while (i < rtf.length && digit(rtf.charCodeAt(i))) i++;
        if (digitsStart > numberStart && i === digitsStart) fail('控制参数不完整');
        if (i - digitsStart > 12) fail('控制参数过长');
        const value = i > digitsStart ? Number(rtf.slice(numberStart, i)) : null;
        if (rtf.charCodeAt(i) === 32) i++;
        if (word === 'bin') fail('暂不支持二进制图片，请重新复制为普通图片或拖入 DOCX');
        const first = current.head; current.head = false;
        if (first) {
          current.destination = word;
          if (!current.parent && (word !== 'rtf' || value === null || value < 1)) fail('缺少有效的 RTF 文档头');
          if (current.parent) {
            if (word === 'nonshppict' && current.parent.pendingShape?.supported) current.ignored = true;
            current.parent.pendingShape = null;
          }
          if (current.starred && !['shppict', 'nonshppict', 'pict'].includes(word)) current.ignored = true;
        } else current.pendingShape = null;
        if (IGNORED.has(word)) current.ignored = true;
        if (current.ignored) continue;
        if (word === 'pict') {
          if (!first || current.insidePicture) fail('图片分组存在嵌套或歧义，请改为拖入 DOCX');
          current.picture = { format: null, hexCount: 0, ranges: [] };
          continue;
        }
        if (current.picture) {
          if (current.picture.hexCount) fail('图片数据中包含意外控制字，请重新复制');
          const format = word === 'pngblip' ? 'png' : word === 'jpegblip' ? 'jpeg' : UNSUPPORTED.has(word) ? 'unsupported' : null;
          if (format) {
            if (current.picture.format && current.picture.format !== format) fail('同一图片包含冲突的格式声明');
            current.picture.format = format;
          }
        }
        continue;
      }
      const start = i;
      while (i < rtf.length && rtf.charCodeAt(i) !== 92 && rtf.charCodeAt(i) !== 123 && rtf.charCodeAt(i) !== 125) i++;
      if (!current.ignored && current.picture && current.picture.format !== 'unsupported') {
        for (let j = start; j < i; j++) {
          const value = rtf.charCodeAt(j);
          if (whitespace(value)) continue;
          if (hex(value) < 0) fail('图片十六进制数据损坏');
          if (!current.picture.format) fail('图片缺少 PNG/JPEG 格式声明');
          if (++current.picture.hexCount > MAX_IMAGE * 2) fail('单张图片不能超过 10MB');
        }
        current.picture.ranges.push([start, i]);
      } else if (current.head) {
        for (let j = start; j < i; j++) if (!whitespace(rtf.charCodeAt(j))) {
          if (!current.parent) fail('缺少有效的 RTF 文档头');
          current.head = false;
          if (current.starred) current.ignored = true;
          break;
        }
      }
      if (current.pendingShape && /\S/.test(rtf.slice(start, i))) current.pendingShape = null;
    }
    if (stack.length || !rootClosed) fail('分组未正确闭合，请重新复制或拖入 DOCX');
    return result;
  }

  root.ClipboardRtf = Object.freeze({ images });
})(typeof window !== 'undefined' ? window : globalThis);
