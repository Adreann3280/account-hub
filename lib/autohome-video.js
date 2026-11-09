'use strict';
// Local preparation only. Never overwrites the source or calls a platform API.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const VERSION = 'autohome-sdr-v1';
const pending = new Map();
let encoderTail = Promise.resolve();

function binaries() {
  const ffmpeg = process.env.AH_FFMPEG_PATH || require('ffmpeg-static');
  const ffprobe = process.env.AH_FFPROBE_PATH || require('ffprobe-static').path;
  if (!ffmpeg || !ffprobe || !fs.existsSync(ffmpeg) || !fs.existsSync(ffprobe)) {
    throw new Error('缺少视频预检工具，请运行 npm install 后重试；已阻止上传原文件');
  }
  return { ffmpeg, ffprobe };
}

function run(binary, args, timeout = 120000) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, timeout);
    child.stdout.on('data', b => { stdout = (stdout + b).slice(-2 * 1024 * 1024); });
    child.stderr.on('data', b => { stderr = (stderr + b).slice(-16000); });
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => {
      clearTimeout(timer);
      if (timedOut) reject(new Error('视频预处理超时，已停止上传，请缩短视频或稍后重试'));
      else if (code !== 0) reject(new Error('视频无法完整解码或转换失败，请重新导出源视频：' + stderr.trim().slice(-700)));
      else resolve(stdout);
    });
  });
}

async function probe(file, tools) {
  return JSON.parse(await run(tools.ffprobe, ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file]));
}

function inspect(info) {
  const streams = info.streams || [];
  const videos = streams.filter(s => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic));
  const v = videos[0];
  const duration = Number(info.format && info.format.duration) || Number(v && v.duration);
  if (!v || !(v.width > 0 && v.height > 0) || !(duration > 0 && Number.isFinite(duration))) {
    throw new Error('未读到有效视频画面或时长，已阻止上传，请重新导出完整视频');
  }
  if (v.color_transfer === 'smpte2084' || v.color_transfer === 'arib-std-b67' ||
      (v.side_data_list || []).some(s => /DOVI|Dolby Vision|HDR Dynamic/i.test(s.side_data_type || ''))) {
    throw new Error('检测到 HDR / 杜比视界视频，请先导出 SDR（Rec.709）版本再上传，避免转码失败或颜色异常');
  }
  return { v, duration, audio: streams.find(s => s.codec_type === 'audio') };
}

function encodeArgs(source, output, info) {
  const { v } = inspect(info);
  // Bound both landscape and portrait to 1080p, without cropping or upscaling.
  const filter = "scale=w='if(gte(iw,ih),min(1920,iw),min(1080,iw))':h='if(gte(iw,ih),min(1080,ih),min(1920,ih))':force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1,fps=30,format=yuv420p";
  return ['-hide_banner', '-nostdin', '-v', 'error', '-xerror', '-err_detect', 'explode', '-i', source,
    '-map', '0:' + v.index, '-map', '0:a:0?', '-sn', '-dn', '-map_metadata', '-1', '-map_chapters', '-1',
    '-vf', filter, '-c:v', 'libx264', '-preset', 'fast', '-crf', '18', '-profile:v', 'high', '-level:v', '4.1',
    '-threads', '2', '-maxrate', '12M', '-bufsize', '24M', '-g', '60',
    '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2',
    '-avoid_negative_ts', 'make_zero', '-movflags', '+faststart', '-f', 'mp4', '-n', output];
}

async function verify(file, tools, expectedDuration) {
  const info = await probe(file, tools);
  const { v, audio, duration } = inspect(info);
  if (v.codec_name !== 'h264' || v.pix_fmt !== 'yuv420p' || (audio && audio.codec_name !== 'aac') ||
      !(info.format.format_name || '').split(',').includes('mp4') ||
      Math.abs(duration - expectedDuration) > Math.max(1, expectedDuration * 0.01)) {
    throw new Error('兼容版视频复检未通过，已阻止上传，请重新导出视频');
  }
  // Decode every frame/audio packet: a readable header alone cannot prove integrity.
  await run(tools.ffmpeg, ['-hide_banner', '-nostdin', '-v', 'error', '-xerror', '-err_detect', 'explode',
    '-i', file, '-map', '0:v:0', '-map', '0:a:0?', '-f', 'null', '-'], 2 * 60 * 60 * 1000);
  const stat = await fs.promises.stat(file);
  if (!stat.size || stat.size > 2048 * 1048576 || duration > 1800) throw new Error('兼容版超过当前汽车之家大小或时长限制，已阻止上传');
  return { path: file, name: path.basename(file), sizeMB: Math.round(stat.size / 10485.76) / 100,
    width: v.width, height: v.height, durationSec: duration };
}

