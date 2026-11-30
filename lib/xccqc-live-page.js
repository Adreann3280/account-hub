'use strict';
/**
 * 星车场直播「页面操作」通道 —— 封面图 + 新建直播在后台页面上完成
 *
 * 为什么这两步不走 API（其余步骤仍然走）：
 *   封面在 /v1/live/add 里只是一个已上传的 URL，页面上的上传控件才是后台真正的入口；
 *   更要紧的是**启用IM / 直播平台**这类开关 API 直连根本传不进去（启用IM 尤其，
 *   接口里没有对应字段），只能在页面上选。列表/详情/互动/上下播/删除/回放地址
 *   依旧走 lib/xccqc.js 的 HTTP 接口 —— 那条路快、稳、不占窗口。
 *
 * 登录态（实测 2026-11-11）：
 *   profile 里没有可复用的登录态，每次 browser.open 起的新会话都落回 #/login，
 *   所以每个流程自己登一次（约 10s）。登录页的 Vue 只认逐字输入：
 *   page.fill() 写完 v-model 不更新，点登录**连请求都不会发**，必须 click + type。
 *
 * hash 深链（实测）：goto(LIVE_URL) 之后必须 reload()，否则白屏/不渲染。
 *
 * 并发（2026-11-12 放开）：
 *   星车场是自建服务器，没有风控顾虑，用户明确要求"可以同时创建多条直播，不要一次一条排队"。
 *   所以这里**不做串行**：每个流程各自 browser.open(..., {newPage:true}) 拿一张独立 page，
 *   只有两个约束：
 *     1) 同时最多 MAX_CONCURRENT(=4) 个流程在跑，超出的**排队等**（不是拒绝）——
 *        这是机器资源保护（每张页要给 Vue2 后台渲染 + 传封面），不是风控；
 *     2) 「同标题 + 同开播时间」在 DEDUPE_TTL_MS(=10min) 内不允许重复提交 —— 目的是防
 *        "同一条直播被重复点成两条"，跟并发无关。不同标题/不同开播时间可以随便并发。
 */

const fs = require('node:fs');

const store = require('./store');
const browser = require('./browser');
const xccqc = require('./xccqc');

const LIVE_URL = 'https://admin.xccqc.net/#/liveManage/liveList';

/* 等待量级参考 scripts/probe-xccqc-live-*.js 里实测过的值（首屏 5s、点登录后 9s、进深链 reload 后 5s），
 * 其余按单步最长合理耗时给：后台是 Vue2 SPA，给少了就是稳定误判。
 * 合计上限约 4.5 分钟，在前端 8 分钟超时之内。 */
const PAGE_SETTLE_MS = 5000;
const LOGIN_WAIT_MS = 30000;
const LIST_READY_TIMEOUT_MS = 45000;
const DIALOG_TIMEOUT_MS = 25000;
const COVER_UPLOAD_TIMEOUT_MS = 90000;
const SUBMIT_TIMEOUT_MS = 90000;

/**
 * 主播固定为「星车场」(user_hid=d3568c3a9e5c45b7aa8d04e08395a028)。
 * 用户明确要求：所有新建直播都挂在这个主播名下，前端不再提供选人。
 * 后端也强制用它，不信前端传值 —— 主播填错是最难发现的脏数据
 * （直播会静默挂在别人名下，列表里看起来一切正常）。
 */
const FIXED_USER_HID = 'd3568c3a9e5c45b7aa8d04e08395a028';

/** 单选组：字段值 → 页面上单选的文案（来自 logs/xccqc-live-dialog.json 的真实结构） */
const SCREEN_TEXT = { 1: '横屏', 2: '竖屏' };
const CATE_TEXT = { 1: '推流', 2: '拉流' };
const RECORD_TEXT = { 1: '生成', 2: '不生成' };
const PLATFORM_TEXT = { 1: '主站', 2: 'h5直播活动' };
const IM_TEXT = { 1: '启用', 2: '禁用' };

/* ---------------- 并发槽 + 幂等锁 ---------------- */

/**
 * 并发上限：机器资源保护，不是风控。
 * 每个流程都要起一张页、跑完整的 Vue2 后台渲染 + 封面上传，4 张已经是老实测机器的舒适上限
 * （5 张以上开始出现封面缩略图等不到、登录 30s 超时的假失败）。
 * 超出的**排队等**——排队只是晚一点建，不是拒绝；星车场侧无风控，晚一点完全无所谓。
 */
const MAX_CONCURRENT = 4;
/**
 * 幂等窗口：同一个「标题 + 开播时间」在这么长时间内只允许提交一次。
 *
 * 10 分钟是**按最坏流程时长算的**，不是随手给的：PAGE_SETTLE 5s + 登录 30s + 列表 45s +
 * 弹窗 25s + 封面 90s + 提交 90s + settle ≈ 375s，再叠加并发排队（4 槽满了要等前面的跑完）
 * 只会更久。TTL 短于流程时长会出真正的漏洞：key 在流程还在跑的时候过期，第二次提交被放行，
 * 后台就真的建出两条一模一样的直播 —— 这正是幂等锁唯一要挡住的事。
 * 反过来 TTL 长一点没有副作用：流程成功时 key 本来也不该在窗口内被复用。
 */
