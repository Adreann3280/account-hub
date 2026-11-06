'use strict';
(function () {
  const MARKER = /【图片\s+(\d+)】/g;
  const marker = id => '【图片 ' + id + '】';
  const MAX_CLIPBOARD = 25 * 1024 * 1024;
  const MAX_WORD_HTML = 80 * 1024 * 1024;
  const imageFile = file => /^image\/(?:png|jpe?g|gif|webp|bmp|avif)$/i.test(file.type || '') || /\.(?:png|jpe?g|gif|webp|bmp|avif)$/i.test(file.name || '');
  const textOf = blocks => blocks.filter(block => block.type === 'text').map(block => block.text).join('');
  function addText(blocks, text) {
    if (!text) return;
    const last = blocks[blocks.length - 1];
    if (last?.type === 'text') last.text += text;
    else blocks.push({ type: 'text', text });
  }
  function markedText(blocks) {
    return (blocks || []).map(block => block.type === 'text' ? block.text || '' : block.type === 'image' ? marker(block.imageIndex + 1) : '').join('');
  }
  function blocksFromText(text, imageCount) {
    const blocks = [], used = new Set();
    let position = 0;
    for (const match of String(text).matchAll(MARKER)) {
      addText(blocks, text.slice(position, match.index));
      const index = Number(match[1]) - 1;
      if (index < 0 || index >= imageCount) throw new Error('图片标记没有对应图片，请重新选择图片或重新载入这篇文章。');
      if (used.has(index)) throw new Error('同一张图片标记重复，请移除重复标记；需要重复插图时请在一键分发重新粘贴图片。');
      used.add(index); blocks.push({ type: 'image', imageIndex: index });
      position = match.index + match[0].length;
    }
    addText(blocks, text.slice(position));
    // Removing a position marker does not silently delete an attached image.
    for (let index = 0; index < imageCount; index++) if (!used.has(index)) blocks.push({ type: 'image', imageIndex: index });
    return { blocks, text: textOf(blocks) };
  }
  function basename(value) {
    try { return decodeURIComponent(String(value).split(/[\\/]/).pop().split(/[?#]/)[0]).toLowerCase(); }
    catch (_) { return ''; }
  }
  async function dataFile(src, number) {
    if (!/^data:image\/(?:png|jpe?g|gif|webp|bmp|avif)(?:;|,)/i.test(src)) throw new Error('粘贴内容含不支持的图片格式，请改用 PNG、JPG 或 WebP。');
    if (src.length > 90 * 1024 * 1024) throw new Error('粘贴图片过大，请先压缩图片后重试。');
    const response = await fetch(src), blob = await response.blob();
    const ext = blob.type.split('/')[1].replace('jpeg', 'jpg') || 'png';
    return new File([blob], 'article-image-' + number + '.' + ext, { type: blob.type });
  }
  async function validatePictures(images) {
    for (const file of images) {
      const url = URL.createObjectURL(file), image = new Image(); let timer;
      try {
        image.src = url;
        await Promise.race([image.decode(), new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('图片加载超时')), 15000);
        })]);
        if (!image.naturalWidth || !image.naturalHeight || image.naturalWidth * image.naturalHeight > 100000000) throw new Error('图片尺寸无效或过大');
      } catch (_) { throw new Error('图片「' + file.name + '」无法解码、已损坏或尺寸过大，请更换图片；原正文已保留。'); }
      finally { clearTimeout(timer); image.src = ''; URL.revokeObjectURL(url); }
    }
  }
  async function fromHTML(html, { files = [], maxHTML = MAX_CLIPBOARD } = {}) {
    const limit = Math.min(MAX_WORD_HTML, Number.isFinite(maxHTML) ? maxHTML : MAX_CLIPBOARD);
    if (String(html).length > limit) throw new Error(limit > MAX_CLIPBOARD ? 'Word识别结果过大，请压缩图片或拆分文档；原正文已保留。' : '粘贴图文超过25MB，请拆分内容或导入.docx，原正文已保留。');
    const doc = new DOMParser().parseFromString(String(html), 'text/html');
    const parts = [];
    const blocks = new Set(['P', 'DIV', 'LI', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'PRE', 'BLOCKQUOTE', 'TR', 'FIGURE', 'FIGCAPTION']);
    const inline = new Set(['SPAN', 'B', 'STRONG', 'I', 'EM', 'U', 'S', 'A', 'CODE', 'SUP', 'SUB', 'FONT', 'UL', 'OL', 'TABLE', 'TBODY', 'THEAD', 'TFOOT', 'TD', 'TH', 'SECTION', 'ARTICLE', 'MAIN', 'BODY', 'PICTURE', 'V:SHAPE', 'V:GROUP']);
    const pushText = text => { if (text) parts.push({ type: 'text', text: text.replace(/\u00a0/g, ' ').replace(/\u0000/g, '') }); };
    const line = () => { const last = parts[parts.length - 1]; if (last && !(last.type === 'text' && last.text.endsWith('\n'))) pushText('\n'); };
    function visit(node) {
      if (node.nodeType === 3) { pushText(node.nodeValue || ''); return; }
      if (node.nodeType !== 1) return;
      const name = node.tagName.toUpperCase();
      if (name === 'IMG' || name === 'V:IMAGEDATA') { parts.push({ type: 'image', src: node.getAttribute('src') || '', name: node.getAttribute('alt') || '' }); return; }
      if (name === 'BR') { pushText('\n'); return; }
      if (!blocks.has(name) && !inline.has(name)) return;
      if (blocks.has(name)) line();
      for (const child of node.childNodes) visit(child);
      if (blocks.has(name)) line();
    }
    visit(doc.body);
    const pictureParts = parts.filter(part => part.type === 'image');
    const external = [...new Set(pictureParts.filter(part => !/^data:/i.test(part.src.trim())).map(part => part.src.trim() || part))];
    if (pictureParts.length > 20) throw new Error('每篇文章最多 20 张图片，请拆分后再导入。');
    const available = Array.from(files).filter(imageFile), used = new Set(), images = [], output = [], messages = [], resolved = new Map();
    for (const part of parts) {
      if (part.type === 'text') { addText(output, part.text); continue; }
      const src = part.src.trim();
      let file;
      if (src && resolved.has(src)) file = resolved.get(src);
      else if (/^data:/i.test(src)) file = await dataFile(src, images.length + 1);
      else {
        let matched = available.findIndex((candidate, i) => !used.has(i) && basename(candidate.name) && basename(candidate.name) === basename(src));
        if (matched < 0 && available.length === external.length) matched = external.indexOf(src || part);
        if (matched >= 0 && !used.has(matched)) { file = available[matched]; used.add(matched); }
        else {
          if (/^file:/i.test(src) || !src) throw new Error('此处图片只有本机文件路径，剪贴板未提供图片数据。浏览器不能读取 file:/// 图片；请将图片文件一起拖入，或将 Word 另存为 .docx 后导入。原正文已保留。');
          let url;
          try { url = new URL(src, location.href); } catch (_) { throw new Error('图片地址无效，原正文已保留，请重新复制图片。'); }
          if (!['http:', 'https:', 'blob:'].includes(url.protocol)) throw new Error('图片地址不受支持，请改为粘贴图片文件或导入 .docx。');
          if (url.origin === location.origin && url.pathname.startsWith('/api/')) throw new Error('接口地址不能作为粘贴图片，请复制图片本身或导入.docx。');
          try {
            const response = await fetch(url.href, { signal: AbortSignal.timeout(15000), credentials: 'omit' });
            if (!response.ok) throw new Error('HTTP ' + response.status);
            const blob = await response.blob();
            if (!/^image\/(?:png|jpe?g|gif|webp|bmp|avif)$/i.test(blob.type)) throw new Error('不是可用的图片文件');
            file = new File([blob], basename(url.pathname) || 'article-image-' + (images.length + 1) + '.png', { type: blob.type });
          } catch (_) { throw new Error('无法读取图文中的图片（可能受跨域或登录限制）。原正文已保留，请改用图片文件或导入 .docx。'); }
        }
      }
      if (src) resolved.set(src, file);
      // A repeated image is a distinct multipart image with its own index.
      images.push(new File([file], file.name, { type: file.type, lastModified: file.lastModified }));
      output.push({ type: 'image', imageIndex: images.length - 1 });
    }
    if (!pictureParts.length) for (const file of available) {
      images.push(file); output.push({ type: 'image', imageIndex: images.length - 1 });
    }
    if (images.length > 20) throw new Error('每篇文章最多 20 张图片，请拆分后再导入。');
    const text = textOf(output);
    if (text.length > 20000) throw new Error('正文超过 20000 字，请拆分后再导入，原正文已保留。');
    await validatePictures(images);
    return { blocks: output, images, text, messages };
  }
  async function fromClipboard(data) {
    let files = Array.from(data.files || []).filter(imageFile);
    const html = data.getData('text/html');
    const rtf = data.getData('text/rtf') || '';
    if (rtf.length > MAX_CLIPBOARD) throw new Error('Word 剪贴板超过 25MB，请改为拖入 .docx，原正文已保留。');
    const hasRtfPictures = /\\pict\b/.test(rtf);
    const missingLayout = () => new Error('剪贴板包含图片，但没有可可靠识别的图文位置。请将 Word 另存为 .docx 后拖入，原正文已保留。');
    if (html) {
      if (html.length > MAX_CLIPBOARD) throw new Error('粘贴图文超过 25MB，请拆分内容或导入 .docx，原正文已保留。');
      const doc = new DOMParser().parseFromString(html, 'text/html');
      const pictures = Array.from(doc.querySelectorAll('*')).filter(node => ['IMG', 'V:IMAGEDATA'].includes(node.tagName.toUpperCase()));
      if (!pictures.length && hasRtfPictures) throw missingLayout();
      const required = [...new Set(pictures.map(node => (node.getAttribute('src') || '').trim()).filter(src => !src || /^file:/i.test(src)))];
      if (required.length > files.length && hasRtfPictures && window.ClipboardRtf) {
        const recovered = await ClipboardRtf.images(rtf);
        if (recovered.length !== required.length) throw new Error('Word 剪贴板图片数量无法可靠对应，请将 Word 另存为 .docx 后拖入；原正文已保留。');
        files = recovered;
      }
      return fromHTML(html, { files });
    }
    if (hasRtfPictures) throw missingLayout();
    const blocks = [], text = data.getData('text/plain') || '';
    if (text.length > 20000) throw new Error('正文超过 20000 字，请拆分后再粘贴，原正文已保留。');
    addText(blocks, text);
    files.forEach((file, index) => blocks.push({ type: 'image', imageIndex: index }));
    if (files.length > 20) throw new Error('每篇文章最多 20 张图片。');
    await validatePictures(files);
    return { blocks, images: files, text, messages: [] };
  }
  async function readClipboard() {
    if (!navigator.clipboard?.read) throw new Error('当前浏览器不支持读取图文，请在正文框内按 Ctrl+V 粘贴。');
    const items = await navigator.clipboard.read(), files = [];
    let html = '', text = '', rtf = '';
    for (const item of items) for (const type of item.types) {
      if (type === 'text/html') html += await (await item.getType(type)).text();
      else if (type === 'text/plain') text += await (await item.getType(type)).text();
      else if (type === 'text/rtf') rtf += await (await item.getType(type)).text();
      else if (/^image\//.test(type)) { const blob = await item.getType(type); const ext = type.split('/')[1].replace('jpeg', 'jpg'); files.push(new File([blob], 'clipboard-' + files.length + '.' + ext, { type })); }
    }
    return fromClipboard({ files, getData: type => type === 'text/html' ? html : type === 'text/plain' ? text : type === 'text/rtf' ? rtf : '' });
  }
  async function importWord(file) {
    const form = new FormData(); form.append('document', file);
    const response = await fetch('/api/article/import-word', { method: 'POST', body: form });
    const result = await response.json().catch(() => ({}));
    if (!response.ok || result.ok === false) throw new Error(result.error || 'Word 导入失败，请检查文件后重试。');
    const parsed = await fromHTML(result.html || '', { maxHTML: MAX_WORD_HTML });
    parsed.messages = [...(result.messages || []), ...parsed.messages].map(message => typeof message === 'string' ? message : message.message || '').filter(Boolean);
    if (!parsed.text.trim() && !parsed.images.length) throw new Error('文档中未识别到正文或图片，原正文已保留。');
    return parsed;
  }
  function createEditor({ textarea, preview, getFiles, setFiles, enabled, onChange = () => {} }) {
    let next = 0, updating = false;
    const pictures = new Map(), urls = new Map();
    const numberFor = file => [...pictures].find(([, value]) => value === file)?.[0];
    function register(file) { const id = ++next; pictures.set(id, file); return id; }
    function snapshot() {
      const result = [], images = [], used = new Set();
      let position = 0;
      const text = textarea.value;
      for (const match of text.matchAll(MARKER)) {
        addText(result, text.slice(position, match.index));
        const file = pictures.get(Number(match[1]));
        if (!file) throw new Error('图片标记没有对应文件，请重新选择该图片或重新导入文章。');
        // Multipart may contain the same immutable File at different indexes.
        // Keep its identity stable so repeated markers do not leak preview URLs
        // or invalidate the uploaded-media cache on every text edit.
        images.push(file);
        used.add(file); result.push({ type: 'image', imageIndex: images.length - 1 });
        position = match.index + match[0].length;
      }
      addText(result, text.slice(position));
      for (const file of getFiles()) if (!used.has(file)) { used.add(file); images.push(file); result.push({ type: 'image', imageIndex: images.length - 1 }); }
      if (images.length > 20) throw new Error('每篇文章最多 20 张图片，请移除多余配图。');
      if (textOf(result).length > 20000) throw new Error('正文超过 20000 字，请拆分后再发送。');
      return { blocks: result, images, text: textOf(result) };
    }
    function render() {
      if (!preview) return;
      preview.replaceChildren();
      if (!enabled()) return;
      try {
        const state = snapshot();
        for (const block of state.blocks) {
          const node = document.createElement(block.type === 'image' ? 'figure' : 'p');
          if (block.type === 'image') {
            const file = state.images[block.imageIndex];
            if (!urls.has(file)) urls.set(file, URL.createObjectURL(file));
            const img = document.createElement('img'); img.src = urls.get(file); img.alt = '文章图片 ' + (block.imageIndex + 1);
            const label = document.createElement('figcaption'); label.textContent = file.name;
            node.append(img, label);
          } else node.textContent = block.text;
          preview.append(node);
        }
      } catch (error) { preview.textContent = error.message; }
    }
    function syncFiles(files) {
      if (updating || !enabled()) return;
      for (const [id, file] of pictures) if (!files.includes(file)) {
        textarea.value = textarea.value.split(marker(id)).join(''); pictures.delete(id);
        if (urls.has(file)) { URL.revokeObjectURL(urls.get(file)); urls.delete(file); }
      }
      for (const file of files) if (!numberFor(file)) textarea.value += (textarea.value.endsWith('\n') || !textarea.value ? '' : '\n') + marker(register(file)) + '\n';
      render();
    }
    function insert(result, selection = null) {
      const current = Array.from(getFiles());
      if (current.length + result.images.length > 20) throw new Error('导入后会超过 20 张图片，原正文已保留，请先移除部分图片。');
      const ids = result.images.map((file, index) => next + index + 1);
      const fragment = result.blocks.map(block => block.type === 'text' ? block.text : marker(ids[block.imageIndex])).join('');
      const same = !selection || selection.value === textarea.value;
      const start = same ? (selection?.start ?? textarea.selectionStart) : textarea.value.length;
      const end = same ? (selection?.end ?? textarea.selectionEnd) : textarea.value.length;
      const combined = textarea.value.slice(0, start) + fragment + textarea.value.slice(end);
      if (combined.replace(MARKER, '').length > 20000) throw new Error('导入后正文超过20000字，请先拆分内容；原正文已保留。');
      result.images.forEach(register);
      textarea.setRangeText(fragment, start, end, 'end');
      updating = true;
      try { setFiles(current.concat(result.images)); } finally { updating = false; }
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
      render();
    }
    function clear() {
      pictures.clear(); urls.forEach(url => URL.revokeObjectURL(url)); urls.clear(); render();
    }
    function reset({ text = '', blocks, files = [] }) {
      clear();
      const ids = files.map(file => register(file));
      textarea.value = Array.isArray(blocks) ? blocks.map(block => block.type === 'text' ? block.text : marker(ids[block.imageIndex])).join('') : text;
      updating = true;
      try { setFiles(files); } finally { updating = false; }
      if (!blocks) syncFiles(files);
      render();
    }
    textarea.addEventListener('input', () => { if (enabled()) { render(); onChange(); } });
    return { snapshot, syncFiles, insert, reset, clear, render, get updating() { return updating; } };
  }
  window.ArticleImport = { fromHTML, fromClipboard, readClipboard, importWord, createEditor, markedText, blocksFromText };
})();
