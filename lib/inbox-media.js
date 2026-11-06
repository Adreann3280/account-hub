'use strict';

/* ================= 收件箱素材工具 =================
   微信的附件不是即时落盘的：视频要等你在微信里点开、图片要等原图下载，
   文  件才会出现在 msg/video、msg/attach 里。
   这里提供两件事：
     1) 把「未落盘」这类提示从正文里摘出来（提示只用于展示进度，不能混进要发布的文案）
     2) 按体积在本地反查视频，给后来才落盘的文件一个补抓通道 */

const fs = require('fs');
const path = require('path');

/** 「视频未落盘 51s」/「图片 xx 本地确实没有文件」这类行 */
const MEDIA_NOTE_RE = /^\[(视频|图片|文件)[^\]]*(未落盘|原图未就绪|本地没有|本地无可用副本|确实没有文件)[^\]]*\]$/;

function isMediaNote(line) {
  return MEDIA_NOTE_RE.test(String(line || '').trim());
}

function stripMediaNotes(text) {
  return String(text || '')
    .split('\n')
    .filter((line) => !isMediaNote(line))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 只在提示行里挑出「还缺素材」的那几行，用于前端展示 */
function mediaNotes(text) {
  return String(text || '')
    .split('\n')
    .filter((line) => isMediaNote(line))
    .map((line) => line.trim());
}

/** 列出某个目录下所有已落盘的 mp4（含 _raw 原件），按修改时间倒序 */
function walkVideos(videoDir, limit = 4000) {
  const out = [];
  if (!videoDir || !fs.existsSync(videoDir)) return out;
  const walk = (dir, depth) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      return;
    }
    for (const ent of entries) {
      if (out.length >= limit) return;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (depth < 2) walk(full, depth + 1);
        continue;
      }
      if (!/\.mp4$/i.test(ent.name)) continue;
      let st;
      try {
        st = fs.statSync(full);
      } catch (e) {
        continue;
      }
      out.push({ path: full, size: st.size, mtime: st.mtimeMs, raw: /_raw\.mp4$/i.test(ent.name) });
    }
  };
  walk(videoDir, 0);
  out.sort((a, b) => b.mtime - a.mtime);
  return out;
}

const SIZE_TOLERANCE = 65536;

/** 按消息里声明的体积找回本地视频：先找播放件，再退到原始上传件 */
function pickBySize(files, expect, rawExpect, preferRaw = true) {
  if (!Array.isArray(files) || !files.length) return null;
  // 优先取微信原始视频（*_raw.mp4）：画质最好，体积常是转码版的十倍以上
  if (preferRaw && rawExpect) {
    const hit = files.find((f) => f.raw && Math.abs(f.size - rawExpect) <= SIZE_TOLERANCE);
    if (hit) return hit;
  }
  if (expect) {
    const hit = files.find((f) => !f.raw && Math.abs(f.size - expect) <= SIZE_TOLERANCE);
    if (hit) return hit;
  }
  if (rawExpect) {
    const hit = files.find((f) => f.raw && Math.abs(f.size - rawExpect) <= SIZE_TOLERANCE);
    if (hit) return hit;
  }
  return null;
}

module.exports = { stripMediaNotes, mediaNotes, isMediaNote, walkVideos, pickBySize };