const DEDUPE_TTL_MS = 10 * 60 * 1000;

let running = 0;
const slotWaiters = [];

/** 取一个并发槽；满了就返回一个等待中的 promise（排队，不拒绝） */
function acquireSlot() {
  if (running < MAX_CONCURRENT) {
    running += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => slotWaiters.push(resolve));
}

/** 还槽；有排队的就**同步**把槽直接转交过去（不先减再加，避免中间被新来的插队） */
function releaseSlot() {
  const next = slotWaiters.shift();
  if (next) {
    next();
    return;
  }
  running = Math.max(0, running - 1);
}

/**
 * 幂等锁：key = 「标题|开播时间」→ 过期时间戳。
 * 为什么是"按这一条直播"而不是全局单飞门：用户要连建多条，全局门会把第二条直接拒掉；
 * 真正危险的只有"同一条被重复提交"（前端 8 分钟 abort 后服务端仍在跑，用户又点一次）。
 */
const claimedKeys = new Map();

function dedupeKey(fields) {
  return String((fields && fields.title) || '').trim() + '|' + String((fields && fields.start_time) || '').trim();
}

function claimKey(key) {
  const now = Date.now();
  const expiresAt = claimedKeys.get(key);
  if (expiresAt && expiresAt > now) return false;
  claimedKeys.set(key, now + DEDUPE_TTL_MS);
  // 过期的 key 顺手清掉：长时间运行的服务不该被历史标题无限撑大内存
  if (claimedKeys.size > 200) {
    for (const [k, exp] of claimedKeys) if (exp <= now) claimedKeys.delete(k);
  }
  return true;
}

/** 流程失败时释放：让用户能用同样的标题/开播时间重试 */
function releaseKey(key) {
  claimedKeys.delete(key);
}

/* ---------------- 小工具 ---------------- */

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 错误文案里带上页面片段便于排查，但不能整段塞给前端 toast */
function shortText(s, max) {
  return String(s || '').replace(/\s+/g, ' ').trim().slice(0, max || 80);
}

function isLoginUrl(url) {
  return /#\/login/.test(String(url || ''));
}

/**
 * Playwright 的选择器失配是英文 TimeoutError（"locator.click: Timeout 15000ms exceeded"），
 * 原样抛出去会直接冲进前端 toast —— 用户看不懂，也不知道该干什么。
 * 这里只翻译超时类错误，本模块自己抛的中文错误原样返回；
 * 原始错误挂在 cause 上，排查时仍然能看到是哪个选择器、等了多少毫秒。
 */
function wrapTimeout(e, message) {
  const name = String((e && e.name) || '');
  const text = String((e && e.message) || '');
  if (!/Timeout/.test(name) && !/Timeout \d+ms exceeded/.test(text)) return e;
  const wrapped = new Error(message);
  wrapped.cause = e;
  return wrapped;
}

/** 账号取不到就抛明确错误，不要静默用第一个账号 */
function findAccount() {
  const acc = store.listAccounts().find((a) => a.platform === 'xccqc' && !a.deleted);
  if (!acc) throw new Error('没有 platform=xccqc 的账号，无法打开星车场后台页面（先建一个星车场账号）');
  return acc;
}

/* ---------------- 登录 / 进直播列表 ---------------- */

/**
 * 在登录页里用凭据登录。绝不把邮箱/密码写进错误文案或日志。
 * 失败最常见的原因是密码被改或出现验证码，这两种都只能人工接手。
 */
async function loginByCredential(page) {
  const cred = xccqc.readCred();
  if (!cred.email || !cred.password) {
    throw new Error('data/xccqc.json 里没有可用的邮箱/密码，无法自动登录星车场后台');
  }
  const emailBox = page.locator('input[placeholder*="邮箱"]').first();
  await emailBox.click({ timeout: 15000 });
  await emailBox.type(cred.email, { delay: 20 });
  const passBox = page.locator('input[placeholder*="密码"]').first();
  await passBox.click({ timeout: 15000 });
  await passBox.type(cred.password, { delay: 20 });
  await page.waitForTimeout(300);
  // 按钮文案实际是"登 录"（带字间距），用单字匹配最稳
  await page.locator('button:has-text("登")').first().click({ timeout: 15000 });
  try {
    await page.waitForFunction(() => !/#\/login/.test(location.href), null, {
      timeout: LOGIN_WAIT_MS,
      polling: 1000,
    });
  } catch (e) {
    throw new Error('星车场后台自动登录失败：' + Math.round(LOGIN_WAIT_MS / 1000) +
      's 内没有离开登录页（密码可能已变更，或登录页出现了验证码），请用「打开后台页面手动处理」人工登录一次');
  }
}