async function prepareVideo(source, cacheDir) {
  const tools = binaries();
  const info = await probe(source, tools);
  const { duration } = inspect(info);
  const hash = crypto.createHash('sha256').update(VERSION);
  for await (const chunk of fs.createReadStream(source)) hash.update(chunk);
  const dir = path.resolve(cacheDir);
  const target = path.join(dir, hash.digest('hex') + '.mp4');
  if (pending.has(target)) return pending.get(target);
  const task = encoderTail.catch(() => {}).then(async () => {
    await fs.promises.mkdir(dir, { recursive: true });
    if (fs.existsSync(target)) {
      try { return { ...(await verify(target, tools, duration)), reused: true }; }
      catch (_) { await fs.promises.unlink(target); }
    }
    const temp = path.join(dir, crypto.randomUUID() + '.partial.mp4');
    try {
      await run(tools.ffmpeg, encodeArgs(source, temp, info), 2 * 60 * 60 * 1000);
      const verified = await verify(temp, tools, duration);
      await fs.promises.rename(temp, target);
      return { ...verified, path: target, name: path.basename(target), reused: false };
    } finally {
      await fs.promises.unlink(temp).catch(() => {});
    }
  });
  encoderTail = task.catch(() => {});
  pending.set(target, task);
  try { return await task; } finally { pending.delete(target); }
}

function classifyProcessingText(text) {
  const lines = String(text || '').split(/[\r\n]+/).map(s => s.trim())
    .filter(s => s && !/^(如果|若|如遇|遇到|支持|温馨提示|注意[：:]|视频格式)/.test(s));
  const s = lines.join('\n');
  let hit = /(?:转码|视频处理|视频解析|上传)(?:(?:发生|出现)(?:了)?)?(?:失败|错误|异常|出错)|视频(?:文件)?(?:已损坏|损坏|无法解析)|不支持(?:的)?(?:视频|编码|格式)/.exec(s);
  if (hit) return { state: 'failed', detail: hit[0] };
  hit = /转码中|正在转码|等待转码|转码排队|排队中|视频处理中|视频解析中|上传中|正在上传|等待上传/.exec(s);
  if (hit) return { state: 'processing', detail: hit[0] };
  hit = /(?:^|\n)(?:视频转码(?:成功|完成)|转码(?:成功|完成)|视频处理完成|视频解析(?:成功|完成)|视频已就绪)(?=$|[，,。！!\n])/.exec(s);
  if (hit) return { state: 'ready', detail: hit[0].trim() };
  return { state: 'unknown', detail: '未取得明确的转码完成状态' };
}

