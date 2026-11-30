'use strict';
(function () {
  const MARKER = /【图片\s+(\d+)】/g;
  const marker = id => '【图片 ' + id + '】';
  const MAX_CLIPBOARD = 100 * 1024 * 1024;
  const MAX_WORD_HTML = 160 * 1024 * 1024;
  const imageFile = file => /^image\/(?:png|jpe?g|gif|webp|bmp|avif)$/i.test(file.type || '') || /\.(?:png|jpe?g|gif|webp|bmp|avif)$/i.test(file.name || '');
  const textOf = blocks => blocks.filter(block => block.type === 'text').map(block => block.text).join('');
  const TEXT_TAGS = new Set('p div span b strong i em u s strike del a code sup sub font ul ol li table tbody thead tfoot tr td th h1 h2 h3 h4 h5 h6 pre blockquote br hr section article main figure figcaption'.split(' '));
  const DROP_TAGS = new Set('script style iframe object embed svg math form input button select textarea link meta base audio video source canvas template noscript'.split(' '));
  const BLOCK_TAGS = new Set('p div li h1 h2 h3 h4 h5 h6 pre blockquote tr figure figcaption section article main'.split(' '));
  const esc = value => String(value).replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]));
  function safeStyle(style) {
    const values = [];
    for (const property of Array.from(style || [])) {
      const value = style.getPropertyValue(property).trim();
      if (!value || /url|expression|javascript|@|\\|[<>]/i.test(value)) continue;
      let allowed = false;
      if (/^(?:color|background-color)$/.test(property)) allowed = /^(?:#[a-f\d]{3,8}|[a-z]+|(?:rgb|hsl)a?\([\d\s.,%+\-/deg]*\))$/i.test(value);
      else if (property === 'font-weight') allowed = /^(?:normal|bold|bolder|lighter|[1-9]00)$/.test(value);
      else if (property === 'font-style') allowed = /^(?:normal|italic|oblique)$/.test(value);
      else if (/^text-decoration(?:-line)?$/.test(property)) allowed = /^(?:none|underline|line-through|overline|solid|double|dotted|dashed|wavy|\s)+$/.test(value);
      else if (property === 'text-align') allowed = /^(?:left|right|center|justify|start|end)$/.test(value);
      else if (property === 'font-size') allowed = /^(?:\d+(?:\.\d+)?(?:px|pt|em|rem|%)|small|medium|large|x-large|xx-large)$/.test(value);
      else if (property === 'font-family') allowed = /^[\w\s,"'\-\u4e00-\u9fff]+$/.test(value);
      else if (/^(?:line-height|margin(?:-top|-bottom|-left|-right)?|padding(?:-top|-bottom|-left|-right)?|text-indent|letter-spacing)$/.test(property)) allowed = /^(?:normal|(?:-?\d+(?:\.\d+)?(?:px|pt|em|rem|%)?|auto)(?:\s+(?:-?\d+(?:\.\d+)?(?:px|pt|em|rem|%)?|auto)){0,3})$/.test(value);
      else if (property === 'vertical-align') allowed = /^(?:baseline|super|sub|middle|top|bottom)$/.test(value);
      else if (property === 'white-space') allowed = /^(?:normal|pre|pre-wrap|pre-line)$/.test(value);
      else if (property === 'border-collapse') allowed = /^(?:collapse|separate)$/.test(value);
      else if (/^border(?:-(?:top|bottom|left|right))?$/.test(property)) allowed = /^(?:\d+(?:\.\d+)?(?:px|pt)\s+(?:solid|dashed|dotted)\s+(?:#[a-f\d]{3,8}|[a-z]+|(?:rgb|hsl)a?\([\d\s.,%+\-/deg]*\)))$/i.test(value);
      if (allowed) values.push(property + ':' + value);
    }
    return values.join(';');
  }
  function cleanDOM(root, keepImages = false) {
    for (const node of Array.from(root.childNodes)) {
      if (node.nodeType === 3) { node.nodeValue = node.nodeValue.replace(/\u0000/g, ''); continue; }
      if (node.nodeType !== 1) { node.remove(); continue; }
      const tag = node.tagName.toLowerCase();
      if (DROP_TAGS.has(tag)) { node.remove(); continue; }
      if (keepImages && (tag === 'img' || tag === 'v:imagedata')) {
        const src = node.getAttribute('src') || '', alt = node.getAttribute('alt') || '';
        for (const attribute of Array.from(node.attributes)) node.removeAttribute(attribute.name);
        node.setAttribute('src', src); node.setAttribute('alt', alt); continue;
      }
      cleanDOM(node, keepImages);
      if (!TEXT_TAGS.has(tag)) { node.replaceWith(...node.childNodes); continue; }
      let style = safeStyle(node.style);
      const href = tag === 'a' ? node.getAttribute('href') || '' : '';
      const title = tag === 'a' ? node.getAttribute('title') || '' : '';
      const colspan = /^(?:td|th)$/.test(tag) ? node.getAttribute('colspan') : null;
      const rowspan = /^(?:td|th)$/.test(tag) ? node.getAttribute('rowspan') : null;
      const start = tag === 'ol' ? node.getAttribute('start') : null;
      const align = node.getAttribute('align');
      if (!style.includes('text-align:') && /^(?:left|right|center|justify)$/.test(align || '')) style += ';text-align:' + align;
      if (tag === 'font') {
        const color = node.getAttribute('color'), face = node.getAttribute('face');
        if (/^(?:#[a-f\d]{3,8}|[a-z]+)$/i.test(color || '')) style += ';color:' + color;
        if (/^[\w\s,"'\-\u4e00-\u9fff]+$/.test(face || '')) style += ';font-family:' + face;
      }
      for (const attribute of Array.from(node.attributes)) node.removeAttribute(attribute.name);
      if (style) node.setAttribute('style', style.replace(/^;/, ''));
      if (href && /^(?:https?:|mailto:|tel:|#)/i.test(href.trim()) && !/[\u0000-\u0020]/.test(href.trim())) {
        node.setAttribute('href', href.trim()); node.setAttribute('rel', 'noopener noreferrer');
      }
      if (title) node.setAttribute('title', title);
      if (/^\d{1,3}$/.test(colspan || '')) node.setAttribute('colspan', colspan);
      if (/^\d{1,3}$/.test(rowspan || '')) node.setAttribute('rowspan', rowspan);
      if (/^-?\d{1,6}$/.test(start || '')) node.setAttribute('start', start);
    }
    return root;
  }
  function sanitizeHTML(html) {
    const doc = new DOMParser().parseFromString(String(html || ''), 'text/html');
    return cleanDOM(doc.body).innerHTML;
  }
  function htmlText(html) {
    const doc = new DOMParser().parseFromString(String(html || ''), 'text/html');
    let text = '';
    const line = () => { if (text && !text.endsWith('\n')) text += '\n'; };
    function visit(node) {
      if (node.nodeType === 3) { text += node.nodeValue.replace(/\u00a0/g, ' ').replace(/\u0000/g, ''); return; }
      if (node.nodeType !== 1 || DROP_TAGS.has(node.tagName.toLowerCase())) return;
      const tag = node.tagName.toLowerCase();
      if (tag === 'br') { text += '\n'; return; }
      if (BLOCK_TAGS.has(tag)) line();
      for (const child of node.childNodes) visit(child);
      if (BLOCK_TAGS.has(tag)) line();
    }
    for (const child of doc.body.childNodes) visit(child);
    return text;
  }
  function contentParts(root, atoms) {
    const output = [], doc = root.ownerDocument;
    let previous = null;
    const append = next => {
      const range = doc.createRange();
      if (previous) range.setStartAfter(previous); else range.setStart(root, 0);
      if (next) range.setEndBefore(next); else range.setEnd(root, root.childNodes.length);
      const box = doc.createElement('div'); box.append(range.cloneContents());
      for (const tail of box.querySelectorAll('[data-article-tail]')) {
        if (!tail.textContent && !tail.querySelector('img')) tail.remove();
      }
      const html = sanitizeHTML(box.innerHTML), text = htmlText(html);
      if (text) output.push({ type: 'text', text, html });
    };
    for (const atom of atoms) { append(atom); output.push({ type: 'image', node: atom }); previous = atom; }
    append(null); return output;
  }
  function addText(blocks, text) {
    if (!text) return;
    const last = blocks[blocks.length - 1];
    if (last?.type === 'text') last.text += text;
    else blocks.push({ type: 'text', text });
  }
  function markedText(blocks) {
    return (blocks || []).map(block => block.type === 'text' ? block.text || '' : block.type === 'image' ? marker(block.imageIndex + 1) : '').join('');
  }
  function blocksFromText(text, imageCount, originalBlocks = []) {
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
    const originals = Array.isArray(originalBlocks) ? originalBlocks.filter(block => block.type === 'text' && block.html) : [];
    const retained = new Set();
    for (const block of blocks) if (block.type === 'text') {
      const index = originals.findIndex((source, i) => !retained.has(i) && source.text === block.text);
      if (index >= 0) { block.html = sanitizeHTML(originals[index].html); retained.add(index); }
    }
    return { blocks, text: textOf(blocks) };
  }
  function basename(value) {
    try { return decodeURIComponent(String(value).split(/[\\/]/).pop().split(/[?#]/)[0]).toLowerCase(); }
    catch (_) { return ''; }
  }
  // 声明的 MIME / 扩展名经常与真实字节不符（第三方编辑器导出的 data: URL、CDN 协商返回的格式），
  // 这里只读前 64 字节按魔数判定，规则与服务端 lib/upload-safety.js 保持一致。
  const IMAGE_MIME = { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', avif: 'image/avif' };
  const UUID_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  function sniffImage(bytes) {
    const view = (bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || [])).subarray(0, 64);
    const ascii = (start, end) => String.fromCharCode(...view.subarray(start, Math.min(end, view.length)));
    if (view.length >= 8 && view[0] === 0x89 && view[1] === 0x50 && view[2] === 0x4e && view[3] === 0x47 &&
      view[4] === 0x0d && view[5] === 0x0a && view[6] === 0x1a && view[7] === 0x0a) return 'png';
    if (view.length >= 3 && view[0] === 0xff && view[1] === 0xd8 && view[2] === 0xff) return 'jpg';
    if (view.length >= 6 && (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a')) return 'gif';
    if (view.length >= 2 && ascii(0, 2) === 'BM') return 'bmp';
    if (view.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'webp';
    if (view.length >= 12 && ascii(4, 8) === 'ftyp' && /avif|avis/.test(ascii(8, 64))) return 'avif';
    return null;
  }
  const cleanStem = value => value.replace(/["\\/:*?<>|\u0000-\u001f]/g, '').replace(/[.\s]+$/, '').trim();
  function imageStem(name) {
    const file = String(name || '').split(/[\\/]/).pop().replace(/[?#].*$/, '').trim();
    if (!file) return '';
    const dot = file.lastIndexOf('.');
    // blob: URL 的末段是没有扩展名的 UUID，不是可读文件名，直接回落。
    if (dot < 0) return UUID_NAME.test(file) ? '' : cleanStem(file);
    return cleanStem(file.slice(0, dot));
  }
  // 以真实字节生成 File：扩展名与 MIME 都来自魔数，不再沿用声明类型。
  async function imageFileFromBlob(blob, { number = 1, preferredName = '' } = {}) {
    const format = sniffImage(new Uint8Array(await blob.slice(0, 64).arrayBuffer()));
    if (!format) throw new Error('图片「第 ' + number + ' 张」的内容不是有效的 PNG、JPG、GIF、WebP、BMP 或 AVIF 图片，请换一张图片后重试。');
    return new File([blob], (imageStem(preferredName) || 'article-image-' + number) + '.' + format, { type: IMAGE_MIME[format] });
  }
  // 剪贴板 / 拖入的原始 File 也过同一条魔数归一化：可读原文件名保留 stem，否则用 clipboard-<n>，
  // 不要落成 article-image- 这种内部名（那是仓库内部产物才用的兜底）。
  const asImageFile = (file, index) => imageFileFromBlob(file, { number: index + 1, preferredName: imageStem(file.name) || 'clipboard-' + index });
  async function dataFile(src, number) {
    if (!/^data:image\/(?:png|jpe?g|gif|webp|bmp|avif)(?:;|,)/i.test(src)) throw new Error('粘贴内容含不支持的图片格式，请改用 PNG、JPG 或 WebP。');
    if (src.length > 90 * 1024 * 1024) throw new Error('粘贴图片过大，请先压缩图片后重试。');
    const response = await fetch(src);
    return imageFileFromBlob(await response.blob(), { number });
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
    if (String(html).length > limit) throw new Error(limit > MAX_CLIPBOARD ? 'Word识别结果过大，请压缩图片或拆分文档；原正文已保留。' : '粘贴图文超过100MB，请拆分内容或导入.docx，原正文已保留。');
    const doc = new DOMParser().parseFromString(String(html), 'text/html');
    cleanDOM(doc.body, true);
    const parts = contentParts(doc.body, Array.from(doc.body.querySelectorAll('*')).filter(node => ['IMG', 'V:IMAGEDATA'].includes(node.tagName.toUpperCase())))
      .map(part => part.type === 'image' ? { type: 'image', src: part.node.getAttribute('src') || '', name: part.node.getAttribute('alt') || '' } : part);
    const pictureParts = parts.filter(part => part.type === 'image');
    const external = [...new Set(pictureParts.filter(part => !/^data:/i.test(part.src.trim())).map(part => part.src.trim() || part))];
    if (pictureParts.length > 20) throw new Error('每篇文章最多 20 张图片，请拆分后再导入。');
    const available = Array.from(files).filter(imageFile), used = new Set(), images = [], output = [], messages = [], resolved = new Map();
    for (const part of parts) {
      if (part.type === 'text') { output.push({ type: 'text', text: part.text, html: part.html }); continue; }
      const src = part.src.trim();
      let file;
      if (src && resolved.has(src)) file = resolved.get(src);
      else if (/^data:/i.test(src)) file = await dataFile(src, images.length + 1);
      else {
        let matched = available.findIndex((candidate, i) => !used.has(i) && basename(candidate.name) && basename(candidate.name) === basename(src));
        if (matched < 0 && available.length === external.length) matched = external.indexOf(src || part);
        // 命中的剪贴板图片同样按魔数重命名，声明类型不可信。
        if (matched >= 0 && !used.has(matched)) { file = await asImageFile(available[matched], images.length); used.add(matched); }
        else {
          if (/^file:/i.test(src) || !src) throw new Error('此处图片只有本机文件路径，剪贴板未提供图片数据。浏览器不能读取 file:/// 图片；请将图片文件一起拖入，或将 Word 另存为 .docx 后导入。原正文已保留。');
          let url;
          try { url = new URL(src, location.href); } catch (_) { throw new Error('图片地址无效，原正文已保留，请重新复制图片。'); }
          if (!['http:', 'https:', 'blob:'].includes(url.protocol)) throw new Error('图片地址不受支持，请改为粘贴图片文件或导入 .docx。');
          if (url.origin === location.origin && url.pathname.startsWith('/api/')) throw new Error('接口地址不能作为粘贴图片，请复制图片本身或导入.docx。');
          let blob;
          // 只把网络 / 跨域失败改写成提示；格式错误的文案必须原样透出，否则用户只看到「读不到图片」。
          try {
            const response = await fetch(url.href, { signal: AbortSignal.timeout(15000), credentials: 'omit' });
            if (!response.ok) throw new Error('HTTP ' + response.status);
            blob = await response.blob();
          } catch (_) { throw new Error('无法读取图文中的图片（可能受跨域或登录限制）。原正文已保留，请改用图片文件或导入 .docx。'); }
          file = await imageFileFromBlob(blob, { number: images.length + 1, preferredName: basename(url.pathname) });
        }
      }
      if (src) resolved.set(src, file);
      // A repeated image is a distinct multipart image with its own index.
      images.push(new File([file], file.name, { type: file.type, lastModified: file.lastModified }));
      output.push({ type: 'image', imageIndex: images.length - 1 });
    }
    // 正文里没有可定位的图片位置时，附件图片按顺序追加，同样按真实字节归一化。
    if (!pictureParts.length) for (const file of available) {
      const index = images.length;
      images.push(await asImageFile(file, index));
      output.push({ type: 'image', imageIndex: index });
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
    if (rtf.length > MAX_CLIPBOARD) throw new Error('Word 剪贴板超过 100MB，请拆分内容或改为拖入 .docx，原正文已保留。');
    const hasRtfPictures = /\\pict\b/.test(rtf);
    const missingLayout = () => new Error('剪贴板包含图片，但没有可可靠识别的图文位置。请将 Word 另存为 .docx 后拖入，原正文已保留。');
    if (html) {
      if (html.length > MAX_CLIPBOARD) throw new Error('粘贴图文超过 100MB，请拆分内容或导入 .docx，原正文已保留。');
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
    // 纯文本 + 图片的剪贴板没有 HTML 位置可参考，图片按顺序追加前同样按真实字节归一化。
    for (let index = 0; index < files.length; index += 1) files[index] = await asImageFile(files[index], index);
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
      else if (/^image\//.test(type)) {
        const blob = await item.getType(type);
        files.push(await imageFileFromBlob(blob, { number: files.length + 1, preferredName: 'clipboard-' + files.length }));
      }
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
  function createEditor({ textarea, preview, toolbar, getFiles, setFiles, enabled, onChange = () => {} }) {
    let next = 0, updating = false, dispatching = false, lastTextValue = null, savedRange = null;
    const pictures = new Map(), urls = new Map();
    const numberFor = file => [...pictures].find(([, value]) => value === file)?.[0];
    function register(file) { const id = ++next; pictures.set(id, file); return id; }
    function imageHTML(id) {
      const file = pictures.get(id);
      if (!file) throw new Error('图片标记没有对应文件，请重新选择该图片或重新导入文章。');
      if (!urls.has(file)) urls.set(file, URL.createObjectURL(file));
      return '<figure class="article-editor-image" data-article-image="' + id + '" contenteditable="false"><img src="' + esc(urls.get(file)) + '" alt="文章配图：' + esc(file.name) + '"><figcaption>' + esc(file.name) + '</figcaption></figure>';
    }
    const textHTML = block => block.html ? sanitizeHTML(block.html) : esc(block.text || '').replace(/\n/g, '<br>');
    function stateHTML(blocks, ids) {
      return blocks.map(block => block.type === 'text' ? textHTML(block) : imageHTML(ids[block.imageIndex])).join('');
    }
    function ensureTail() {
      for (const tail of preview.querySelectorAll('[data-article-tail]')) {
        if (tail.textContent || tail.querySelector('img')) tail.removeAttribute('data-article-tail');
        else if (tail !== preview.lastChild) tail.remove();
      }
      // A final noneditable figure otherwise traps Select All / replacement in
      // Chromium and leaves no editable caret position after the picture.
      if (preview.lastElementChild?.hasAttribute('data-article-image') && preview.lastChild === preview.lastElementChild) {
        preview.insertAdjacentHTML('beforeend', '<p data-article-tail="true"><br></p>');
      }
    }
    function adoptPlainText() {
      if (lastTextValue === textarea.value) return;
      const text = textarea.value;
      let current = null;
      try { current = collect(); } catch (_) { current = null; }
      // 程序性回填纯正文（切换内容类型、载入批量队列等）时正文并没有被改过：
      // 直接沿用原 blocks 重建编辑区，html 与图片位置都保持原样。
      if (current && !text.includes('【图片') && text === textOf(current.blocks)) {
        const ids = current.images.map(file => numberFor(file) || register(file));
        preview.innerHTML = stateHTML(current.blocks, ids);
        ensureTail(); savedRange = null;
        reflect(false);
        return;
      }
      // 否则按段落尽量保留 html：文本没变的段落沿用编辑区里已有的 html，
      // 只有真正改过的段落才退回纯文本。
      const originals = current ? current.blocks.filter(block => block.type === 'text' && block.html) : [];
      const retained = new Set();
      const textBlock = (value) => {
        if (!value) return { text: value };
        const index = originals.findIndex((source, i) => !retained.has(i) && source.text === value);
        if (index < 0) return { text: value };
        retained.add(index);
        return { text: value, html: sanitizeHTML(originals[index].html) };
      };
      let position = 0, html = '';
      const used = new Set();
      for (const match of text.matchAll(MARKER)) {
        html += textHTML(textBlock(text.slice(position, match.index)));
        const id = Number(match[1]); used.add(pictures.get(id)); html += imageHTML(id);
        position = match.index + match[0].length;
      }
      html += textHTML(textBlock(text.slice(position)));
      for (const file of getFiles()) if (!used.has(file)) {
        used.add(file); html += imageHTML(numberFor(file) || register(file));
      }
      preview.innerHTML = html; ensureTail(); savedRange = null;
      reflect(false);
    }
    function collect() {
      const images = [], blocks = [];
      const atoms = Array.from(preview.querySelectorAll('[data-article-image]'));
      for (const part of contentParts(preview, atoms)) {
        if (part.type === 'text') blocks.push({ type: 'text', text: part.text, html: part.html });
        else {
          const file = pictures.get(Number(part.node.dataset.articleImage));
          if (!file) throw new Error('图片标记没有对应文件，请重新选择该图片或重新导入文章。');
          images.push(file); blocks.push({ type: 'image', imageIndex: images.length - 1 });
        }
      }
      return { blocks, images, text: textOf(blocks) };
    }
    function validate(state) {
      if (state.images.length > 20) throw new Error('每篇文章最多 20 张图片，请移除多余配图。');
      if (state.text.length > 20000) throw new Error('正文超过 20000 字，请拆分后再发送。');
      return state;
    }
    function snapshot() { adoptPlainText(); return validate(collect()); }
    function reflect(notify = true, syncAttachments = false) {
      ensureTail();
      const state = collect();
      preview.dataset.empty = String(!state.text.trim() && !state.images.length);
      textarea.value = state.blocks.map(block => block.type === 'text' ? block.text : marker(numberFor(state.images[block.imageIndex]))).join('');
      lastTextValue = textarea.value;
      if (syncAttachments) {
        const files = [...new Set(state.images)], current = Array.from(getFiles());
        if (files.length !== current.length || files.some((file, i) => current[i] !== file)) {
          updating = true;
          try { setFiles(files); } finally { updating = false; }
        }
      }
      if (notify) {
        dispatching = true;
        try { textarea.dispatchEvent(new Event('input', { bubbles: true })); } finally { dispatching = false; }
        onChange();
      }
      return state;
    }
    function render() {
      if (!enabled()) return;
      // Keep the live DOM and caret stable while typing and during async imports.
      adoptPlainText(); updateToolbar();
    }
    function syncFiles(files) {
      if (updating || !enabled()) return;
      adoptPlainText();
      for (const node of Array.from(preview.querySelectorAll('[data-article-image]'))) {
        if (!files.includes(pictures.get(Number(node.dataset.articleImage)))) node.remove();
      }
      const visible = new Set(Array.from(preview.querySelectorAll('[data-article-image]')).map(node => pictures.get(Number(node.dataset.articleImage))));
      for (const file of files) if (!visible.has(file)) {
        preview.insertAdjacentHTML('beforeend', imageHTML(numberFor(file) || register(file))); visible.add(file);
      }
      reflect(false); onChange();
    }
    function rangeInside(range) {
      return range && preview.contains(range.startContainer) && preview.contains(range.endContainer);
    }
    function captureSelection() {
      adoptPlainText();
      const selection = window.getSelection();
      const range = selection?.rangeCount && selection.getRangeAt(0);
      if (rangeInside(range)) savedRange = range.cloneRange();
      return { range: rangeInside(savedRange) ? savedRange.cloneRange() : null, value: textarea.value };
    }
    function restoreSelection(bookmark) {
      preview.focus();
      let range = bookmark?.range;
      if (!rangeInside(range)) range = rangeInside(savedRange) ? savedRange : null;
      if (!range) { range = document.createRange(); range.selectNodeContents(preview); range.collapse(false); }
      const selection = window.getSelection(); selection.removeAllRanges(); selection.addRange(range);
      return range;
    }
    function focus() { restoreSelection(captureSelection()); }
    function insert(result, selection = null) {
      const current = snapshot();
      if (current.images.length + result.images.length > 20) throw new Error('导入后会超过 20 张图片，原正文已保留，请先移除部分图片。');
      const bookmark = selection?.range !== undefined ? selection : captureSelection();
      const range = rangeInside(bookmark?.range) ? bookmark.range : null;
      const replaced = range ? range.toString().length : 0;
      if (current.text.length + result.text.length - replaced > 20000) throw new Error('导入后正文超过20000字，请先拆分内容；原正文已保留。');
      const ids = result.images.map(register), html = stateHTML(result.blocks, ids);
      restoreSelection(bookmark);
      updating = true;
      try {
        // insertHTML participates in the browser's native undo stack.
        if (preview.isConnected) document.execCommand('insertHTML', false, html);
        else preview.insertAdjacentHTML('beforeend', html);
      } finally { updating = false; }
      reflect(true, true); captureSelection(); updateToolbar();
    }
    function clear() {
      // Drop only internal image markers when their File handles are released.
      // Plain text remains available to the caller during a mode switch.
      textarea.value = textarea.value.replace(MARKER, '');
      pictures.clear(); urls.forEach(url => URL.revokeObjectURL(url)); urls.clear();
      preview.replaceChildren(); lastTextValue = null; savedRange = null;
      preview.dataset.empty = 'true';
      // The caller keeps the plain-text field when switching content types.
    }
    function reset({ text = '', blocks, files = [] }) {
      clear();
      const ids = files.map(register), structured = Array.isArray(blocks);
      textarea.value = text;
      updating = true;
      try { setFiles(files); } finally { updating = false; }
      if (structured) {
        preview.innerHTML = stateHTML(blocks, ids);
        const used = new Set(blocks.filter(block => block.type === 'image').map(block => block.imageIndex));
        files.forEach((file, i) => { if (!used.has(i)) preview.insertAdjacentHTML('beforeend', imageHTML(ids[i])); });
        reflect(false);
      } else adoptPlainText();
      updateToolbar(); onChange();
    }
    function updateToolbar() {
      if (!toolbar) return;
      for (const button of toolbar.querySelectorAll('[aria-pressed][data-article-command]')) {
        let active = false;
        try { active = document.queryCommandState(button.dataset.articleCommand); } catch (_) {}
        button.setAttribute('aria-pressed', String(active));
      }
      const select = toolbar.querySelector('#distArticleBlock');
      if (select) {
        let value = '';
        try { value = document.queryCommandValue('formatBlock').replace(/[<>]/g, '').toLowerCase(); } catch (_) {}
        select.value = Array.from(select.options).some(option => option.value === value) ? value : 'p';
      }
    }
    const COMMANDS = new Set('bold italic underline insertUnorderedList insertOrderedList justifyLeft justifyCenter justifyRight removeFormat undo redo formatBlock'.split(' '));
    function format(command, value = null) {
      if (!enabled() || !COMMANDS.has(command)) return;
      if (command === 'formatBlock' && !/^(?:p|h2|h3|blockquote)$/.test(value || '')) return;
      adoptPlainText(); restoreSelection(captureSelection());
      updating = true;
      try { document.execCommand(command, false, value); } finally { updating = false; }
      reflect(true, true); captureSelection(); updateToolbar();
    }
    toolbar?.addEventListener('mousedown', event => {
      captureSelection(); if (event.target.closest('button')) event.preventDefault();
    });
    toolbar?.addEventListener('click', event => {
      const button = event.target.closest('[data-article-command]');
      if (button) format(button.dataset.articleCommand);
    });
    toolbar?.querySelector('#distArticleBlock')?.addEventListener('change', event => format('formatBlock', event.target.value));
    preview.addEventListener('input', () => {
      if (!enabled() || updating) return;
      reflect(true, true); captureSelection(); updateToolbar();
    });
    preview.addEventListener('keyup', () => { if (enabled()) { captureSelection(); updateToolbar(); } });
    preview.addEventListener('mouseup', () => { if (enabled()) { captureSelection(); updateToolbar(); } });
    function copyPictures(event) {
      const selection = window.getSelection(), range = selection?.rangeCount && selection.getRangeAt(0);
      if (!enabled() || !event.clipboardData || !rangeInside(range) || range.collapsed) return;
      const box = document.createElement('div'); box.append(range.cloneContents());
      if (!box.querySelector('[data-article-image]')) return;
      // File names are editor chrome, not article captions. Leave real imported
      // captions untouched and copy only the selected article image itself.
      for (const figure of box.querySelectorAll('[data-article-image]')) {
        figure.querySelector('figcaption')?.remove();
        figure.removeAttribute('data-article-image'); figure.removeAttribute('contenteditable');
      }
      for (const tail of box.querySelectorAll('[data-article-tail]')) if (!tail.textContent) tail.remove();
      event.clipboardData.setData('text/html', box.innerHTML);
      event.clipboardData.setData('text/plain', htmlText(box.innerHTML));
      event.preventDefault();
      if (event.type === 'cut') {
        updating = true;
        try { document.execCommand('delete'); } finally { updating = false; }
        reflect(true, true); captureSelection();
      }
    }
    preview.addEventListener('copy', copyPictures);
    preview.addEventListener('cut', copyPictures);
    textarea.addEventListener('input', () => { if (!dispatching && enabled()) { adoptPlainText(); onChange(); } });
    return { snapshot, syncFiles, insert, reset, clear, render, captureSelection, focus, format, get updating() { return updating; } };
  }
  window.ArticleImport = { fromHTML, fromClipboard, readClipboard, importWord, createEditor, markedText, blocksFromText, sanitizeHTML, htmlText, sniffImage, imageFileFromBlob };
})();