/** 登录 → 进直播列表 → 等「添加」按钮可点。返回该按钮的 locator。 */
async function ensureLiveList(page) {
  await page.waitForLoadState('domcontentloaded').catch(() => {});
  await page.waitForTimeout(PAGE_SETTLE_MS);
  if (isLoginUrl(page.url())) await loginByCredential(page);

  // hash 路由深链必须整页 reload 才会渲染（只 goto 会白屏）
  await page.goto(LIVE_URL, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});

  const entry = page.locator('button:has-text("添加")').first();
  try {
    await entry.waitFor({ state: 'visible', timeout: LIST_READY_TIMEOUT_MS });
  } catch (e) {
    throw new Error('直播列表页没有渲染出「添加」按钮' +
      (isLoginUrl(page.url()) ? '（仍停留在登录页，登录态没生效）' : '（页面可能没加载完或后台改版）') +
      '，请用「打开后台页面手动处理」确认');
  }
  return entry;
}

/** 打开「添加直播」弹窗，返回限定在弹窗内的 locator（筛选区也有 input，必须限定作用域） */
async function openAddDialog(page, entry) {
  await entry.click({ timeout: 15000 });
  const dialog = page.locator('.el-dialog:has(.el-dialog__title:has-text("添加直播"))').first();
  try {
    await dialog.waitFor({ state: 'visible', timeout: DIALOG_TIMEOUT_MS });
  } catch (e) {
    throw new Error('点「添加」后没有出现「添加直播」弹窗，请用「打开后台页面手动处理」确认');
  }
  return dialog;
}

/* ---------------- 弹窗内填表 ---------------- */

/**
 * 按表单项的 label 文本定位（弹窗里 label 文案见 logs/xccqc-live-dialog.json）。
 * 用 CSS 的 :has() 而不是 locator 的 { has: }：后者传进去的 locator 被当成"另一个根"，
 * 实测命中 0 个（2026-11-11），CSS 版能正确匹配。
 */
function formItem(dialog, label) {
  return dialog.locator('.el-form-item:has(.el-form-item__label:has-text("' + label + '"))').first();
}

/**
 * 敏感字段：这些输入框的值是第三方密钥（拉流地址就是推流密钥），
 * 而回读不一致的错误文案会**原样进 502 响应体和服务端日志**（路由里 console.error 的也是它）。
 * 所以这类字段在错误文案里只留前后各 6 字符，够定位"是不是写串了"，不够反推出密钥。
 */
const SECRET_LABELS = new Set(['拉流地址']);

function maskSecret(value) {
  const s = String(value === undefined || value === null ? '' : value);
  if (!s) return '（空）';
  // 太短的值露出前后就基本等于全露，直接整段遮掉
  if (s.length <= 12) return '***（' + s.length + ' 字符）';
  return s.slice(0, 6) + '***' + s.slice(-6);
}

/** 按字段是否敏感决定错误文案里怎么显示这个值 */
function displayValue(label, value) {
  return SECRET_LABELS.has(label) ? maskSecret(value) : String(value === undefined || value === null ? '' : value);
}

/**
 * 写文本并回读校验。
 * 先 fill（快），回读不一致时退回逐字 type —— 星车场这类 Vue 受控输入对 fill 的
 * input 事件并不总是认（登录页就是完全不认），所以匹配度全靠回读兜底。
 */
async function setText(input, value, label) {
  try {
    const expected = String(value);
    await input.click({ timeout: 15000 });
    await input.fill(expected).catch(() => {});
    if ((await input.inputValue().catch(() => '')) === expected) return;
    await input.click({ timeout: 15000 });
    await input.press('Control+a').catch(() => {});
    await input.type(expected, { delay: 15 });
    const got = await input.inputValue().catch(() => '');
    if (got !== expected) {
      throw new Error('「' + label + '」写入后回读不一致：期望「' + displayValue(label, expected) +
        '」，页面是「' + displayValue(label, got) + '」');
    }
  } catch (e) {
    throw wrapTimeout(e, '找不到「' + label + '」输入框，后台可能改版');
  }
}

/**
 * el-date-picker：fill 只是把字放进去，必须回车让组件解析，再回读校验。
 * 静默放过的后果是提交时时间字段为空或还是默认值 —— 那是一条错时间的直播，比报错糟得多。
 *
 * 两种格式都试：「YYYY-MM-DD HH:mm」和补秒的「YYYY-MM-DD HH:mm:ss」。
 * 组件的显示格式里带不带秒决定它能解析哪一种，而这一点没有实测样本，不能押注。
 */
