'use strict';
/**
 * 分步断点（lib/publish-stages.js）回归 —— 纯逻辑，不开浏览器、不碰账号数据/真实库
 *
 * 这个用例存在的唯一理由：**默认行为必须零变化**。
 * 断点是一个"只有显式 opt-in 才存在"的能力，所以最重要的断言不是"能停住"，
 * 而是 [4] 不传 breakAt 时 8 个阶段一个都不许停。
 *
 * 锁住七件事：
 *   [1] pass 落盘的条目字段正确（id/ok/detail/at），同 id 重跑覆盖而不是追加
 *   [2] breakAt 命中且 ok=true 时抛 StagePause；ok=false 时不抛（失败要继续走失败路径）
 *   [3] breakAt 为非法值（'null' / 'submit ' / 老名字 / 数字）时一律不暂停
 *   [4] 不传 breakAt 时任何 stage 都不暂停
 *   [5] pass 里 store 抛错时流程不中断（写盘失败不该让发布崩）
 *   [6] StagePause → paused 的映射（mapPauseToItem / isPause），失败不能被当成暂停
 *   [7] trace 上限 40 条，超出丢最旧的
 *
 * 跑法：node scripts/test-publish-stages.js
 */
const assert = require('node:assert/strict');
const stages = require('../lib/publish-stages');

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

/** 假 store：记录每次 updateJobItem，可注入失败 */
function fakeStore() {
  const calls = [];
  let boom = false;
  return {
    calls,
    setBoom(v) { boom = v; },
    updateJobItem(jobId, accountId, patch) {
      calls.push({ jobId, accountId, patch });
      if (boom) throw new Error('fixture: 写盘失败（磁盘满 / 文件被锁）');
      return { jobId, accountId, ...patch };
    },
  };
}
const mkCtx = (extra = {}) => {
  const store = extra.store || fakeStore();
  const job = { id: 'job-1' };
  const item = { accountId: 'acc-1' };
  const ctx = stages.createContext({ store, job, item, breakAt: extra.breakAt, ...extra });
  return { ctx, store, job, item };
};
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

