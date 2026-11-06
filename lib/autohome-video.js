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

async function waitForProcessing(page, { timeoutMs = 90000, stepMs = 1500 } = {}) {
  const end = Date.now() + timeoutMs;
  let result = { state: 'unknown', detail: '无法读取转码状态' };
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
    if (Date.now() >= end) break;
    await page.waitForTimeout(stepMs);
  } while (Date.now() < end);
  return result;
}

module.exports = { prepareVideo, classifyProcessingText, waitForProcessing, encodeArgs, inspect };
