'use strict';
// Synthetic media + mocked publishing only. No real accounts, credentials or APIs.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { prepareVideo, classifyProcessingText, waitForProcessing, inspect } = require('../lib/autohome-video');
const { classifyPublishText } = require('../lib/publish');
const { engineFixture } = require('./test-distribute-continuation');

async function stateTests() {
  for (const [text, state] of [
    ['上传成功', 'unknown'], ['转码中', 'processing'], ['上传中 100%', 'processing'],
    ['转码完成', 'ready'], ['视频解析成功', 'ready'],
    ['转码失败', 'failed'], ['转码错误，请重新上传', 'failed'],
    ['转码发生错误', 'failed'],
    ['视频处理失败', 'failed'], ['视频文件损坏', 'failed'],
    ['转码完成\n转码失败', 'failed'], ['转码完成\n转码中', 'processing'],
    ['温馨提示：如遇转码失败请重试\n转码完成', 'ready'],
    ['转码完成后请填写标题', 'unknown'],
  ]) assert.equal(classifyProcessingText(text).state, state, text);
  assert.equal(classifyPublishText('提交成功\n转码失败').state, 'rejected');
  assert.equal(classifyPublishText('视频解析失败').state, 'rejected');
  let index = 0;
  const texts = ['转码中', '视频解析完成'];
  const page = { frames: () => [{ evaluate: async () => texts[Math.min(index++, texts.length - 1)] }], waitForTimeout: async () => {} };
  assert.equal((await waitForProcessing(page, { timeoutMs: 100, stepMs: 1 })).state, 'ready');
  assert.equal((await waitForProcessing({ frames: () => [{ evaluate: async () => '上传成功' }], waitForTimeout: async () => {} }, { timeoutMs: 1 })).state, 'unknown');
  assert.throws(() => inspect({ streams: [], format: { duration: 1 } }), /有效视频/);
  for (const transfer of ['smpte2084', 'arib-std-b67']) assert.throws(() => inspect({ streams: [{ codec_type: 'video', width: 1280, height: 720, color_transfer: transfer }], format: { duration: 1 } }), /HDR/);
  console.log('PASS status: upload start is not transcode completion; errors win; pending/unknown never succeed; HDR blocked');
}

async function engineTests() {
  for (const mode of ['fill', 'submit']) {
    for (const state of ['failed', 'processing', 'unknown']) {
      let prepared = 0, uploads = 0;
      const f = engineFixture('lib/publish.js', {
        platform: 'autohome', upload: async (_, file) => { uploads++; assert.equal(file, 'compatible.mp4'); },
        autohomeVideo: {
          prepareVideo: async () => { prepared++; return { path: 'compatible.mp4', name: 'compatible.mp4', sizeMB: 1, width: 1280, height: 720 }; },
          waitForProcessing: async () => ({ state, detail: 'fixture ' + state }),
        },
      });
      const job = f.create(mode + state, mode);
      await f.run(job.id);
      assert.equal(prepared, 1); assert.equal(uploads, 1);
      assert.equal(job.content.video.path, 'fixture.mp4', 'shared original must remain unchanged');
      assert.equal(job.items[0].status, state === 'failed' ? 'failed' : 'need_confirm');
      assert.equal(job.items[0].videoProcessing, state);
      assert.ok(!job.items[0].steps.some(s => s.name === '点击发布'), 'must stop before publish');
    }
  }
  const rejected = engineFixture('lib/publish.js', { platform: 'autohome', autohomeVideo: {
    prepareVideo: async () => { throw new Error('fixture corrupt video'); },
  } });
  const corrupt = rejected.create('corrupt', 'submit'); await rejected.run(corrupt.id);
  assert.equal(corrupt.items[0].status, 'failed'); assert.equal(rejected.opened.length, 0, 'preflight fails before opening an account');
  const preview = engineFixture('lib/publish.js', { platform: 'autohome' });
  const previewJob = preview.create('preview', 'preview'); await preview.run(previewJob.id);
  assert.equal(previewJob.items[0].status, 'need_confirm', 'preview must not encode or upload');
  const ready = engineFixture('lib/publish.js', { platform: 'autohome', autohomeVideo: {
    prepareVideo: async () => ({ path: 'compatible.mp4', name: 'compatible.mp4' }),
    waitForProcessing: async () => ({ state: 'ready', detail: '转码完成' }),
  } });
  const fill = ready.create('ready', 'fill'); await ready.run(fill.id);
  assert.match(fill.items[0].message, /已上传并填好/);
  let clicks = 0;
  const submit = engineFixture('lib/publish.js', { platform: 'autohome', click: async () => { clicks++; },
    mainText: () => clicks ? '发布成功' : '转码完成', autohomeVideo: {
      prepareVideo: async () => ({ path: 'compatible.mp4', name: 'compatible.mp4' }),
      waitForProcessing: async () => ({ state: 'ready', detail: '转码完成' }),
    } });
  const sent = submit.create('sent', 'submit'); await submit.run(sent.id);
  assert.equal(clicks, 1); assert.equal(sent.items[0].status, 'success', JSON.stringify(sent.items[0]));
  await submit.run(sent.id); assert.equal(clicks, 1, 'confirmed submission must never repeat');
  console.log('PASS engine: preflight failure before account open; failed/pending/unknown block submission; preview unchanged; ready fill');
}

