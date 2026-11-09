'use strict';
/**
 * 三条 Playwright 发布链（视频 publish / 图文 publish-image / 文章 publish-article）
 * 的公共叶子函数。
 *
 * 为什么要有这个文件：这三份引擎原来是各写一份，辅助函数被逐字复制了 3 份，
 * 然后开始分叉 —— 同一个 pickSelector 出现三种语义（只取 .first()、isVisible 默认 true
 * 把隐藏元素判成可见、遍历 nth 但也要求可见），同名的 shortText 默认长度 200/160、
 * 截断时还差一个字符；shotPath 一边返回对象一边返回字符串。
 * 分叉的后果不是"代码不好看"，而是同一个缺陷要修三遍、且总有一处漏掉。
 *
 * 收录标准：**纯函数或仅依赖 page 的叶子操作**。耦合了业务步骤的（waitForForm /
 * bootPublishPage / finishItem / fillField）一律不收 —— 它们各自吃自己平台的
 * platform/rule 结构，抽出来只会多一层参数转发。
 *
 * 后续可抽：waitForForm / bootPublishPage / finishItem / fillField（需先有真实浏览器回归）。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
/* 与 lib/store.js 完全同一条规则（AH_DATA_DIR 优先，否则 <root>/data）。
 * 这里不 require('./store')：公共函数要保持"零仓库状态依赖"，
 * 否则任何把 store 换掉的测试沙箱（scripts/test-* 里的 vm fixture）都会
 * 因为这里偷偷连到真实库而拿到 null。 */
const DATA_DIR = process.env.AH_DATA_DIR || path.join(ROOT, 'data');

/* ---------------- 文本 ---------------- */

/**
 * 压空白 + 超长截断（带省略号）。
 *
 * 统一为 max=200：原文里 publish-article 默认 160、publish-xccqc 用 max-1 截断，
 * 同一个 helper 三个文件三种输出长度，日志对比时会误导（"这条标题为什么少一个字"）。
 * 截断规则定死为「保留 max 个字符 + …」，只是展示用，不影响任何落库字段。
 */
function shortText(s, max = 200) {
  const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max) + '…' : t;
}

/** 把任意 topics 输入（数组 / 逗号分隔字符串）规整成字符串数组 */
function parseTopics(input) {
  if (!input) return [];
  if (Array.isArray(input)) return input.map((t) => String(t).trim()).filter(Boolean);
  return String(input)
    .split(/[,，\s]+/)
    .map((t) => t.trim())
    .filter(Boolean);
}