// The current creator editor has no "transcode complete" label. Its cover
// picker uses this read-only API to obtain server-generated video frames.
// A local/blob player or the SDK's upload-success event cannot prove processing.
async function readProcessingFrames(page, timeoutMs = 5000, { uploaderId = '', fileName = '' } = {}) {
  try {
    const url = new URL(page.url());
    if (url.origin !== 'https://creator.autohome.com.cn' || url.pathname !== '/web/publish/video') return null;
    return await page.evaluate(async ({ timeout, uploaderId, fileName }) => {
      if (location.origin !== 'https://creator.autohome.com.cn' || location.pathname !== '/web/publish/video') return null;
      const visible = el => el.getClientRects().length && getComputedStyle(el).visibility === 'visible' &&
        (!el.checkVisibility || el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }));
      const readStates = () => Array.from(document.querySelectorAll('[class*="comps_uploadProgress__"][data-uploadstatus]'))
        .filter(visible).map(el => el.getAttribute('data-uploadstatus'));
      const states = readStates();
      if (states.includes('failure')) return { state: 'failed', detail: '平台视频上传失败' };
      if (states.includes('uploading') || states.includes('interrupt')) return { state: 'processing', detail: '平台视频尚未上传完成' };
      if (!states.includes('success')) return null;
      // Bind replacement uploads to the SDK that received this task's drop.
      // Without a binding, ambiguous previous SDK instances cannot confirm it.
      const uploaderKeys = { '#browser_0': 'browser_0_', '#uploader_0': 'browser_0_',
        '#browser_1': 'browser_1_', '#uploader_1': 'browser_1_' };
      if (uploaderId && !uploaderKeys[uploaderId]) return null;
      const uploaders = (uploaderId ? [window[uploaderKeys[uploaderId]]] : [window.browser_0_, window.browser_1_])
        .filter(uploader => uploader && uploader.info &&
          (!fileName || uploader.info.file && uploader.info.file.name === fileName));
      const mids = [...new Set(uploaders
        .map(uploader => String(uploader && uploader.info && uploader.info.vid || ''))
        .filter(mid => /^\d+$/.test(mid)))];
      if (mids.length !== 1) return null;
      const selected = uploaders.filter(uploader => String(uploader.info.vid || '') === mids[0])
        .map(uploader => ({ uploader, info: uploader.info, file: uploader.info.file }));
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeout);
      try {
        const headers = { accept: 'application/json' };
        const token = localStorage.getItem('__CREATRO_OA_TOKEN__');
        if (token) headers.Authorization = token;
        const response = await fetch('/openapi/content-api/video/frames?mid=' + encodeURIComponent(mids[0]),
          { credentials: 'include', headers, signal: controller.signal });
        if (!response.ok) return null;
        const json = await response.json();
        const frames = json && json.returncode === 0 && json.result;
        if (!frames || frames.status !== 0 || !Array.isArray(frames.images) ||
            !frames.images.some(image => typeof image === 'string' && /^(?:https?:)?\/\//i.test(image))) return null;
        const currentStates = readStates();
        if (!currentStates.length || currentStates.some(state => state !== 'success') ||
            selected.some(item => item.uploader.info !== item.info || item.info.file !== item.file ||
              String(item.info.vid || '') !== mids[0])) return null;
        return { state: 'ready', detail: '平台已生成视频帧，视频处理完成' };
      } catch (_) { return null; }
      finally { clearTimeout(timer); }
    }, { timeout: timeoutMs, uploaderId, fileName });
  } catch (_) { return null; }
}

async function waitForProcessing(page, { timeoutMs = 90000, stepMs = 1500, uploaderId = '', fileName = '' } = {}) {
  const end = Date.now() + timeoutMs;
  let result = { state: 'unknown', detail: '无法读取转码状态' };
  let nextFramesAt = 0;
  do {
    const texts = await Promise.all(page.frames().map(frame => frame.evaluate(() => {
      if (!document.body) return '';
      // Editor text and hidden/stale panels cannot provide processing evidence.
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      const lines = [];
      let node;
      while ((node = walker.nextNode())) {
        const el = node.parentElement;
        if (!el || !node.textContent.trim() || el.closest('input,textarea,[contenteditable]:not([contenteditable="false"]),.ql-editor,.ProseMirror,.w-e-text,.w-e-text-container,script,style,[hidden],[aria-hidden="true"]')) continue;
        if (!el.getClientRects().length || getComputedStyle(el).visibility !== 'visible') continue;
        lines.push(node.textContent.trim());
      }
      return lines.join('\n');
    }).catch(() => '')));
    result = classifyProcessingText(texts.join('\n'));
    if (result.state === 'failed' || result.state === 'ready') return result;
    if (result.state === 'unknown' && Date.now() >= nextFramesAt) {
      const frames = await readProcessingFrames(page, Math.max(1, Math.min(5000, end - Date.now())), { uploaderId, fileName });
      if (frames) result = frames;
      if (result.state === 'failed' || result.state === 'ready') return result;
      nextFramesAt = Date.now() + 10000;
    }
    if (Date.now() >= end) break;
    await page.waitForTimeout(stepMs);
  } while (Date.now() < end);
  return result;
}

module.exports = { prepareVideo, classifyProcessingText, readProcessingFrames, waitForProcessing, encodeArgs, inspect };
