'use strict';

const fs = require('node:fs');
const path = require('node:path');

const CHUNK_BYTES = 1024 * 1024;
const MIME_TYPES = {
  '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.m4v': 'video/x-m4v',
  '.webm': 'video/webm', '.avi': 'video/x-msvideo', '.mkv': 'video/x-matroska',
  '.flv': 'video/x-flv', '.wmv': 'video/x-ms-wmv', '.mpeg': 'video/mpeg', '.mpg': 'video/mpeg',
  '.ts': 'video/mp2t', '.mts': 'video/mp2t', '.m2ts': 'video/mp2t',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.jfif': 'image/jpeg', '.webp': 'image/webp',
  '.gif': 'image/gif', '.bmp': 'image/bmp', '.avif': 'image/avif',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.doc': 'application/msword',
};

// Each transfer owns a JSHandle in the target element's frame. No global page
// variables or DOM markers are needed, including for iframe and shadow inputs.
async function transferFiles(target, files, { timeout = 120000, mode = 'input' } = {}) {
  const inputs = Array.isArray(files) ? files : [files];
  if (!inputs.length) throw Error('请选择需要交付的文件');
  const deadline = Date.now() + timeout;
  const checkDeadline = () => {
    if (Date.now() >= deadline) throw Error('File/DataTransfer 文件交付超时');
  };
  const state = await target.evaluateHandle((element, args) => {
    if (!element.isConnected) throw Error('上传控件已被页面移除，请重新定位');
    if (args.mode === 'input') {
      if (element.tagName !== 'INPUT' || element.type !== 'file') throw Error('目标不是文件上传控件');
      if (element.disabled) throw Error('文件上传控件已禁用');
      if (args.count > 1 && !element.multiple) throw Error('该上传控件不支持多文件');
    }
    return { element, document: element.ownerDocument, files: [], chunks: [] };
  }, { mode, count: inputs.length }, { timeout });
  try {
    for (const input of inputs) {
      const descriptor = typeof input === 'string' ? { path: input } : input;
      if (!descriptor || (!descriptor.path && !descriptor.buffer)) throw Error('文件描述缺少路径或内容');
      const name = path.basename(descriptor.name || descriptor.path || 'upload');
      const type = descriptor.mimeType || MIME_TYPES[path.extname(name).toLowerCase()] || 'application/octet-stream';
      let stat;
      let size = 0;
      async function append(chunk) {
        checkDeadline();
        size += chunk.length;
        await state.evaluate((state, base64) => {
          const view = state.document.defaultView;
          const binary = view.atob(base64);
          const bytes = new view.Uint8Array(binary.length);
          for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
          state.chunks.push(new view.Blob([bytes]));
        }, chunk.toString('base64'));
      }
      if (descriptor.path) {
        stat = await fs.promises.stat(descriptor.path);
        if (!stat.isFile()) throw Error('上传素材不是有效文件');
        for await (const chunk of fs.createReadStream(descriptor.path, { highWaterMark: CHUNK_BYTES })) await append(chunk);
        const after = await fs.promises.stat(descriptor.path);
        if (size !== stat.size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) {
          throw Error('交付过程中素材发生变化，请重新创建上传任务');
        }
      } else {
        const buffer = Buffer.from(descriptor.buffer);
        for (let offset = 0; offset < buffer.length; offset += CHUNK_BYTES) await append(buffer.subarray(offset, offset + CHUNK_BYTES));
      }
      checkDeadline();
      await state.evaluate((state, meta) => {
        const view = state.document.defaultView;
        state.files.push(new view.File(state.chunks, meta.name, { type: meta.type, lastModified: meta.lastModified }));
        state.chunks = [];
      }, { name, type, lastModified: descriptor.lastModified ?? stat?.mtimeMs ?? Date.now() });
    }
    checkDeadline();
    return await state.evaluate((state, mode) => {
      const element = state.element;
      if (!element.isConnected || element.ownerDocument !== state.document) throw Error('上传控件已变化，请重新定位');
      const view = state.document.defaultView;
      const data = new view.DataTransfer();
      for (const file of state.files) data.items.add(file);
      const delivered = state.files.map(file => ({ name: file.name, size: file.size, type: file.type }));
      if (mode === 'input') {
        if (element.disabled || element.type !== 'file') throw Error('上传控件已不可用');
        if (data.files.length > 1 && !element.multiple) throw Error('该上传控件不支持多文件');
        const setter = Object.getOwnPropertyDescriptor(view.HTMLInputElement.prototype, 'files').set;
        setter.call(element, data.files);
        if (element.files.length !== state.files.length) throw Error('文件列表未能交付到上传控件');
        element.dispatchEvent(new view.Event('input', { bubbles: true }));
        element.dispatchEvent(new view.Event('change', { bubbles: true }));
      } else {
        const rect = element.getBoundingClientRect();
        for (const type of ['dragenter', 'dragover', 'drop']) {
          element.dispatchEvent(new view.DragEvent(type, { bubbles: true, cancelable: true,
            dataTransfer: data, clientX: rect.x + rect.width / 2, clientY: rect.y + rect.height / 2 }));
        }
      }
      return { method: 'file-data-transfer', files: delivered };
    }, mode);
  } finally {
    await state.dispose().catch(() => {});
  }
}

const setFilesFromDataTransfer = (target, files, options = {}) => transferFiles(target, files, { ...options, mode: 'input' });
const dropFilesFromDataTransfer = (target, files, options = {}) => transferFiles(target, files, { ...options, mode: 'drop' });

module.exports = { setFilesFromDataTransfer, dropFilesFromDataTransfer };
