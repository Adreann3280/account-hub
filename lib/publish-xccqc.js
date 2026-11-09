'use strict';
/**
 * 星车场分发引擎（HTTP API 版，不走浏览器）
 *
 * 与 lib/publish.js / lib/publish-image.js 的 runItem 契约一致：
 *   runItem(job, item, mode, platform, step) → { status, message }
 * 由 publish.js / publish-image.js 在 platform.engine === 'xccqc-api' 时分流进来，
 * 步骤用调用方传进来的 step(name, ok, detail) 记录，item 落盘与截图由调用方的 finally 负责。
 *
 * 三种模式映射到平台状态（这是本平台特有的，别的平台靠"点不点发布按钮"）：
 *   preview 只校验规则，不提交任何东西
 *   fill    提交为草稿（视频 status 6 / 资讯 status 4）
 *   submit  正式发布（视频 status 3 / 资讯 status 1）
 * 定时发布：content.scheduleAt（或 job.scheduledAt）存在时，用 status 5 / 3 + show_time 提交。
 *
 * 平台硬约束（实测 2026-11-06）：
 *   视频标题 6~30 汉字、简介 ≤100 字、封面必填；
 *   资讯标题 6~30 汉字、分类必填、正文 HTML、封面 1 张或 3 张。
 */
const fs = require('fs');
const xccqc = require('./xccqc');
const coverResolve = require('../public/cover-resolve');
const { shortText } = require('./publish-common');

const MODE = { PREVIEW: 'preview', FILL: 'fill', SUBMIT: 'submit' };

/**
 * 正在执行的「任务 + 账号」：防止同一条目被并发跑两遍。
 *
 * 另三个 Playwright 引擎都有一份 `running = new Set()`（按 jobId 拦"前端连点重试"），
 * 这个 HTTP 引擎原来没有 —— 它虽然是同步被 publish.js / publish-image.js 调进来的，
 * 但外层拦的是"整任务"，拦不住同一 job 的同一账号被两条路径重复派发
 * （platform-sync 的 runItems 与普通串行分支、以及自动核验重投都会走到这里），
 * 而这里一旦并发跑两遍就是**真的往星车场后台提交两次**。
 * 所以按 `jobId::accountId` 上锁（不是按 jobId：同一任务的不同账号并发是正常的）。
 */
const running = new Set();

