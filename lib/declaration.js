'use strict';
/**
 * 必选声明（创作声明）自动勾选
 *
 * 为什么单独抽一个模块：搜狐号的文章 / 视频 / 图集三个发布页底部都有
 *   <section id="info-source-signature">
 *     创作声明 → *必选声明（单选组）
 *       无需声明 / 含有虚构演绎内容 / 含有AI生成内容 / 含有营销信息 / 内容为转载 / 内容为个人观点
 *     … 补充声明 → 引用声明 / 自行拍摄（选填）
 *   </section>
 * 这组单选**默认一个都不选**，不勾就点「发布」会被平台拦下（"请选择声明"）。
 * 之前引擎只填标题正文，所以每次都要人工回来点一下 —— 这就是"没帮我填必选声明"。
 *
 * 设计：平台配置里声明一组 { container, label, option }，
 *   - container：区块选择器（找不到就退回全页扫）
 *   - label：必填提示文案，用来在同页多组单选里定位"必选"那一组
 *   - option：默认勾选项，默认「无需声明」（不做任何额外声明的含义最中性）
 * 只认 Element UI 风格的 radio（label 包 input），点 label 而不是 input ——
 * Element UI 的 change 事件绑在 label 的点击链路上，直接改 input.checked 不会触发。
 */

const PLATFORM_DEFAULTS = {
  sohu: { container: '#info-source-signature', label: '必选声明' },
};

const OPTIONS = ['无需声明', '含有虚构演绎内容', '含有AI生成内容', '含有营销信息', '内容为转载', '内容为个人观点'];

/**
 * ⚠ 这里刻意不再给「默认勾选项」。
 *
 * 旧实现把默认值写死成「无需声明」：只要内容里没设置 declaration，就会以
 * 「无需声明」的名义替用户勾上。这在平台看来是一次**虚假声明**——内容的
 * 真实性质（是否 AI 生成 / 是否营销 / 是否转载）由工具凭空断言了。
 * 虚假声明的处罚级别高于「漏填」，因为漏填只是不完整，虚假是主动陈述。
 *
 * 现在的规则：内容里没显式指定 declaration 就不许自动勾，返回 needsChoice，
 * 让发布链把它当成「未填完整」直接拦下转人工。宁可不发。
 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- 页面内执行（自包含） ---------------- */

function pagePickDeclaration(args) {
  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, '').trim();
  const option = norm(args.option);
  const labelText = norm(args.label);
  const scope = args.container && document.querySelector(args.container) ? document.querySelector(args.container) : document.body;
  if (!scope) return { found: false, reason: 'no-scope' };

  /*
   * 同页往往有多组单选（必选声明 / 引用声明 / 自行拍摄），必须先把范围收到
   * "必选声明"这一组所在的块，否则会点到别的组里同名的选项。
   * 做法：找所有"内部既有必选提示文案、又有单选框"的容器，取 innerText 最短的那个
   * （最短 = 最贴近这一组，父级会把兄弟组也包含进来，所以一定更长）。
   */
  let searchIn = scope;
  if (labelText) {
    const blocks = Array.prototype.slice
      .call(scope.querySelectorAll('div,section,li,td'))
      .filter((el) => norm(el.innerText).indexOf(labelText) >= 0 && el.querySelector('input[type="radio"]'));
    if (blocks.length) {
      blocks.sort((a, b) => norm(a.innerText).length - norm(b.innerText).length);
      searchIn = blocks[0];
    }
  }

  const optionLabels = Array.prototype.slice
    .call(searchIn.querySelectorAll('label, .el-radio, [role="radio"]'))
    .filter((l) => l.querySelector('input[type="radio"]') && norm(l.innerText) === option);

  if (!optionLabels.length) {
    return {
      found: false,
      reason: 'no-option',
      options: Array.prototype.slice.call(scope.querySelectorAll('label'))
        .filter((l) => l.querySelector('input[type="radio"]'))
        .map((l) => norm(l.innerText)).slice(0, 12),
    };
  }

  const pick = optionLabels[0];
  const input = pick.querySelector('input[type="radio"]');
  const already = !!(input && input.checked);
  if (!already) {
    // 点 label（或里面的文字），不要直接改 input.checked —— Vue 的 change 不会被触发
    const textEl = pick.querySelector('.el-radio__label, span');
    try { (textEl || pick).click(); } catch (e) { pick.click(); }
  }
  return {
    found: true,
    already: already,
    picked: norm(pick.innerText),
    checked: input ? !!input.checked : false,
  };
}