async function setDateTime(input, value, label) {
  try {
    const expected = String(value || '').slice(0, 16);
    const candidates = [expected, expected + ':00'];
    let got = '';
    for (const candidate of candidates) {
      await input.click({ timeout: 15000 });
      await input.fill(candidate).catch(() => {});
      await input.press('Enter').catch(() => {});
      await input.press('Tab').catch(() => {});
      await input.page().waitForTimeout(300);
      got = String(await input.inputValue().catch(() => '')).slice(0, 16);
      if (got === expected) return;
    }
    throw new Error('「' + label + '」写入后回读不一致：期望「' + expected + '」，页面是「' + got + '」（日期组件没接受这个格式）');
  } catch (e) {
    throw wrapTimeout(e, '找不到「' + label + '」时间框，后台可能改版');
  }
}

/** 单选组：先看是否已选中，再点文案完全匹配的 label.el-radio（用 ^$ 避免"生成"命中"不生成"） */
async function checkRadio(dialog, label, text) {
  try {
    const item = formItem(dialog, label);
    const checkedNow = (await item.locator('label.el-radio.is-checked').first().innerText().catch(() => ''))
      .replace(/\s+/g, '');
    if (checkedNow === text) return;

    const option = item
      .locator('label.el-radio')
      .filter({ hasText: new RegExp('^\\s*' + escapeRe(text) + '\\s*$') })
      .first();
    if (await option.count() === 0) throw new Error('「' + label + '」里找不到「' + text + '」这个选项（后台可能改版）');
    await option.click({ timeout: 15000 });
    const after = (await item.locator('label.el-radio.is-checked').first().innerText().catch(() => ''))
      .replace(/\s+/g, '');
    if (after !== text) throw new Error('「' + label + '」没有切到「' + text + '」，当前选中的是「' + after + '」');
  } catch (e) {
    throw wrapTimeout(e, '找不到「' + label + '」的「' + text + '」单选项，后台可能改版');
  }
}

/**
 * 已上传的封面缩略图数量。
 * 实测（2026-11-11）：上传成功后 `.upload-add` 会被替换成 `.upload-item`，
 * 封面是它的 background-image，**页面里没有 <img> 元素** —— 按 img 判会永远等不到。
 */