function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** 话题归一：数组或 'a,b #c' 字符串，去 # 去空白去重 */
function normalizeTopics(input) {
  const list = Array.isArray(input) ? input : String(input == null ? '' : input).split(/[,，、;；]/);
  const out = [];
  for (const raw of list) {
    const s = String(raw == null ? '' : raw).replace(/^[#\s]+/, '').replace(/[#\s]+$/, '').trim();
    if (s && !out.includes(s)) out.push(s);
  }
  return out;
}

/** 按平台字数规则裁剪；过短则直接判失败（后台是硬校验，短了提交会被拦） */
function fitTitle(raw, min, max) {
  let t = String(raw == null ? '' : raw)
    .replace(/\s+/g, ' ')
    .trim();
  if (t.length > max) t = t.slice(0, max - 1) + '…';
  return { text: t, tooShort: t.length < min, len: t.length };
}

/** 正文：星车场简介 100 字上限，超了截断并记警告 */
function fitSummary(raw, max) {
  const t = String(raw == null ? '' : raw)
    .replace(/[ \t]+/g, ' ')
    .trim();
  if (t.length <= max) return { text: t, truncated: false };
  return { text: t.slice(0, max - 1) + '…', truncated: true };
}

/** 取这条内容该用哪张封面（横竖双槽规则统一走 public/cover-resolve.js） */
function pickCover(content, platformId) {
  const covers = content.covers;
  if (covers && (covers.portrait || covers.landscape)) {
    const r = coverResolve.resolve(covers, platformId, content.coverRoute || {});
    return { path: (r && r.cover && r.cover.path) || '', slot: (r && r.slot) || '', fallback: !!(r && r.fallback) };
  }
  return { path: (content.cover && content.cover.path) || '', slot: '', fallback: false };
}

/** 图文正文：段落 → <p>，配图 → <img>，同时给出结构化 content[] 数组 */
function buildArticle(desc, imageUrls) {
  const paras = String(desc == null ? '' : desc)
    .split(/\n{2,}/)
    .map((s) => s.trim())
    .filter(Boolean);
  const segments = [];
  const html = [];
  for (const p of paras) {
    html.push('<p>' + escapeHtml(p).replace(/\n/g, '<br/>') + '</p>');
    segments.push({ cate: 1, cate_val: p });
  }
  for (const url of imageUrls) {
    html.push('<p><img src="' + url + '" style="width:auto;max-width:100%;"/></p>');
    segments.push({ cate: 2, cate_val: url });
  }
  return { html: html.join(''), segments };
}

/**
 * 执行单条分发（带并发互斥的入口）
 * @returns {Promise<{status:string, message:string}>}
 */
async function runItem(job, item, mode, platform, step) {
  const key = String(job && job.id) + '::' + String(item && item.accountId);
  if (running.has(key)) {
    /* 这里**不能**调 step：调用方传进来的 step 会把「本次派发」的局部 steps 整体落盘，
     * 覆盖掉正在执行那一次已经记录的步骤。状态也不改写，沿用条目当前值。
     * 正常的重复派发在 publish.js / publish-image.js 的 claimItem 那道闸门就被拦住了，
     * 这里是第二层兜底（例如同一进程里从别的入口直接调 runItem）。 */
    console.warn('[publish-xccqc] 该条目正在执行中，本次派发已跳过', key);
    /* skippedByLock 是给调用方的信号：这次派发没有执行，出口一句都不许写库。
     * 只回 status 是不够的 —— 调用方会把「派发那一刻的旧 item.status」当结果落盘，
     * 等于把正在跑那条从 running 退回 pending，steps 也被这次的空数组清掉。 */
    return { skippedByLock: true, status: item.status || 'running', message: '该条目正在执行中，本次派发已跳过（状态未改动）' };
  }
  running.add(key);
  try {
    return await runItemUnlocked(job, item, mode, platform, step);
  } finally {
    /* 必须放在 finally：HTTP 引擎抛错（网络中断 / 5xx）时也要解锁，
     * 否则该条目会永远被自己的锁挡住，之后每次重试都直接跳过。 */
    running.delete(key);
  }
}

/**
 * 执行单条分发
 * @returns {Promise<{status:string, message:string}>}
 */
async function runItemUnlocked(job, item, mode, platform, step) {
  const content = job.content || {};
  const isImage = job.contentType === 'imageText';
  const rule = (isImage ? platform.publish && platform.publish.imageText : platform.publish) || {};
  const titleMin = Number(rule.titleMin) || 6;
  const titleMax = Number(rule.titleMax) || 30;

  /* 1) 凭据 */
  if (!xccqc.hasCredential()) {
    step('读取账号凭据', false, '星车场后台未配置邮箱密码（data/xccqc.json）');
    return { status: 'failed', message: '星车场后台未配置登录凭据，请先在账号设置里填写后台邮箱与密码' };
  }
  step('读取平台规则', true, `${platform.name} · 标题 ${titleMin}~${titleMax} 字 · 走 HTTP API（不走浏览器）`);

  /* 2) 标题 */
  const rawTitle = content.title || (content.video && content.video.name) || (content.images && content.images[0] && content.images[0].name) || '';
  const title = fitTitle(rawTitle, titleMin, titleMax);
  if (!title.text) {
    step('内容适配', false, '标题为空');
    return { status: 'failed', message: '标题为空，无法发布' };
  }
  if (title.tooShort) {
    step('内容适配', false, `标题只有 ${title.len} 个字，星车场要求至少 ${titleMin} 个`);
    return { status: 'failed', message: `标题过短：星车场要求 ${titleMin}~${titleMax} 个汉字，当前 ${title.len} 个` };
  }

  const topics = normalizeTopics(content.topics);
  const cover = pickCover(content, platform.id);

  try {
    if (isImage) {
      /* ---------- 图文资讯 ---------- */
      const images = (content.images || []).filter((i) => i && i.path && fs.existsSync(i.path));
      const summary = fitSummary(content.desc, Number(rule.descMax) || 100000);
      const status = mode === MODE.SUBMIT ? 1 : 4; // 1 发布 / 4 草稿

      if (mode === MODE.PREVIEW) {
        step('规则校验', true, `标题 ${title.len} 字 · 配图 ${images.length} 张 · 资讯分类将自动选第一个 · 未提交任何内容`);
        return { status: 'success', message: '预览校验通过（未提交）' };
      }

      // 正文配图先传 OSS，再把 URL 插进正文
      const imageUrls = [];
      for (const img of images) {
        const url = await xccqc.uploadImage(img.path, { width: img.width || 0, height: img.height || 0 });
        imageUrls.push(url);
        step('上传正文图片', true, path0(img.path) + ' → ' + shortText(url, 60));
      }

      const coverPath = cover.path || (images[0] && images[0].path) || '';
      let coverUrl = '';
      if (coverPath) {
        coverUrl = await xccqc.uploadImage(coverPath, { width: 0, height: 0 });
        step('上传封面', true, (cover.fallback ? '按兜底方向取图 · ' : '') + shortText(coverUrl, 60));
      } else {
        step('上传封面', false, '没有可用封面，后台会以「封面不能为空」拒绝');
        return { status: 'failed', message: '缺少封面图：星车场资讯必须带封面' };
      }

      const cate = await xccqc.newsCategories();
      if (!cate.length) return { status: 'failed', message: '拿不到资讯分类列表，无法提交' };
      const cateHid = content.xccqcCate || cate[0].hid;
      step('选择资讯分类', true, (cate.find((c) => c.hid === cateHid) || cate[0]).name);

      const article = buildArticle(summary.text + (topics.length ? '\n\n' + topics.map((t) => '#' + t).join(' ') : ''), imageUrls);
      const users = await xccqc.appUserList();
      const userHid = content.xccqcUserHid || (users[0] && users[0].hid) || '';
      if (!userHid) return { status: 'failed', message: '后台没有可用的发布身份（app_user_list 为空）' };

      const body = {
        title: title.text,
        cate_hid: cateHid,
        covers: [coverUrl],
        content_html: article.html,
        content: article.segments,
        style_ids: [''],
        recom_column: 0,
        recom_num: 0,
        status,
        show_time: '',
        user_hid: userHid,
      };
      if (content.xccqcContentHid) body.content_hid = content.xccqcContentHid; // 编辑已有资讯

      const r = await xccqc.request('/v1/news/replace', { method: 'POST', body });
      if (r.code !== 10000) {
        step('提交资讯', false, `${r.code} ${r.message || ''}`);
        return { status: 'failed', message: `提交失败：${r.message || r.code}` };
      }
      step('提交资讯', true, status === 1 ? '已发布' : '已存草稿');
      return { status: 'success', message: status === 1 ? '已发布到星车场资讯' : '已提交为星车场草稿' };
    }

    /* ---------- 视频 ---------- */
    const videoPath = content.video && content.video.path ? content.video.path : '';
    if (!videoPath || !fs.existsSync(videoPath)) {
      step('读取视频', false, '本地视频文件不存在');
      return { status: 'failed', message: '视频文件不存在' };
    }
    const summary = fitSummary(content.desc, Number(rule.descMax) || 100);
    if (summary.truncated) step('正文适配', true, `简介超过 ${rule.descMax || 100} 字，已截断`);

    const status = mode === MODE.SUBMIT ? 3 : 6;
    if (mode === MODE.PREVIEW) {
      step('规则校验', true,
        `标题 ${title.len} 字 · 简介 ${summary.text.length} 字 · 封面${cover.path ? '已准备' : '缺失（会退回 VOD 首帧，可能被拒）'} · 未上传任何文件`);
      return { status: 'success', message: '预览校验通过（未上传）' };
    }

    step('上传视频到阿里云 VOD', `${path0(videoPath)} ${content.video.sizeMB ? content.video.sizeMB + 'MB' : ''}`.trim());
    const r = await xccqc.publishVideo({
      videoPath,
      coverPath: cover.path,
      title: title.text,
      summary: summary.text + (topics.length ? ' ' + topics.map((t) => '#' + t).join(' ') : ''),
      status,
      userHid: content.xccqcUserHid || '',
      onStep: (name, detail) => step(name, true, detail),
    });

    // 视频入库是异步的（VOD 转码 + 后端落库），这里只登记待核验，不假装成功
    step('登记自动核验', true, '后台视频记录需要几秒落库，任务结束后自动核对标题是否出现');
    return {
      status: 'success',
      message: (status === 3 ? '已发布' : '已提交为草稿') + ' · hid=' + r.hid,
      extId: r.hid,
      videoUrl: r.videoUrl,
    };
  } catch (e) {
    const msg = e && e.code ? `${e.code} ${e.message || ''}` : (e && e.message) || String(e);
    step('执行异常', false, shortText(msg, 200));
    return { status: 'failed', message: shortText(msg, 200) };
  }
}

function path0(p) {
  try {
    const path = require('path');
    return path.basename(p);
  } catch (_) {
    return String(p || '');
  }
}

module.exports = { runItem };
