'use strict';

// A request, filename, or enabled publish button proves selection, not completion.
const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;

function classifyUpload(snapshot, options = {}) {
  const text = typeof snapshot === 'string' ? snapshot : (snapshot && snapshot.text) || '';
  const lines = String(text).split(/[\r\n]+/).map(s => s.trim()).filter(s => s &&
    !/^(如果|若|如遇|遇到|支持|温馨提示|注意[：:]|视频格式)/.test(s) &&
    !/\.(mp4|mov|m4v|avi|mkv|webm|flv|wmv)(?:\s|$)/i.test(s));
  const status = lines.join('\n');
  let hit = /(?:上传|转码|视频处理|视频解析)(?:(?:发生|出现)(?:了)?)?(?:失败|错误|异常|出错)|视频(?:文件)?(?:已损坏|损坏|无法解析)/.exec(status);
  if (hit) return { state: 'failed', detail: hit[0] };
  hit = /上传中|正在上传|等待上传|上传暂停|已暂停|暂停上传|正在重试|转码中|正在转码|等待转码|转码排队|排队中|视频处理中|视频解析中/.exec(status);
  const progress = (snapshot && snapshot.progress) || [];
  const percentages = lines.flatMap(line => {
    if (!/^(?:\d+(?:\.\d+)?\s*%|(?:视频)?上传(?:进度)?[：:\s]*\d)/.test(line)) return [];
    return [...line.matchAll(/(\d+(?:\.\d+)?)\s*%/g)].map(m => Number(m[1]));
  });
  const values = [...progress, ...percentages].filter(v => Number.isFinite(v) && v >= 0 && v <= 100);
  const incomplete = values.find(v => v < 100);
  const bytes = [...status.matchAll(/(\d+(?:\.\d+)?)\s*(KB|MB|GB)\s*\/\s*(\d+(?:\.\d+)?)\s*(KB|MB|GB)/ig)]
    .find(m => Number(m[1]) * ({ KB: 1, MB: 1024, GB: 1048576 })[m[2].toUpperCase()] <
      Number(m[3]) * ({ KB: 1, MB: 1024, GB: 1048576 })[m[4].toUpperCase()]);
  if (hit || incomplete !== undefined || bytes) {
    return { state: 'uploading', detail: hit ? hit[0] : incomplete !== undefined ? '上传进度 ' + incomplete + '%' : bytes[0] };
  }
  /* 有的平台上传完成后**没有任何完成文案**（快手 2026-11-05 实测：状态文案只剩
   * 「预览封面 / 重新上传」，video 是 blob 本地预览，永远等不到"上传成功"）。
   * 这种平台必须显式打开开关（publish.upload.previewReady），否则不能拿本地预览当完成证据 ——
   * 别的平台在"刚选中文件、还没开始传"时也会渲染 blob 预览。
   * 开关打开时，仍要求：预览已就绪 + 同区出现「重新上传/更换视频」+ 页面没有上传中/失败文案。 */
  if (options.allowPreview && snapshot && snapshot.previewVideo === true) {
    return { state: 'ready', detail: '平台已渲染视频预览并出现「重新上传」（该平台没有上传完成文案）' };
  }
  // Status labels only: “上传完成后点击确认” is an instruction, not evidence.
  const ready = /^(?:(?:视频|文件)\s*)?(?:已(?:成功)?上传(?:成功|完成|完毕)?|上传(?:已)?(?:完成|成功|完毕)|转码(?:成功|完成)|视频转码(?:成功|完成)|视频处理完成|视频解析(?:成功|完成)|视频已就绪)(?=$|[\s，,。！!（(])/;
  const complete = lines.map(line => ready.exec(line)).find(Boolean);
  if (complete) return { state: 'ready', detail: complete[0] };
  if (values.length && values.every(v => v === 100)) return { state: 'ready', detail: '上传进度 100%' };
  if (snapshot && snapshot.uploadedVideo === true) return { state: 'ready', detail: '平台已确认视频上传并生成预览' };
  return { state: 'unknown', detail: '尚未检测到视频上传完成状态' };
}

// Runs inside a frame. Ignore editor contents, hidden templates and form fields.
function readUploadSnapshot(statusSelectors = {}) {
  if (!document.body) return { text: '', progress: [] };
  const excluded = 'input,textarea,[contenteditable]:not([contenteditable="false"]),.ql-editor,.ProseMirror,.w-e-text,.w-e-text-container,script,style,[hidden],[aria-hidden="true"]';
  const visible = el => el && !el.closest(excluded) && el.getClientRects().length &&
    getComputedStyle(el).visibility === 'visible' &&
    (!el.checkVisibility || el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }));
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const uploadContext = '[class*="upload" i],[class*="video" i],[role="progressbar"]';
  const runs = [];
  let node, previousNode, previousBlock;
  while ((node = walker.nextNode())) {
    const el = node.parentElement;
    if (!node.textContent.trim()) continue;
    if (!visible(el)) {
      // Never join a status through an editor or another excluded subtree.
      previousBlock = null;
      continue;
    }
    let block = el;
    // Inline spans often split “上传成功” or “100%” across text nodes.
    // Keep block boundaries and controls separate so unrelated labels cannot join.
    while (block !== document.body && !block.matches('button,a,label,[role="button"]') &&
      /^(inline|inline-block|inline-flex|inline-grid|contents)$/.test(getComputedStyle(block).display)) {
      block = block.parentElement;
    }
    let separated = block !== previousBlock;
    if (!separated && runs.length) {
      // A complete label beside a numeric progress span is two status fields.
      // Preserve that boundary, while still joining split words and “99” + “%”.
      // Without it, “上传成功” + “80%” would hide incomplete progress.
      const completeLabel = /^(?:(?:视频|文件)\s*)?(?:已(?:成功)?上传(?:成功|完成|完毕)?|上传(?:已)?(?:完成|成功|完毕)|转码(?:成功|完成)|视频转码(?:成功|完成)|视频处理完成|视频解析(?:成功|完成)|视频已就绪)$/;
      separated = completeLabel.test(runs[runs.length - 1].text.trim()) && /^\s*\d/.test(node.textContent);
    }
    if (!separated && previousNode) {
      const range = document.createRange();
      range.setStartAfter(previousNode);
      range.setEndBefore(node);
      separated = !!range.cloneContents().querySelector('br');
    }
    if (separated) runs.push({ text: node.textContent, el, block });
    else runs[runs.length - 1].text += node.textContent;
    previousNode = node;
    previousBlock = block;
  }
  const lines = runs.map(run => ({ ...run, text: run.text.trim() })).filter(run => {
    // A profile-completion meter elsewhere cannot prove video upload completion.
    if (!/^\d+(?:\.\d+)?\s*%$/.test(run.text)) return true;
    return !!run.el.closest(uploadContext) || (run.block !== document.body &&
      run.block.innerText.length < 160 && /视频|上传/.test(run.block.innerText));
  }).map(run => run.text);
  const progress = [];
  for (const el of document.querySelectorAll('progress,[role="progressbar"],[aria-valuenow]')) {
    if (!visible(el)) continue;
    const context = el.closest('[class*="upload"],[class*="Upload"],[class*="video"],[class*="Video"]') || el.parentElement;
    if (!context || !/上传|视频|upload|video/i.test(context.innerText + ' ' + context.className)) continue;
    const value = Number(el.tagName === 'PROGRESS' ? el.value : el.getAttribute('aria-valuenow'));
    const max = Number(el.tagName === 'PROGRESS' ? el.max : el.getAttribute('aria-valuemax') || 100);
    if (max > 0) progress.push(value / max * 100);
  }
  let uploadedVideo = false;
  // 本地 blob/data 预览 + 「重新上传」控件：默认不算完成（见上），只作为 previewVideo 线索返回，
  // 由平台开关（publish.upload.previewReady）决定是否采信。快手就是只有这种信号的平台。
  let previewVideo = false;
  // Some platforms remove their progress/completion labels after rendering the
  // uploaded preview. A loaded remote video plus a replacement control persists.
  // Local/blob/data previews, buttons and filenames alone are not completion.
  // 「重新上传」不一定挂在 button/label 上（快手是一个普通 div+span，class 里没有 replace/upload 字样），
  // 所以按"叶子节点文本完全相等"找，而不是按标签/类名找。
  const controls = 'button,a,label,p,i,em,strong,span,div,[role="button"],[class*="replace" i],[class*="reupload" i],[class*="upload" i]';
  const REPLACE = /^(?:重新上传|更换视频|替换视频|重传|重新选择(?:视频)?)$/;
  const hasReplace = (root) => {
    if (!root) return false;
    for (const el of root.querySelectorAll(controls)) {
      if (el.children.length > 1) continue;
      if (!REPLACE.test(String(el.innerText || '').trim())) continue;
      if (visible(el)) return true;
    }
    return false;
  };
  for (const video of document.querySelectorAll('video')) {
    const src = String(video.currentSrc || video.src || '');
    const localPreview = /^(?:blob:|data:)/i.test(src);
    if (!visible(video) || !(/^https?:\/\//i.test(src) || localPreview) || video.readyState < 2 || video.error) continue;
    let context = video.parentElement;
    let replace = false;
    for (let depth = 0; depth < 6 && context && context !== document.body; depth++, context = context.parentElement) {
      if (hasReplace(context)) { replace = true; break; }
    }
    // 快手（2026-11-05 实测）：「重新上传」在右侧手机预览壳**外面**，不在 video 祖先链里，
    // 只查祖先永远拿不到。blob 预览本身就是页面级证据，允许退到整页找一次
    // （是否采信仍由平台开关决定，默认不认）。
    if (!replace && localPreview) replace = hasReplace(document.body);
    if (!replace) continue;
    if (localPreview) previewVideo = true;
    else if (context && context.matches(uploadContext)) uploadedVideo = true;
    if (uploadedVideo) break;
  }
  // Explicit video-upload state is equally durable. Generic “success” classes
  // can describe a profile/cover field and must not be treated as video evidence.
  const attributes = ['data-video-upload-state', 'data-video-upload-status', 'data-upload-state', 'data-upload-status'];
  if (!uploadedVideo) for (const el of document.querySelectorAll(attributes.map(attr => '[' + attr + ']').join(','))) {
    if (!visible(el) || el.matches('button,a,label,[role="button"]')) continue;
    if (!el.matches('[class*="video" i]') && !el.hasAttribute('data-video-upload-state') && !el.hasAttribute('data-video-upload-status')) continue;
    if (attributes.some(attr => /^(?:success|successful|done|complete|completed|finished|uploaded)$/i.test(el.getAttribute(attr) || ''))) {
      uploadedVideo = true;
      break;
    }
  }
  // Some official uploaders use status attributes or icons without any text.
  // Only platform-configured, visible status controls can supply this evidence.
  const labels = { failed: '视频上传失败', uploading: '视频上传中', ready: '视频上传完成' };
  for (const state of Object.keys(labels)) {
    const selectors = statusSelectors[state] || [];
    if (selectors.some(selector => [...document.querySelectorAll(selector)].some(visible))) {
      lines.push(labels[state]);
    }
  }
  return { text: lines.join('\n'), progress, uploadedVideo, previewVideo };
}

async function waitForUploadComplete(page, { timeoutMs = DEFAULT_TIMEOUT_MS, stepMs = 1500, onProgress, allowPreview = false, statusSelectors = {} } = {}) {
  const started = Date.now();
  let result = { state: 'unknown', detail: '等待视频上传完成' };
  let readySamples = 0;
  do {
    if (page.isClosed && page.isClosed()) return { state: 'failed', detail: '上传页面已关闭，无法确认上传结果' };
    const snapshots = await Promise.all(page.frames().map(frame => frame.evaluate(readUploadSnapshot, statusSelectors).catch(() => null)));
    const readable = snapshots.filter(s => s && typeof s.text === 'string');
    result = classifyUpload({
      text: readable.map(s => s.text).join('\n'),
      progress: readable.flatMap(s => s.progress || []),
      uploadedVideo: readable.some(s => s.uploadedVideo === true),
      previewVideo: readable.some(s => s.previewVideo === true),
    }, { allowPreview });
    // Two consecutive complete samples prevent a transient label from confirming.
    readySamples = result.state === 'ready' ? readySamples + 1 : 0;
    if (onProgress) await onProgress(result);
    if (result.state === 'failed' || readySamples >= 2) return { ...result, ms: Date.now() - started };
    if (Date.now() - started >= timeoutMs) break;
    try {
      await page.waitForTimeout(Math.min(stepMs, Math.max(1, timeoutMs - (Date.now() - started))));
    } catch {
      /* 采样被打断有两种完全不同的原因，处置也不同：
       *   页面已被关闭  → 用户手动关了窗口 / 浏览器崩了，这条内容要人回去重新投；
       *   页面还在、只是这一次求值失败 → 页面在跳转或 SPA 在重建，可能下一秒就能读到。
       * 老版本一律写「上传页面已中断」，看日志分不清是哪种（2026-11-08 20:16 那次就查不出）。
       * 前缀「上传页面已中断」必须保留：page-risk 的 FATAL_RE 靠它判"环境级致命失败"。 */
      const waited = Math.round((Date.now() - started) / 1000);
      const closed = !!(page.isClosed && page.isClosed());
      return {
        state: 'failed',
        detail: '上传页面已中断，' + (closed ? '页面已被关闭' : '页面仍在但采样中断') +
          '（已等待 ' + waited + 's），无法确认上传结果',
        ms: Date.now() - started,
      };
    }
  } while (Date.now() - started < timeoutMs);
  return { state: 'timeout', detail: '等待视频上传完成超时：' + result.detail, ms: Date.now() - started };
}

module.exports = { classifyUpload, readUploadSnapshot, waitForUploadComplete };