async function coverThumbCount(dialog) {
  return dialog.evaluate((root) => {
    const boxes = [...root.querySelectorAll('.upload-item, .upload-list > div')];
    let n = 0;
    for (const el of boxes) {
      const bg = (el.style && el.style.backgroundImage) || '';
      if (/url\(/.test(bg) || el.querySelector('img')) n++;
    }
    return n;
  }).catch(() => 0);
}

/**
 * 封面上传。
 * setInputFiles 不抛错 ≠ 后台收到了文件（塞进不认的框同样不报错），
 * 必须等上传区真的出现封面才认 —— 否则后面提交的是一条没有封面的直播。
 */
async function uploadCover(page, dialog, filePath) {
  const input = dialog.locator('.upload-add input[type=file]').first();
  if (await input.count() === 0) throw new Error('弹窗里找不到封面上传框（.upload-add input[type=file]），后台可能改版');
  await input.setInputFiles(filePath, { timeout: 30000 });

  const deadline = Date.now() + COVER_UPLOAD_TIMEOUT_MS;
  let attached = false;
  while (Date.now() < deadline) {
    if (await coverThumbCount(dialog) > 0) return;

    // 上传很快就完成时上传框已经换掉，读不到 files 是正常现象，不能据此判失败
    if (!attached) {
      const n = await input.evaluate((el) => (el && el.files ? el.files.length : 0)).catch(() => -1);
      if (n > 0) attached = true;
    }

    const msg = await page.locator('.el-message').first().innerText().catch(() => '');
    if (/上传失败|格式错误|不能大于|超出|不支持/.test(msg)) {
      throw new Error('封面上传被后台拒绝：' + shortText(msg, 60));
    }

    const dialogText = await dialog.innerText().catch(() => '');
    if (/上传失败|格式错误|不能大于|超出|不支持/.test(dialogText)) {
      throw new Error('封面上传被后台拒绝：' + shortText(dialogText, 60));
    }
    await page.waitForTimeout(1000);
  }
  throw new Error((attached ? '封面上传 ' + Math.round(COVER_UPLOAD_TIMEOUT_MS / 1000) + 's 内没有生效：上传区没有出现封面缩略图'
    : '封面文件没有挂到上传框上（file 输入框里没有文件）') + '，请用「打开后台页面手动处理」重试');
}

/**
 * 推荐位（el-select，非必填）。
 * 0 / 空 = 不选，直接跳过。选项文案没有实测样本，所以只认「文本就是那个数字」的选项：
 * 按序号猜会选到相邻的推荐位，而推荐位是站点上人人可见的位置，猜错比报错糟得多。
 * 失败在**提交前**报错 —— 提交后才发现在这一页是补不了推荐的。
 */
async function selectRecom(page, dialog, num) {
  const item = formItem(dialog, '推荐位');
  const box = item.locator('input').first();
  try {
    await box.click({ timeout: 15000 });
    const dropdown = page.locator('.el-select-dropdown:visible').last();
    await dropdown.waitFor({ state: 'visible', timeout: 10000 });
    const target = dropdown.locator('.el-select-dropdown__item')
      .filter({ hasText: new RegExp('^\\s*' + num + '\\s*$') }).first();
    if (await target.count() === 0) throw new Error('下拉里没有文案为「' + num + '」的选项');
    await target.click({ timeout: 10000 });
    const got = String(await box.inputValue().catch(() => '')).trim();
    if (!got) throw new Error('选完后输入框仍为空');
  } catch (e) {
    throw new Error('推荐位（' + num + '）没选上：' + shortText(e.message, 60) + '；请在「打开后台页面手动处理」里手动选择推荐位');
  }
}

/** 弹窗里所有错误红字的文案，用来区分"提交前就有的旧红字"和"提交后新出现的红字" */
async function errorTexts(dialog) {
  return dialog.locator('.el-form-item__error').allInnerTexts().catch(() => []);
}

function normInt(value, map, label) {
  const n = Number(value);
  if (!map[n]) throw new Error('「' + label + '」取值无效：' + value);
  return n;
}

/**
 * 把「主播」压成固定值（星车场）。
 * 后台默认会把管理员关联的多个 hid 拼成 "星车场,星言" 一起填进去 —— 那不是「固定主播」。
 * 这个 input 是 Vue 受控的：写完再动别的字段会被重渲染冲回去，所以调用点必须放在所有字段之后，
 * 且提交前要再确认一次。回读不一致直接抛错，不允许把错主播静默提交上去。
 */
async function pinHost(dialog, notes) {
  try {
    const hostBox = formItem(dialog, '主播').locator('input').first();
    const current = String(await hostBox.inputValue().catch(() => '')).trim();
    if (current === FIXED_USER_HID) return;
    await setText(hostBox, FIXED_USER_HID, '主播');
    const after = String(await hostBox.inputValue().catch(() => '')).trim();
    if (after !== FIXED_USER_HID) {
      throw new Error('主播ID 没能固定成星车场：期望 ' + FIXED_USER_HID + '，页面是「' + shortText(after, 40) + '」');
    }
    if (notes && current) notes.push('主播已固定为星车场（原默认值含 ' + shortText(current, 24) + '）');
  } catch (e) {
    // 走到这一步时表单已经填好、封面已经传完，只差压这一次主播 ——
    // 关掉页面让用户从"登录 + 传封面 + 填表"整条重来，代价远大于留一张页让他手动改一栏。
    // 所以打 keepPage，由 runCreate 的 finally 见到就不关页（用户还没点提交，不会建出脏数据）。
    if (e && typeof e === 'object') {
      e.keepPage = true;
      e.message = String(e.message || e) + '；窗口已保留，请在里面把主播改成 ' +
        FIXED_USER_HID.slice(0, 8) + '… 再点提交';
    }
    throw e;
  }
}

async function fillDialog(page, dialog, fields, filePath) {
  const notes = [];
  const title = String(fields.title || '').trim();

  // 直播标题
  await setText(dialog.locator('input[placeholder*="25个汉字"]').first(), title, '直播标题');

  // 主播（固定星车场）：**必须放在最后压**。
  // 后台这个 input 是 Vue 受控的，先写会被后面点单选/填其他字段时的重渲染冲回默认值
  // （默认是两个 hid："星车场,星言"）。实测：单独写它是生效的，写完再点单选就变回两个。
  // 所以统一在 fillDialog 末尾、以及提交前各压一次。

  // 介绍
  const desc = String(fields.description || '').trim();
  if (desc) await setText(dialog.locator('textarea[placeholder*="直播介绍"]').first(), desc, '直播介绍');

  // 封面（最慢的一步，放前面，后面填表的时间正好给上传收尾）
  await uploadCover(page, dialog, filePath);

  // 直播时间
  await setDateTime(dialog.locator('input[placeholder="开播时间"]').first(), fields.start_time, '开播时间');
  await setDateTime(dialog.locator('input[placeholder="结束时间"]').first(), fields.end_time, '结束时间');

  // 屏幕 / 开播类型 / 是否生成回放
  const screen = normInt(fields.screen_type === undefined ? 1 : fields.screen_type, SCREEN_TEXT, '屏幕');
  await checkRadio(dialog, '屏幕', SCREEN_TEXT[screen]);

  const cate = normInt(fields.cate === undefined ? 1 : fields.cate, CATE_TEXT, '开播类型');
  await checkRadio(dialog, '开播类型', CATE_TEXT[cate]);
  if (cate === 2) {
    const pushUrl = String(fields.push_url || '').trim();
    if (!pushUrl) throw new Error('开播类型选了「拉流」但没有填拉流地址');
    await setText(formItem(dialog, '拉流地址').locator('input').first(), pushUrl, '拉流地址');
  }

  const record = normInt(fields.is_need_record === undefined ? 1 : fields.is_need_record, RECORD_TEXT, '是否生成回放');
  await checkRadio(dialog, '是否生成回放', RECORD_TEXT[record]);

  // 观看人数
  const views = Number(fields.view_num_sys);
  await setText(dialog.locator('input[placeholder*="观看人数"]').first(), String(Number.isFinite(views) ? views : 0), '观看人数');

  // 推荐位（0 = 不选）
  const recom = Number(fields.recom_num) || 0;
  if (recom > 0) await selectRecom(page, dialog, recom);

  // 直播平台 / 启用IM —— 这两项就是本次改走页面操作的核心理由
  const platform = normInt(fields.live_platform === undefined ? 1 : fields.live_platform, PLATFORM_TEXT, '直播平台');
  await checkRadio(dialog, '直播平台', PLATFORM_TEXT[platform]);

  const im = normInt(fields.im === undefined ? 1 : fields.im, IM_TEXT, '启用IM');
  await checkRadio(dialog, '启用IM', IM_TEXT[im]);

  // 最后一步压主播：前面任何一次重渲染都可能把它冲回默认的多 hid 值
  await pinHost(dialog, notes);

  return { notes, cate, record, platform, im };
}

/**
 * 点提交并判定结果：弹窗关闭 = 成功；出现错误提示/新的表单红字 = 失败。
 * 两者的区分必须做，否则"弹窗还开着"会被误当成成功。
 *
 * 返回 { message, confirmed }：**"弹窗关了" ≠ "建成了"**。用户也可能自己点了 ×，
 * 所以只有拿到成功提示（或明确成功）才算 confirmed=true；弹窗关了却没等到成功提示
 * 一律 confirmed=false —— 调用方据此放开幂等锁，别把不确定当成既成事实。
 */
async function submitAndWait(page, dialog) {
  const staleErrors = await errorTexts(dialog);
  const btn = dialog.locator('button:has-text("提交")').first();
  if (await btn.count() === 0) throw new Error('弹窗里找不到「提交」按钮（.el-dialog__footer 是空的，别按 footer 找）');
  await btn.click({ timeout: 15000 });

  const deadline = Date.now() + SUBMIT_TIMEOUT_MS;
  let successMsg = '';
  const readSuccess = async () => {
    if (!successMsg) successMsg = await page.locator('.el-message--success').first().innerText().catch(() => '');
    return successMsg;
  };

  while (Date.now() < deadline) {
    await page.waitForTimeout(1000);

    const err = await page.locator('.el-message--error, .el-message--warning').first().innerText().catch(() => '');
    if (err) throw new Error('后台拒绝了这次提交：' + shortText(err, 120));

    const fresh = (await errorTexts(dialog)).filter((t) => !staleErrors.includes(t));
    if (fresh.length) throw new Error('后台表单校验未通过：' + shortText(fresh.join('；'), 120));

    const ok = await readSuccess();
    const visible = await dialog.isVisible().catch(() => false);
    if (!visible) {
      if (ok) return { message: shortText(ok, 60), confirmed: true };
      // 弹窗关闭通常代表提交成功，但用户也可能自己点了 ×（窗口是有头的）。
      // 没有成功提示就不谎报成功 —— 给提示 3s 补到的机会，仍没有就报"未确认"。
      for (let i = 0; i < 3 && !successMsg; i++) {
        await page.waitForTimeout(1000);
        await readSuccess();
      }
      if (successMsg) return { message: shortText(successMsg, 60), confirmed: true };
      return { message: '弹窗已关闭但没等到成功提示', confirmed: false };
    }
  }
  throw new Error('点「提交」后 ' + Math.round(SUBMIT_TIMEOUT_MS / 1000) +
    's 内没有结果：弹窗既没关闭也没有报错，请用「打开后台页面手动处理」确认是否已创建');
}

/* ---------------- 对外 ---------------- */

/** 幂等锁错误码：路由层按它回 409，而不是笼统的 502 */
const BUSY_CODE = 'XCCQC_BUSY';

/**
 * 撞上幂等锁时的文案。
 * 必须把"是这一场重复了"说清楚，否则用户会以为又回到了"一次只能建一条"的排队限制。
 */
function busyError() {
  const e = new Error('这场直播刚创建过（同标题同开播时间），' + Math.round(DEDUPE_TTL_MS / 60000) +
    ' 分钟内不重复提交；确实要再建一场请点「仍要再建一场」，或者改标题/开播时间');
  e.code = BUSY_CODE;
  return e;
}

/**
 * 监听页面响应，把新建直播的 hid 抓出来。
 *
 * 为什么要抓：列表接口按 start_time **升序**返回（库里 2000+ 条），新建的直播都是未来时间，
 * 永远排在**最后一页**。只知道"创建成功"而不带回 hid，前端就只能刷第 1 页，
 * 用户看不到刚建的那条 → 误以为没建成、再点一次。hid 让前端能精确定位/高亮这一行。
 *
 * 抓不到**不算失败**：这是给前端锦上添花的定位信息，拿不到就退回"按标题筛选"，
 * 绝不能因为它没抓到就把一条确实建成功的直播报成失败。
 */
function watchAddResponse(page) {
  const box = { hid: '' };
  const handler = (resp) => {
    try {
      const url = String(resp.url() || '');
      if (!/\/v1\/live\/(add|create)(\?|$)/.test(url)) return;
      if (box.hid) return;
      resp.json().then((body) => {
        if (box.hid) return;
        const data = (body && body.data) || {};
        const hid = data.hid || data.id || (body && (body.hid || body.id));
        if (hid) box.hid = String(hid);
      }).catch(() => {});
    } catch (e) {
      // 响应读不出来（被取消、不是 JSON）就当作没抓到
    }
  };
  page.on('response', handler);
  return {
    get hid() { return box.hid; },
    /**
     * 等 hid 落袋：submitAndWait 是靠"弹窗关闭"判成功的，这时 resp.json() 那个 promise
     * 可能还没 resolve，不等一下就会稳定抓空。只等很短的时间，等不到就算了。
     */
    async settle(ms) {
      const deadline = Date.now() + (ms || 3000);
      while (!box.hid && Date.now() < deadline) {
        await page.waitForTimeout(200).catch(() => {});
      }
      return box.hid;
    },
    stop() {
      try { page.off('response', handler); } catch (e) { /* 页面已关时摘监听会抛，忽略 */ }
    },
  };
}

async function runCreate(fields, filePath, options) {
  const opts = options || {};
  const title = String(fields.title || '').trim();
  if (!title) throw new Error('直播标题不能为空');
  if (!filePath || !fs.existsSync(filePath)) throw new Error('封面临时文件不存在，无法在后台页面上传');

  const acc = findAccount();
  // 必须有头：用户在页面上要能看见发生了什么；这个账号无 binding，走内建持久化 profile
  const opened = await browser.open(acc, { url: LIVE_URL, headless: false, newPage: true });
  const page = opened.page;
  if (!page) throw new Error('浏览器没有返回可用页面，无法在后台页面新建直播');

  // 一进来就挂监听：/v1/live/add 的响应只在点「提交」那一刻来，晚挂就漏了
  const watcher = watchAddResponse(page);
  // pinHost 失败时置真：那张页要留给用户自己改一栏（见下面 finally）
  let keepPage = false;

  try {
    const entry = await ensureLiveList(page);
    const dialog = await openAddDialog(page, entry);
    const info = await fillDialog(page, dialog, fields, filePath);
    // 封面上传完成会再触发一轮渲染，主播可能又被冲回默认多值 —— 提交前统一再确认一次
    await pinHost(dialog, null);

    // dryRun：填完不点提交，只截图留证。用于"后台改版后先确认选择器还能不能用"。
    if (opts.dryRun) {
      const shot = require('node:path').join(__dirname, '..', 'logs', 'xccqc-live-dryrun-' + Date.now() + '.png');
      await page.screenshot({ path: shot, fullPage: false }).catch(() => {});
      // 把主播框的最终值回吐：截图会被输入框宽度截断，"看起来是两个"和"实际是两个"要分得清。
      // 选择器必须与全模块的 formItem() 一致（按 label 精确匹配）——
      // `.el-form-item:has-text("主播")` 是子串匹配，简介/其它项里出现"主播"二字就会命中错的那一项。
      const hostNow = await formItem(dialog, '主播').locator('input').first()
        .inputValue().catch(() => '');
      return {
        ok: true, message: 'dryRun：表单已填好但未提交', dryRun: true, screenshot: shot,
        notes: info.notes, hostNow,
      };
    }

    const submitted = await submitAndWait(page, dialog);
    const hid = await watcher.settle(3000);

    // 弹窗关了但没等到成功提示：既不能说建成，也不能把 key 留着。
    // 留 key 会让"其实没建成"的用户在 10 分钟内被自己挡住，还拿到同一句假文案。
    if (!submitted.confirmed) {
      return {
        ok: true,
        confirmed: false,
        hid,
        message: '提交结果未确认：' + submitted.message + '，请到列表核对；确实没建成可以再试',
      };
    }

    const tail = [];
    if (info.cate === 2) tail.push('拉流');
    if (info.record === 2) tail.push('不生成回放');
    if (info.platform === 2) tail.push('h5直播活动');
    tail.push(info.im === 1 ? '已启用IM' : 'IM 禁用');
    if (info.notes.length) tail.push(info.notes.join('、'));
    return { ok: true, confirmed: true, message: submitted.message + '（' + tail.join(' · ') + '）', hid };
  } catch (e) {
    if (e && e.keepPage) keepPage = true;
    throw e;
  } finally {
    watcher.stop();
    // 只关自己新开的那张页：context 里可能还有用户正在用的页面。
    // 例外：pinHost 失败会打 keepPage —— 表单和封面都已经就绪，留一张页让用户改一栏再点提交，
    // 比让他从登录开始重来划算得多（这里还没点过提交，留着不会产生脏数据）。
    if (!keepPage) await page.close().catch(() => {});
  }
}

/**
 * 在后台页面上新建一场直播（封面一起传）。
 *
 * @param {object} fields  title / description / start_time / end_time（'YYYY-MM-DD HH:mm'）
 *                         screen_type 1横屏 2竖屏 / cate 1推流 2拉流 / push_url（cate=2 必填）
 *                         is_need_record 1生成 2不生成 / view_num_sys / recom_num 0不选
 *                         live_platform 1主站 2h5直播活动 / im 1启用 2禁用
 *                         （主播不接受外部传值：全模块强制用 FIXED_USER_HID）
 * @param {string} filePath 封面图本地路径（jpg/png/webp）
 * @param {{dryRun?:boolean, force?:boolean}} [options]
 *        dryRun=true 时填完表单不点提交（排查选择器用），**不占用幂等锁** —— 什么都没创建；
 *        force=true 时跳过幂等锁（用户已核对过列表，明确要"同标题同时间再建一场"）
 * @returns {Promise<{ok:boolean, message:string, confirmed?:boolean, hid?:string}>}
 *          confirmed=false 表示"提交结果未确认"（弹窗关了但没等到成功提示），此时幂等锁已释放
 */
function createLiveByPage(fields, filePath, options) {
  const opts = options || {};
  const key = dedupeKey(fields);

  // dryRun 什么都没创建，绝不该占坑：占了坑会让用户"试一下选择器"之后 10 分钟内建不了真直播，
  // 而且撞锁文案会撒谎说"这场直播刚创建过"。
  const needClaim = !opts.dryRun && !opts.force;
  let claimed = false;
  if (needClaim) {
    // 幂等锁**同步**拦（撞上就是 409，不等）：同一场直播重复提交两次 = 后台两条一模一样的直播，
    // 这是唯一必须挡住的重复。不同标题/不同开播时间一律放行，并发靠 acquireSlot 限流排队。
    claimed = claimKey(key);
    if (!claimed) throw busyError();
  }

  return acquireSlot()
    .then(() => runCreate(fields || {}, filePath, opts))
    .then((r) => {
      // 提交结果未确认：不能算"占坑成功"。留着 key 会让"其实没建成"的用户被自己挡 10 分钟，
      // 还拿到和上次一模一样的假文案 —— 放开，让他照提示去列表核对、确实没建成可以再试。
      if (claimed && r && r.confirmed === false) releaseKey(key);
      return r;
    })
    .catch((e) => {
      // 失败就放开这个 key：用户改完问题（比如换个封面）还能用同样的标题重试
      if (claimed) releaseKey(key);
      throw e;
    })
    .finally(() => releaseSlot());
}

/**
 * 只把后台页面打开到直播列表，给用户手动兜底（自动登录失败、表单结构变了等情况）。
 * 不关页面：这张页就是留给用户操作的。
 *
 * 必须 newPage：一张新标签页是唯一不会把用户正在填的表单导航走的做法
 * （复用分支会给最后一张 page 发 goto）。
 * 不进并发槽：它只是给用户开一张页，不占上传/提交的资源，也不该被 4 条创建流程堵在后面。
 */
function openLivePage() {
  return (async () => {
    const acc = findAccount();
    const opened = await browser.open(acc, { url: LIVE_URL, headless: false, newPage: true });
    const page = opened.page;
    if (!page) throw new Error('浏览器没有返回可用页面');

    await page.waitForLoadState('domcontentloaded').catch(() => {});
    await page.waitForTimeout(PAGE_SETTLE_MS);
    if (isLoginUrl(page.url())) {
      // 顺手登一下，失败就交给用户自己登（这里不抛：开页面的目的就是让人接手）
      await loginByCredential(page).catch(() => {});
    }

    // 无论刚登没登、是不是复用了已登录 context，这里都无条件走一遍 goto + reload：
    // hash 深链只 goto 不 reload 会白屏，而复用已登录会话时 browser.open 内部那次 goto
    // 就是全部 —— 那条路径正是自动化失败后用户唯一的接手入口，漏了 reload 等于给一张白页。
    // 登录成功后再补一次 goto 也无害（与 ensureLiveList 的做法一致）。
    await page.goto(LIVE_URL, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
    await page.waitForTimeout(PAGE_SETTLE_MS);

    await page.bringToFront().catch(() => {});
    // loggedIn 必须如实回报：停在登录页时前端要提示"你去窗口里登一下"，不能报"已打开列表"
    return { ok: true, url: page.url(), loggedIn: !isLoginUrl(page.url()) };
  })();
}

module.exports = { createLiveByPage, openLivePage, LIVE_URL, IM_TEXT, BUSY_CODE, FIXED_USER_HID };
