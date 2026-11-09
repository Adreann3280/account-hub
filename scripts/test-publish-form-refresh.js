'use strict';
/**
 * 发布页「打开过久一直不出表单 → 自动刷新页面」回归（纯逻辑，不起浏览器、不碰账号数据）
 *
 * 背景（2026-11-08 快手实测，job_8cea8941f9ab）：
 *   直连 /article/publish/video 偶发只渲染出侧栏空壳 —— 页面文字 146 字、
 *   file 框 0 个，页面上连「应用加载失败，请刷新重试」都没有。
 *   旧逻辑只在命中失败文案时才 reload，于是等满 25s 直接判「视频未开始上传」，
 *   窗口留在那里当空壳。现在改为：等满一轮仍没有表单 → 刷新页面 → 继续等，
 *   刷新后仍没有才判失败（最多刷新 2 次）。
 *
 * 跑法：node scripts/test-publish-form-refresh.js
 */
const { waitForForm } = require('../lib/publish');

let pass = 0;
let fail = 0;
const ok = (cond, msg) => {
  if (cond) {
    pass++;
    console.log('  ✓ ' + msg);
  } else {
    fail++;
    console.log('  ✗ ' + msg);
    process.exitCode = 1;
  }
};
const section = (t) => console.log('\n' + t);

const PUBLISH_URL = 'https://cp.kuaishou.com/article/publish/video';
const platform = {
  id: 'kuaishou',
  name: '快手',
  publish: {
    url: PUBLISH_URL,
    selectors: { title: ['title'], desc: ['body'], submit: ['submit'] },
  },
};

/**
 * 一个最小的 Page 桩：
 *   - form=false 时所有选择器（含 input[type=file]）都是 0 个，模拟空壳页；
 *   - reload() 记录调用次数，并可通过 afterReload 决定刷新后表单是否出现；
 *   - waitForTimeout 只等 2ms，避免用例真的跑 45 秒。
 */
function makePage(options = {}) {
  const state = {
    form: !!options.form,
    closed: !!options.closed,
    url: options.url === undefined ? PUBLISH_URL : options.url,
    reloadThrows: !!options.reloadThrows,
  };
  const reloads = [];
  const page = {
    state,
    reloads,
    isClosed: () => state.closed,
    url: () => (typeof state.url === 'function' ? state.url() : state.url),
    locator: (selector) => ({
      count: async () => (state.form ? (selector === 'input[type=file]' ? 1 : 0) : 0),
    }),
    waitForTimeout: () => new Promise((resolve) => setTimeout(resolve, 2)),
    waitForLoadState: async () => {},
    reload: async () => {
      reloads.push(state.url);
      if (state.reloadThrows) throw new Error('page is navigating');
      if (options.afterReload) options.afterReload(state);
    },
  };
  return page;
}

const fast = { maxReloads: 2, reloadWaitMs: 25 };

async function main() {
  section('[1] 表单本来就正常：不刷新');
  {
    const page = makePage({ form: true });
    const r = await waitForForm(page, platform, 200, fast);
    ok(r.total > 0, '立刻判表单已就绪');
    ok(r.reloaded === false && r.reloads === 0, '一次都没有刷新');
    ok(page.reloads.length === 0, 'reload 未被调用');
  }

  section('[2] 空壳页打开过久：刷新一次后表单出现（本次修复的核心场景）');
  {
    const page = makePage({ afterReload: (s) => { s.form = true; } });
    const events = [];
    const r = await waitForForm(page, platform, 25, {
      ...fast,
      reloadWaitMs: 200,
      onReload: (n, elapsedMs) => events.push({ n, elapsedMs }),
    });
    ok(r.total > 0, '刷新后表单出现，不再判失败');
    ok(r.reloads === 1 && r.reloaded === true, '恰好刷新 1 次');
    ok(page.reloads.length === 1, 'page.reload 被调用 1 次');
    ok(events.length === 1 && events[0].n === 1 && Number.isFinite(events[0].elapsedMs),
      'onReload 回调带上了刷新次数与耗时：' + JSON.stringify(events));
  }

  section('[3] 刷新后仍是空壳：用完刷新次数才判失败');
  {
    const page = makePage({});
    const r = await waitForForm(page, platform, 25, fast);
    ok(r.total === 0, '仍然拿不到表单（交给调用方判失败）');
    ok(r.reloads === 2 && r.reloaded === true, '刷新次数到达上限 2 次后停止：' + r.reloads);
    ok(page.reloads.length === 2, 'page.reload 被调用 2 次，没有无限刷新');
    ok(r.offRoute === false, '始终停在发布页上，offRoute=false');
  }

  section('[4] 被路由踢回内容管理：不刷新，交给调用方重新进入发布页');
  {
    const page = makePage({ url: 'https://cp.kuaishou.com/article/manage/video' });
    const r = await waitForForm(page, platform, 25, fast);
    ok(r.total === 0 && r.offRoute === true, '识别出已不在发布页');
    ok(r.reloads === 0 && page.reloads.length === 0, '没有刷新内容管理页（刷了也没用）');
  }

  section('[5] 刷新过程中被踢走：刷新 1 次后停下');
  {
    let reloaded = 0;
    const page = makePage({
      afterReload: (s) => {
        reloaded += 1;
        s.url = 'https://cp.kuaishou.com/article/manage/video';
      },
    });
    const r = await waitForForm(page, platform, 25, { ...fast, reloadWaitMs: 60 });
    ok(reloaded === 1, '只刷新了 1 次');
    ok(r.reloads === 1 && r.offRoute === true, '刷新后发现已不在发布页，不再继续刷新');
  }

  section('[6] 页面已关闭 / reload 抛错：安全退出，不无限重试');
  {
    const closed = makePage({ closed: true });
    const r1 = await waitForForm(closed, platform, 25, fast);
    ok(r1.total === 0 && r1.reloads === 0 && closed.reloads.length === 0, '页面已关闭时不刷新');

    const broken = makePage({ reloadThrows: true });
    let thrown = null;
    let r2 = null;
    try { r2 = await waitForForm(broken, platform, 25, fast); } catch (e) { thrown = e; }
    ok(!thrown, 'reload 抛错不会把异常抛给调用方');
    ok(r2 && r2.total === 0 && r2.reloads === 0, 'reload 失败就退出刷新循环');
  }

  section('[7] maxReloads=0：兼容旧行为（只等一轮）');
  {
    const page = makePage({});
    const r = await waitForForm(page, platform, 25, { maxReloads: 0 });
    ok(r.total === 0 && r.reloads === 0 && page.reloads.length === 0, '显式关闭刷新后一次也不刷');
  }

  section('[8] 刷新后表单出现得更晚：继续等，不会提前放弃');
  {
    // 第一次刷新后仍是空壳，第二次刷新后才出表单
    let n = 0;
    const page = makePage({ afterReload: (s) => { n += 1; if (n >= 2) s.form = true; } });
    const r = await waitForForm(page, platform, 25, { maxReloads: 2, reloadWaitMs: 150 });
    ok(r.total > 0 && r.reloads === 2, '第 2 次刷新后表单出现，最终成功');
  }

  console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