/** 按平台话题写法生成 "#话题" / "#话题#" */
function formatTopics(list, style) {
  const rows = parseTopics(list)
    .map((t) => t.replace(/^#+/, '').replace(/#+$/, '').trim())
    .filter(Boolean);
  if (!rows.length) return '';
  return rows.map((t) => (style === 'hash-tight' ? '#' + t + '#' : '#' + t)).join(style === 'hash-tight' ? '' : ' ');
}

/**
 * 从 blocked 里取出第一条可读原因：兼容 true / {errors:[{message}]} / [{message}] 三种写法。
 * 视频链与图文链只差最后一句兜底文案，做成第三个参数（原来各写一份，改文案要改两处）。
 */
function blockedReason(blocked, warnings, fallbackText) {
  const fallback = fallbackText || '内容未通过该平台规则校验';
  if (blocked && typeof blocked === 'object') {
    const list = Array.isArray(blocked) ? blocked : blocked.errors || blocked.reasons || [];
    const first = Array.isArray(list) && list.length ? list[0] : null;
    if (first) {
      if (typeof first === 'string') return first;
      if (first.message) return String(first.message);
      if (first.msg) return String(first.msg);
    }
    if (blocked.message) return String(blocked.message);
  }
  if (typeof blocked === 'string' && blocked) return blocked;
  // 适配模块把"为什么不能发"写在 warnings 的 error 条目里，blocked 只给一个 true
  const warn = (Array.isArray(warnings) ? warnings : []).find(
    (w) => w && typeof w === 'object' && (w.level === 'error' || w.level === 'fatal')
  );
  if (warn && warn.message) return String(warn.message);
  return fallback;
}

/* ---------------- 保留页回收 ---------------- */

/**
 * 保留页登记表。
 *
 * 填写/提交结束后刻意保留窗口供人工接手（产品行为，不动它）。但账号的持久化
 * context 是常驻的：每轮任务都往里追加一张带编辑器的页面，10 个账号跑 3 轮就是
 * 30 个渲染进程 + 30 张页，最后 launchPersistentContext 会报 Target closed，
 * 或者 profile 被上一个进程锁住。所以"保留"要有上限：同一账号只留最近一张，
 * 下一轮任务开新页前先回收上一张。
 *
 * 三个引擎原来是三份一模一样的 Map + release 逻辑 + 注释，收在这里。
 */
function createRetainedPages() {
  const pages = new Map(); // accountId -> Page
  return {
    /** 登记"这个账号的最新一张保留页"（覆盖旧的句柄记录，旧页由调用方先行回收） */
    retain(accId, page) {
      if (!accId || !page) return false;
      pages.set(accId, page);
      return true;
    },
    /** 回收某个账号的保留页：先从表里摘掉再关，避免关页抛错留下坏句柄 */
    async release(accId) {
      const page = pages.get(accId);
      if (!page) return false;
      pages.delete(accId);
      await closePageQuietly(page);
      return true;
    },
    has(accId) {
      return pages.has(accId);
    },
    get(accId) {
      return pages.get(accId) || null;
    },
  };
}

/** 关页，任何异常都吞掉（关不掉的页不该改变任务结论） */
async function closePageQuietly(page) {
  if (!page || typeof page.close !== 'function') return false;
  try {
    if (typeof page.isClosed === 'function' && page.isClosed()) return false;
    await page.close();
    return true;
  } catch (e) {
    return false;
  }
}

/* ---------------- 页面操作原语 ---------------- */

/**
 * 按候选选择器列表，返回第一个"存在且（默认）可见"的 Locator；全不命中返回 null。
 *
 * 语义以 lib/publish.js 的版本为准（遍历 nth(i)，而不是只看 .first()）：
 * 平台页面里同名元素常有好几个（隐藏的备用框、弹窗里的另一份表单），
 * 只取 .first() 容易抓到一个永远填不进去的隐藏节点。
 *
 * 可见性默认要求，绝不默认 true —— publish-article 原来写的是
 * `isVisible().catch(() => true)`，evaluate 抛错时把隐藏元素判成可见，
 * 假阳性会把"选择器失效"伪装成"控件已找到"。
 * 确实需要接受隐藏/离屏节点时，在调用处显式传 `{ visible: false }`。
 *
 * @param {import('playwright').Page} page
 * @param {string[]} list 候选选择器
 * @param {{editable?:boolean, visible?:boolean}} [options]
 *        editable 只认可编辑控件（标题/正文框）；visible=false 关闭可见性检查
 */
async function pickSelector(page, list, { editable = false, visible = true } = {}) {
  const selectors = Array.isArray(list) ? list : [];
  for (const sel of selectors) {
    if (!sel) continue;
    try {
      const matches = page.locator(sel);
      const count = await matches.count();
      for (let i = 0; i < count; i++) {
        const loc = matches.nth(i);
        if (visible && !(await loc.isVisible().catch(() => false))) continue;
        if (editable && loc.isEditable && !(await loc.isEditable().catch(() => false))) continue;
        return loc;
      }
    } catch (e) {
      // 非法选择器 / 页面正在跳转，继续试下一个
    }
  }
  return null;
}

/** 截图，失败忽略（截图失败不该影响任务结论） */
async function snapshot(page, absPath) {
  try {
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    await page.screenshot({ path: absPath, timeout: 20000, fullPage: false });
    return true;
  } catch (e) {
    return false;
  }
}

/**
 * 截图落盘路径：data/uploads/<jobId>/<accountId>.png
 * @returns {{abs:string, rel:string}} rel 是相对项目根的正斜杠路径（前端直接当 URL 用）
 */
function shotPath(jobId, accountId) {
  const abs = path.join(DATA_DIR, 'uploads', String(jobId), String(accountId) + '.png');
  return { abs, rel: path.relative(ROOT, abs).replace(/\\/g, '/') };
}

/* ---------------- 表单探测 ---------------- */

/** 一组候选选择器里，命中数量最多的那个（0 表示都没命中） */
async function countSelectors(page, list) {
  let total = 0;
  for (const s of Array.isArray(list) ? list : []) {
    if (!s) continue;
    total = Math.max(total, await page.locator(s).count().catch(() => 0));
  }
  return total;
}

/**
 * preview 模式用的表单探测：只数元素，不上传不填写。
 *
 * 口径以 lib/publish.js 为准（files / titleCount / descCount / submitCount）。
 * 图文链额外要 imageCount，文章链要 body（正文编辑区靠 findArticleBody 判，不走选择器计数），
 * 这两项作为可选字段返回：传了 selectors.images 才有 imageCount，body 由文章链自己补。
 * 各链的 step 文案一字不动。
 *
 * @param {import('playwright').Page} page
 * @param {{title?:string[], desc?:string[], submit?:string[], images?:string[]}} selectors
 */
async function probeForm(page, selectors) {
  const sel = selectors || {};
  const files = await page.locator('input[type=file]').count().catch(() => 0);
  const titleCount = await countSelectors(page, sel.title);
  const descCount = await countSelectors(page, sel.desc);
  const submitCount = await countSelectors(page, sel.submit);
  const out = { files, titleCount, descCount, submitCount };
  if (Array.isArray(sel.images)) out.imageCount = await countSelectors(page, sel.images);
  return out;
}

/* ---------------- 判定辅助 ---------------- */

/**
 * 读页面正文文本（用于"提交前后对比"）。
 *
 * 提交后判成功/失败时，静态表单文案会造成假阳性：微博视频页默认就写着
 * 「请进行内容声明（必填）」，而 REJECTED_RE 里有「必填」—— 于是"已发布"被判成
 * "发布被拒"。解法不是从词表里删词（那会漏掉真实校验提示），而是在点发布**之前**
 * 先抓一次基线文本，采样时把"基线里也有的片段"当作静态文案排除。
 */
async function readBodyText(page, max = 4000) {
  try {
    return await page.evaluate((n) => (document.body ? document.body.innerText.slice(0, n) : ''), max);
  } catch (e) {
    return '';
  }
}

/**
 * 一段文本里第一次出现的、且**在基线里没出现过**的匹配片段。
 * 返回 '' 表示没有新证据（要么没命中，要么命中的都是提交前就存在的静态文案）。
 */
function freshMatch(text, baselineText, re) {
  const s = String(text == null ? '' : text);
  if (!s) return '';
  const baseline = String(baselineText == null ? '' : baselineText);
  let g;
  try {
    g = new RegExp(re.source, re.flags.indexOf('g') >= 0 ? re.flags : re.flags + 'g');
  } catch (e) {
    return '';
  }
  let m;
  while ((m = g.exec(s))) {
    const frag = String(m[0]);
    if (!frag.length) {
      g.lastIndex += 1;
      continue;
    }
    if (!baseline || baseline.indexOf(frag) < 0) return frag;
  }
  return '';
}

/* ---------------- 任务收尾 ---------------- */

/**
 * 按条目结果收敛任务终态。
 *
 * 原来三条链都是无条件写 status:'finished' —— 13 个账号全失败的任务在任务列表里
 * 看起来和全部成功一样，用户只能一条条点开看。这里按条目收敛：
 *   全部条目都硬失败（不是 success/skipped/need_confirm/paused）→ failed
 *   有条目停在分步断点上（paused）                              → paused
 *   有成功也有失败 / 全成功 / 全是待确认 / 空队列                 → finished
 * 任务级只新增了 paused 一个值（条目级的 paused 由 lib/publish-stages.js 写入），
 * 它只会在用户显式选了 breakAt 时出现，默认路径永远走不到。
 *
 * 注意 need_confirm **不算失败**：preview / fill 模式的产物按设计就停在 need_confirm，
 * 若把它当失败，默认的 preview 任务会整批标红 —— 那是比"全 finished"更糟的展示。
 */
function summarizeJobItems(items) {
  const list = Array.isArray(items) ? items : [];
  let success = 0;
  let failed = 0;
  let needConfirm = 0;
  let skipped = 0;
  let paused = 0; // 停在分步断点上等人：既不是失败，也不该让任务挂 finished
  let unresolved = 0; // pending / running：队列没跑完（异常提前退出），既不是成功也不是硬失败
  let other = 0; // 未知状态：保守按失败算
  for (const it of list) {
    const s = it && it.status;
    if (s === 'success') success += 1;
    else if (s === 'skipped') skipped += 1;
    else if (s === 'need_confirm') needConfirm += 1;
    else if (s === 'paused') paused += 1;
    else if (s === 'pending' || s === 'running') unresolved += 1;
    else {
      failed += 1; // failed / cancelled / undefined ...
      other += 1;
    }
  }
  return {
    total: list.length,
    success,
    failed,
    needConfirm,
    skipped,
    paused,
    unresolved,
    /* 空队列（重试时没有 pending 条目）不算失败，否则"点了重试什么都没发生"会变成一个红叉。
     * 停在断点上的条目不参与"全失败"判定，也不让任务收敛成 finished ——
     * 挂 finished 会让列表看起来"跑完了"，而实际上有一半流程根本没执行。 */
    status: list.length && failed === list.length
      ? 'failed'
      : paused > 0
        ? 'paused'
        : 'finished',
    // 只有"存在硬失败"才值得写 summary；纯 preview / fill 的 need_confirm 不写
    hasFailure: failed > 0 && other > 0,
  };
}

/**
 * 写条目状态，找不到条目时不再静默。
 *
 * store.updateJobItem 在条目已不存在（任务被删除 / 被重建）时返回 null，
 * 于是所有状态写入静默丢失、条目永远停在 running —— 而调用方完全不知情。
 * 只用在**最容易丢终态**的位置（finally 的 status/message/steps、runJob 收尾），
 * 其余 60 处调用保持原样：那里丢了也会有终态兜底，逐个检查只会让主流程噪声变大。
 *
 * store 作为参数传入而不是在这里 require('./store')：公共模块不持有仓库状态的引用，
 * 测试里的 vm 沙箱才能安全地把 store 换成桩（否则这里会悄悄连到真实库）。
 */
function updateItemOrWarn(store, jobId, accountId, patch) {
  const r = store.updateJobItem(jobId, accountId, patch);
  if (!r) {
    console.error('[publish] 条目已不存在，状态未写入', jobId, accountId, patch && patch.status);
  }
  return r;
}

/**
 * 条目级并发占位：同一个 jobId::accountId 只允许一个 runItem 在跑。
 *
 * 为什么必须卡在引擎最开头：runItem 进入正式流程前会先把条目重置成 running
 * （steps 清空、screenshot 置 null）。重复派发如果晚一步才拦，正在执行的那一次的
 * steps 已经被这次「重置」抹掉了，状态随后也会被后来者覆盖。
 * 所以判定必须发生在任何落盘之前 —— 这是互斥的第一层，引擎内部（如 xccqc）的锁是第二层。
 */
const itemClaims = new Set();
function claimItem(jobId, accountId) {
  const key = String(jobId) + '::' + String(accountId);
  if (itemClaims.has(key)) return false;
  itemClaims.add(key);
  return true;
}
function releaseItem(jobId, accountId) {
  itemClaims.delete(String(jobId) + '::' + String(accountId));
}

/**
 * 真正开跑前复核条目是否还该由本链发布。
 *
 * 「不同平台并行」之后多出一个旧串行编排下不存在的窗口：A 平台的发布页在 guard 阶段
 * 发现「同步到 B 平台、且目标账号就在本次任务里」，于是把 B 那条覆盖成
 * need_confirm + syncFromAccountId；而 B 那条可能已经派发出去、正排在视频上传队列里。
 * 它随后照常开跑，就变成「源账号同步发一次 + 目标账号直接发一次」的重复投稿。
 * 所以执行入口必须重新读一次库：已经不是 pending（或被覆盖成同步目标）就一个字都不写地让出。
 */
function itemStillDispatchable(store, jobId, accountId) {
  const job = store.getJob(jobId);
  const item = ((job && job.items) || []).find(row => row.accountId === accountId);
  return !!item && item.status === 'pending' && !item.syncFromAccountId;
}

/**
 * 把「写文本」的返回值翻成 steps detail 里的中文片段（视频/图文两条链共用）。
 *
 * 为什么值得单独一个函数：拟人输入走的哪一级（keydown / char-insert / bulk-insert）
 * 必须出现在步骤详情里，否则「降级成整段 insertText」在界面上和正常拟人输入长得一模一样，
 * 事后无法判断某次发布到底有没有留下逐字符按键痕迹。
 *
 * @param {string} how  'fill' | 'insertText' | 'human:<mode>' | 'human-failed:fill' …
 * @param {object|null} [report] humanType 的出参（{mode, chars, elapsed, keydowns}）
 * @returns {string} 拟人输入为「 · 拟人输入(keydown) 用时 41s，312 次按键」，否则「，写入方式 fill」
 */
function fillDetail(how, report) {
  const raw = String(how == null ? '' : how);
  if (raw.indexOf('human:') !== 0) return '，写入方式 ' + raw;
  const mode = raw.slice('human:'.length);
  const sec = report && report.elapsed ? Math.round(report.elapsed / 1000) + 's' : '';
  const keys = report && Number.isFinite(report.keydowns) ? report.keydowns : null;
  return ' · 拟人输入(' + mode + ')' +
    (sec ? ' 用时 ' + sec : '') +
    (keys != null && mode === 'keydown' ? '，' + keys + ' 次按键' : '');
}

module.exports = {
  shortText,
  parseTopics,
  formatTopics,
  blockedReason,
  createRetainedPages,
  closePageQuietly,
  pickSelector,
  snapshot,
  shotPath,
  probeForm,
  countSelectors,
  readBodyText,
  freshMatch,
  summarizeJobItems,
  updateItemOrWarn,
  claimItem,
  releaseItem,
  itemStillDispatchable,
  fillDetail,
};