function pageDeclarationState(args) {
  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, '').trim();
  const scope = args.container && document.querySelector(args.container) ? document.querySelector(args.container) : document.body;
  if (!scope) return { found: false, checked: false, picked: '' };

  const labelText = norm(args.label);
  let searchIn = scope;
  if (labelText) {
    const blocks = Array.prototype.slice
      .call(scope.querySelectorAll('div,section,li,td'))
      .filter((el) => norm(el.innerText).indexOf(labelText) >= 0 && el.querySelector('input[type="radio"]'));
    if (blocks.length) {
      blocks.sort((a, b) => norm(a.innerText).length - norm(b.innerText).length);
      searchIn = blocks[0];
    }
  }

  const option = norm(args.option);
  const hit = Array.prototype.slice.call(searchIn.querySelectorAll('label, .el-radio, [role="radio"]'))
    .filter((l) => l.querySelector('input[type="radio"]') && norm(l.innerText) === option)[0];
  if (!hit) return { found: false, checked: false, picked: '' };
  const input = hit.querySelector('input[type="radio"]');
  return { found: true, checked: !!(input && input.checked), picked: norm(hit.innerText) };
}

/* ---------------- 主流程 ---------------- */

function configOf(platform, opts) {
  const o = opts || {};
  const fromPlatform = platform && platform.publish && platform.publish.declaration;
  const base = (fromPlatform && typeof fromPlatform === 'object' ? fromPlatform : null)
    || PLATFORM_DEFAULTS[platform && platform.id]
    || null;
  if (!base) return null;
  // 只有显式传入合法选项才勾；否则 optin=null，由 fillDeclaration 返回 needsChoice
  const wanted = o.option && OPTIONS.indexOf(String(o.option)) >= 0 ? String(o.option) : null;
  /*
   * 平台文案映射：内部选项名（前端/适配层统一用）与各平台实际文案并不一致。
   * 例如易车是「内容无需标注 / 含AI生成内容 / 内容含营销信息 / 个人观点，仅供参考」，
   * 搜狐号是「无需声明 / 含有AI生成内容 / …」。配置里写 optionMap 就能对上，
   * 不用为了一个平台去改内部枚举（改了会影响已有的任务数据）。
   */
  const map = base.optionMap && typeof base.optionMap === 'object' ? base.optionMap : null;
  const text = wanted ? ((map && typeof map[wanted] === 'string' && map[wanted]) || wanted) : '';
  return { container: base.container || '', label: base.label || '', option: text, explicit: !!wanted };
}

/**
 * 勾选「必选声明」
 * @param {import('playwright-core').Page} page
 * @param {object} platform
 * @param {{option?:string, timeoutMs?:number}} [opts]
 * @returns {Promise<{ok:boolean, skipped:boolean, detail:string, picked?:string}>}
 */
async function fillDeclaration(page, platform, opts) {
  const o = opts || {};
  const cfg = configOf(platform, o);
  if (!cfg) return { ok: true, skipped: true, detail: '该平台没有必选声明项' };

  /* 内容没有显式声明类型 —— 绝不替用户猜一个。
     found 置 true，让调用方把它算进「未填完整」并阻断自动提交。 */
  if (!cfg.explicit) {
    return {
      ok: false,
      found: true,
      skipped: false,
      needsChoice: true,
      detail: '内容未设置创作声明，已跳过自动勾选（避免虚假声明），请人工选择后发布',
    };
  }

  const frames = typeof page.frames === 'function' ? page.frames() : [page];
  let hit = null;
  let frame = null;
  for (const f of frames) {
    let r = null;
    try { r = await f.evaluate(pagePickDeclaration, cfg); } catch (e) { continue; }
    if (r && r.found) { hit = r; frame = f; break; }
  }

  if (!hit) {
    // 页面可能还没渲染到声明区（视频页要等表单挂出来），给一个短轮询窗口
    const deadline = Date.now() + Math.max(0, o.timeoutMs || 0);
    while (Date.now() < deadline && !hit) {
      await sleep(800);
      for (const f of frames) {
        let r = null;
        try { r = await f.evaluate(pagePickDeclaration, cfg); } catch (e) { continue; }
        if (r && r.found) { hit = r; frame = f; break; }
      }
    }
  }
  if (!hit) {
    return {
      ok: false,
      found: false,
      skipped: false,
      detail: '未找到「' + (cfg.label || '内容声明') + '」选项（该页可能没有这一项，或页面结构变了）',
    };
  }

  // 点完等 Vue 回写 checked 状态
  let checked = hit.checked;
  for (let i = 0; i < 8 && !checked; i += 1) {
    await sleep(300);
    try {
      const s = await frame.evaluate(pageDeclarationState, cfg);
      checked = !!s.checked;
    } catch (e) { /* 忽略 */ }
  }

  return {
    ok: checked,
    found: true,
    skipped: false,
    picked: hit.picked,
    detail: !checked
      ? '点了「' + hit.picked + '」但状态未生效（需要人工确认）'
      : hit.already
        ? '已是「' + hit.picked + '」，无需改动'
        : '已选「' + hit.picked + '」',
  };
}

module.exports = { fillDeclaration, OPTIONS, PLATFORM_DEFAULTS };