(async () => {
  // ------------------------------------------------ [1] 落盘格式 / 覆盖
  section('[1] pass 落盘：字段正确，同 id 重跑覆盖不追加');
  {
    const { ctx, store, item } = mkCtx();
    await stages.pass(ctx, 'upload', { ok: true, detail: '已提交视频 a.mp4' });
    assert.equal(store.calls.length, 1, '应调用一次 updateJobItem');
    const call = store.calls[0];
    ok(call.jobId === 'job-1' && call.accountId === 'acc-1', 'store 用 job.id + item.accountId 落盘');
    ok(Array.isArray(call.patch.stageTrace) && call.patch.stageTrace.length === 1, '写入 stageTrace 且只有 1 条');
    const row = call.patch.stageTrace[0];
    ok(row.id === 'upload' && row.ok === true && row.detail === '已提交视频 a.mp4', '条目内容为 { id, ok, detail }');
    ok(ISO_RE.test(String(row.at)), 'at 是 ISO 时间戳：' + row.at);
    ok(item.stageTrace === call.patch.stageTrace, '内存里的条目同步更新（写盘失败也能看到进度）');

    await stages.pass(ctx, 'upload', { ok: true, detail: '已提交视频 b.mp4（重跑）' });
    const trace = item.stageTrace;
    ok(trace.length === 1, '同 id 重跑不追加：trace 长度仍是 ' + trace.length);
    ok(trace[0].detail === '已提交视频 b.mp4（重跑）', '内容被覆盖成最新一次');
    ok(store.calls.length === 2 && store.calls[1].patch.stageTrace.length === 1, '第二次也以 1 条落盘');

    // 顺序：不同阶段按执行顺序累积
    await stages.pass(ctx, 'entry', { ok: true, detail: '发布页已就绪' });
    ok(item.stageTrace.map((t) => t.id).join(',') === 'upload,entry' || item.stageTrace.length === 2,
      '不同阶段累积（不吞掉已有阶段）');
    const detailLong = 'x'.repeat(300);
    await stages.pass(ctx, 'describe', { ok: true, detail: detailLong });
    const d = item.stageTrace.find((t) => t.id === 'describe');
    ok(d.detail.length === 120, 'detail 截断到 120 字（实际 ' + d.detail.length + '）');
  }

  // ------------------------------------------------ [2] 命中断点
  section('[2] breakAt 命中：ok=true 才抛 StagePause');
  {
    const { ctx } = mkCtx({ breakAt: 'submit' });
    let thrown = null;
    try {
      await stages.pass(ctx, 'submit', { ok: true, detail: '已到发布按钮前' });
    } catch (e) {
      thrown = e;
    }
    ok(!!thrown, 'breakAt=submit 且 ok=true 时抛出');
    ok(thrown instanceof stages.StagePause, '抛的是 StagePause');
    ok(thrown.stageId === 'submit', 'stageId = submit');
    ok(thrown.label === '点击发布', 'label = 点击发布（来自 STAGE_DEFS）');
    ok(stages.isPause(thrown), 'isPause() 认它');
    ok(thrown instanceof Error, 'StagePause 是 Error 子类（能走统一的 catch/finally）');

    const okFalse = mkCtx({ breakAt: 'upload' });
    let thrown2 = null;
    try {
      await stages.pass(okFalse.ctx, 'upload', { ok: false, detail: '平台没开始接收' });
    } catch (e) {
      thrown2 = e;
    }
    ok(thrown2 === null, 'ok=false 时不抛（失败要继续走失败路径，不能被当成暂停）');

    const forced = mkCtx({ breakAt: 'cover' });
    let thrown3 = null;
    try {
      await stages.pass(forced.ctx, 'cover', { ok: true, detail: '只留痕不停', force: true });
    } catch (e) {
      thrown3 = e;
    }
    ok(thrown3 === null, 'force=true 时只留痕不暂停');
    ok(forced.item.stageTrace.length === 1, 'force 时仍然记录阶段痕迹');

    // 命中别的阶段：不该在无关阶段停
    const other = mkCtx({ breakAt: 'submit' });
    let thrown4 = null;
    try {
      await stages.pass(other.ctx, 'describe', { ok: true, detail: '文案已填' });
    } catch (e) {
      thrown4 = e;
    }
    ok(thrown4 === null, 'breakAt=submit 时不在 describe 阶段停');
  }

  // ------------------------------------------------ [3] 非法 breakAt
  section('[3] breakAt 非法值：一律当"不停"');
  {
    const illegal = ['', ' ', 'null', 'undefined', 'SUBMIT', '发布', 0, 7, null, undefined, {}, []];
    let allNull = true;
    for (const v of illegal) {
      const ctx = stages.createContext({ breakAt: v });
      if (ctx.breakAt !== null) allNull = false;
      let thrown = null;
      try {
        // 用最容易被误命中的 submit 试
        await stages.pass(ctx, 'submit', { ok: true, detail: '已到发布按钮前' });
      } catch (e) {
        thrown = e;
      }
      if (thrown) allNull = false;
    }
    ok(allNull, '12 种非法 breakAt 都不暂停且归一化成 null');
    ok(stages.normalizeBreakAt('submit') === 'submit', '合法值原样保留');
    ok(stages.normalizeBreakAt('  verify  ') === 'verify', '前后空格会被裁掉');
  }

  // ------------------------------------------------ [4] 默认零变化（关键断言）
  section('[4] 不传 breakAt：8 个阶段一个都不许停（默认零变化）');
  {
    const { ctx, item } = mkCtx(); // 不传 breakAt
    ok(ctx.breakAt === null, 'createContext 未传 breakAt → ctx.breakAt === null');
    let thrown = null;
    for (const id of stages.stageIds()) {
      try {
        await stages.pass(ctx, id, { ok: true, detail: '阶段 ' + id + ' 通过' });
      } catch (e) {
        thrown = e;
      }
    }
    ok(thrown === null, '8 个阶段全部走完，一次都没暂停');
    ok(item.stageTrace.length === stages.stageIds().length, 'trace 记满 8 条（只留痕，不阻断）');
    ok(stages.stageIds().join(',') === 'entry,upload,processing,describe,cover,required,submit,verify',
      '阶段顺序与契约一致：' + stages.stageIds().join(','));
    ok(stages.STAGE_DEFS.length === 8, 'STAGE_DEFS 共 8 段');
  }

  // ------------------------------------------------ [5] store 抛错不阻断
  section('[5] store 写盘失败：pass 不抛错，流程不中断');
  {
    const store = fakeStore();
    store.setBoom(true);
    const { ctx, item } = mkCtx({ store });
    let thrown = null;
    try {
      await stages.pass(ctx, 'upload', { ok: true, detail: '已提交' });
      await stages.pass(ctx, 'processing', { ok: true, detail: '处理完成' });
    } catch (e) {
      thrown = e;
    }
    ok(thrown === null, '写盘抛错被吞掉，pass 正常返回');
    ok(store.calls.length === 2, '仍然尝试了两次落盘');
    ok(item.stageTrace.length === 2, '内存里的 trace 依然完整（2 条）');

    // 写盘失败 + 命中 breakAt：断点仍然要生效（断点是逻辑，不依赖磁盘）
    const store2 = fakeStore();
    store2.setBoom(true);
    const hit = mkCtx({ store: store2, breakAt: 'submit' });
    let thrown2 = null;
    try {
      await stages.pass(hit.ctx, 'submit', { ok: true, detail: 'x' });
    } catch (e) {
      thrown2 = e;
    }
    ok(thrown2 instanceof stages.StagePause, '写盘失败也不影响断点命中');

    // store 整个缺失（ctx 里没 store）同样不能崩
    const bare = stages.createContext({ breakAt: 'entry' });
    let thrown3 = null;
    try {
      await stages.pass(bare, 'entry', { ok: true, detail: 'y' });
    } catch (e) {
      thrown3 = e;
    }
    ok(thrown3 instanceof stages.StagePause, '没有 store 时 pass 也能正常工作');
  }

  // ------------------------------------------------ [6] StagePause → paused
  section('[6] 顶层映射：StagePause → paused（不是 failed）');
  {
    const patch = stages.mapPauseToItem(new stages.StagePause('submit', '点击发布'));
    ok(patch.status === 'paused', 'status = paused');
    ok(patch.pausedAt === 'submit', 'pausedAt = submit');
    ok(patch.message === '已停在第 7 步：点击发布，浏览器窗口保留，确认后点「继续」',
      'message 文案：' + patch.message);
    ok(patch.error === undefined, '补丁里不带 error 字段（暂停不是失败）');

    const first = stages.mapPauseToItem(new stages.StagePause('entry', '进入发布页'));
    ok(/第 1 步/.test(first.message), '第 1 段文案是"第 1 步"：' + first.message);

    ok(stages.isPause(new stages.StagePause('upload', '上传素材')) === true, 'isPause(StagePause) = true');
    ok(stages.isPause(new Error('上传失败')) === false, 'isPause(普通错误) = false');
    ok(stages.isPause(null) === false && stages.isPause(undefined) === false, 'isPause(null/undefined) = false');
    // 跨 vm 上下文：构造器不是同一个，只能靠 name / 标记位认
    const crossCtx = Object.assign(new Error('x'), { name: 'StagePause', stageId: 'verify', label: '结果确认' });
    ok(stages.isPause(crossCtx) === true, '跨上下文（只有 name）也能认出断点');
    ok(/第 8 步：结果确认/.test(stages.mapPauseToItem(crossCtx).message), '跨上下文也能映射成 paused 文案');
    ok(stages.stageIndex('submit') === 7, 'stageIndex(submit) = 7');
    ok(stages.stageIndex('nope') === 0, '未知阶段 stageIndex = 0');
  }

  // ------------------------------------------------ [7] 上限
  section('[7] trace 上限 40 条：超出丢最旧的');
  {
    const { ctx, item } = mkCtx();
    const ids = stages.stageIds();
    for (let i = 0; i < 45; i++) {
      await stages.pass(ctx, ids[i % ids.length] + '-' + i, { ok: true, detail: 'x' });
    }
    ok(item.stageTrace.length === stages.MAX_TRACE, '45 个不同阶段 id 只留 MAX_TRACE=' + stages.MAX_TRACE + ' 条');
    ok(item.stageTrace[item.stageTrace.length - 1].id === ids[44 % ids.length] + '-44', '保留的是最新的记录');
    ok(item.stageTrace[0].id === ids[5 % ids.length] + '-5', '丢掉的是最旧的 5 条');
  }

  console.log('\n' + (fail ? '✗ ' : '✓ ') + pass + ' passed, ' + fail + ' failed');
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