async function pageTests() {
  const { chromium } = require('playwright-core');
  const executablePath = require('../lib/browser').EXEC.path;
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage();
    // Local blank page only; no persistent browser context, account, or network.
    await page.setContent('<input value="转码完成"><textarea>转码完成</textarea><div contenteditable="true">转码完成</div><div style="display:none">转码失败</div><div>上传成功</div>');
    assert.equal((await waitForProcessing(page, { timeoutMs: 1 })).state, 'unknown', 'editor contents and hidden errors cannot prove readiness');
    await page.setContent('<div style="display:none">转码失败</div><div role="status">视频转码完成</div>');
    assert.equal((await waitForProcessing(page, { timeoutMs: 1 })).state, 'ready');
    await page.setContent('<div>转码完成后请继续填写</div>');
    assert.equal((await waitForProcessing(page, { timeoutMs: 1 })).state, 'unknown', 'instructions are not a result');
    await page.setContent('<div>转码完成</div><div role="alert">转码发生错误，请重新上传</div>');
    assert.equal((await waitForProcessing(page, { timeoutMs: 1 })).state, 'failed');
    console.log('PASS isolated page: only visible status counts; authored text, instructions and hidden errors excluded');
  } finally { await browser.close(); }
}

async function mediaTests() {
  const ffmpeg = process.env.AH_FFMPEG_PATH || require('ffmpeg-static');
  const ffprobe = process.env.AH_FFPROBE_PATH || require('ffprobe-static').path;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-autohome-video-'));
  const cache = path.join(dir, 'cache');
  const exec = args => execFileSync(ffmpeg, ['-hide_banner', '-nostdin', '-v', 'error', ...args], { windowsHide: true, timeout: 60000 });
  const probe = file => JSON.parse(execFileSync(ffprobe, ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file], { windowsHide: true, encoding: 'utf8' }));
  const checksum = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  try {
    const source = path.join(dir, '源视频 带空格.mov');
    exec(['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24:duration=1', '-f', 'lavfi', '-i', 'sine=duration=1:sample_rate=44100',
      '-c:v', 'libx265', '-threads', '2', '-x265-params', 'log-level=error:pools=1', '-pix_fmt', 'yuv420p10le', '-c:a', 'pcm_s16le', source]);
    const before = checksum(source);
    const [a, b] = await Promise.all([prepareVideo(source, cache), prepareVideo(source, cache)]);
    assert.equal(a.path, b.path, 'concurrent accounts share one preparation');
    const info = probe(a.path), v = info.streams.find(s => s.codec_type === 'video'), audio = info.streams.find(s => s.codec_type === 'audio');
    assert.equal(v.codec_name, 'h264'); assert.equal(v.pix_fmt, 'yuv420p'); assert.equal(v.avg_frame_rate, '30/1');
    assert.equal(audio.codec_name, 'aac'); assert.equal(audio.sample_rate, '48000'); assert.equal(audio.channels, 2);
    assert.equal(v.width, 640); assert.equal(v.height, 360); assert.equal(checksum(source), before);
    const bytes = fs.readFileSync(a.path);
    assert.ok(bytes.indexOf(Buffer.from('moov')) < bytes.indexOf(Buffer.from('mdat')), 'faststart index before media');
    assert.equal((await prepareVideo(source, cache)).reused, true);
    fs.writeFileSync(a.path, 'corrupt cached output');
    assert.equal((await prepareVideo(source, cache)).reused, false, 'bad cache must be rebuilt');
    const portrait = path.join(dir, 'portrait.mp4');
    exec(['-f', 'lavfi', '-i', 'testsrc2=size=540x960:rate=60:duration=0.5', '-c:v', 'libx264', '-threads', '2', portrait]);
    const p = await prepareVideo(portrait, cache);
    assert.equal(p.width, 540); assert.equal(p.height, 960);
    assert.equal(probe(p.path).streams.filter(s => s.codec_type === 'audio').length, 0, 'silent input needs no fake audio');
    const rotated = path.join(dir, 'rotated.mp4');
    exec(['-display_rotation:v:0', '90', '-i', portrait, '-c', 'copy', rotated]);
    const rotatedResult = await prepareVideo(rotated, cache);
    assert.equal(rotatedResult.width, 960); assert.equal(rotatedResult.height, 540, 'phone rotation must be baked correctly');
    const uhd = path.join(dir, 'uhd.mp4');
    exec(['-f', 'lavfi', '-i', 'testsrc2=size=3840x2160:rate=10:duration=0.3', '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '2', uhd]);
    const scaled = await prepareVideo(uhd, cache);
    assert.equal(scaled.width, 1920); assert.equal(scaled.height, 1080);
    const hdr = path.join(dir, 'hdr.mp4');
    exec(['-f', 'lavfi', '-i', 'testsrc2=size=640x360:duration=0.3', '-c:v', 'libx264', '-threads', '2', '-color_trc', 'smpte2084', hdr]);
    await assert.rejects(prepareVideo(hdr, cache), /HDR/);
    const corrupt = path.join(dir, 'broken.mp4'); fs.writeFileSync(corrupt, 'not a movie');
    await assert.rejects(prepareVideo(corrupt, cache), /解码|转换失败/);
    // Keep a valid moov but destroy media packets: header-only probing would accept it.
    const damaged = path.join(dir, 'damaged.mp4'); const copy = fs.readFileSync(p.path);
    const mdat = copy.indexOf(Buffer.from('mdat')); copy.fill(0xff, mdat + 4, copy.length); fs.writeFileSync(damaged, copy);
    await assert.rejects(prepareVideo(damaged, cache), /解码|转换失败|复检/);
    assert.ok(!fs.readdirSync(cache).some(name => name.includes('.partial.')), 'failed conversion cleans partial files');
    const oldPath = process.env.AH_FFMPEG_PATH; process.env.AH_FFMPEG_PATH = path.join(dir, 'missing.exe');
    try { await assert.rejects(prepareVideo(source, cache), /缺少视频预检工具/); }
    finally { if (oldPath === undefined) delete process.env.AH_FFMPEG_PATH; else process.env.AH_FFMPEG_PATH = oldPath; }
    console.log('PASS media: real HEVC 10bit + PCM → H.264/AAC, CFR, faststart, portrait/silent, original preserved, dedup/cache repair, HDR/corruption/missing tools blocked');
  } finally {
    // dir is generated by mkdtemp, and all generated assets stay inside it.
    assert.ok(path.resolve(dir).startsWith(path.resolve(os.tmpdir()) + path.sep));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

(async () => { await stateTests(); await engineTests(); await pageTests(); await mediaTests(); })()
  .catch(e => { console.error(e); process.exitCode = 1; });
