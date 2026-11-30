'use strict';
/**
 * AI learned 规则接入发布链（t9）回归测试（纯本地，不联网、不开浏览器）
 *
 * 覆盖点：
 *   1) learned.json 为空 / 开关关闭时，候选选择器与快照行为完全不变
 *   2) successCount 达阈值（默认 2）才采用；successCount 1、或 failCount >= successCount 时忽略
 *   3) 命中的 selector 插到候选最前面，并去重
 *   4) 每次采用都会回写 success/fail
 *   5) AH_AI_ASSIST=1 才导出快照；快照失败只返回 detail，不抛异常
 *   6) waitUploadStarted 把 learned selector 当作"已开始接收"的补充证据
 *
 * 跑法：node scripts/test-ai-assist-publish.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-t9-'));
process.env.AH_DATA_DIR = TMP;
delete process.env.AH_AI_ASSIST;
delete process.env.AH_AI_LEARN_MIN;

// 在 publish.js 首次取 ai-assist 之前把假模块塞进 require.cache。
const AI_PATH = require.resolve('../lib/ai-assist');
const fake = {
  rules: [],
  learned: [],
  lookups: [],
  snapshotCalls: [],
  snapshotResult: null,
  lookup(query) {
    fake.lookups.push(query);
    return fake.rules.find((r) => r.platform === query.platform &&
      (!query.step || r.step === query.step) && (Number(r.successCount) || 0) > 0) || null;
  },
  learn(arg) {
    fake.learned.push(arg);
    return { ok: true, rule: Object.assign({}, arg, { successCount: 1 }), total: fake.learned.length };
  },
  async snapshot(arg) {
    fake.snapshotCalls.push(arg.accountId);
    return fake.snapshotResult || { ok: false, error: '该账号没有可用的页面', status: 404 };
  },
};
require.cache[AI_PATH] = { id: AI_PATH, filename: AI_PATH, loaded: true, exports: fake, children: [], paths: [] };

const publish = require('../lib/publish');
const { waitUploadStarted } = publish;
const t = publish._aiAssistTest;
const plat = { id: 'baijiahao' };

let pass = 0;
let fail = 0;
const ok = (cond, msg) => {
  if (cond) { pass++; console.log('  ✓ ' + msg); } else { fail++; console.log('  ✗ ' + msg); process.exitCode = 1; }
};
const section = (name) => console.log('\n' + name);

function rule(over) {
  return Object.assign({
    id: 'lr_test', platform: plat.id, step: 'title', selector: '#ai-title',
    ref: 'ref_1', evidence: '手动标注', note: '', success: true,
    successCount: 2, failCount: 0, createdAt: 1, updatedAt: 2,
  }, over || {});
}

(async () => {
  try {
    section('[1] 空规则：行为完全不变');
    fake.rules = [];
    t.resetAiAssistCache();
    const base = ['#a', '#b'];
    const plain = t.aiPrependedSelectors(plat, 'title', base);
    ok(plain.length === 2 && plain[0] === '#a' && plain[1] === '#b', '候选顺序不变');
    ok(plain !== base, '返回副本，不修改调用方数组');
    ok(t.aiRuleFor(plat, 'title') === null, '没有规则时 aiRuleFor 返回 null');
    ok(typeof publish.waitUploadStarted === 'function', 'waitUploadStarted 仍导出且可调用（旧签名兼容）');

    section('[2] 规则优先级与降级');
    fake.rules = [rule({ successCount: 1 })];
    ok(t.aiRuleFor(plat, 'title') === null, 'successCount=1 未达阈值 2 → 不用');
    fake.rules = [rule({ successCount: 2 })];
    ok(!!t.aiRuleFor(plat, 'title'), 'successCount=2 → 采用');
    ok(t.aiPrependedSelectors(plat, 'title', base)[0] === '#ai-title', '学到的 selector 被插到最前面');
    fake.rules = [rule({ successCount: 2, failCount: 2 })];
    ok(t.aiRuleFor(plat, 'title') === null, 'failCount >= successCount → 降级忽略');
    fake.rules = [rule({ successCount: 1, failCount: 0 })];
    process.env.AH_AI_LEARN_MIN = '1';
    ok(!!t.aiRuleFor(plat, 'title'), 'AH_AI_LEARN_MIN=1 时 successCount=1 可用');
    delete process.env.AH_AI_LEARN_MIN;

    section('[3] 去重');
    fake.rules = [rule({ successCount: 2 })];
    const dup = t.aiPrependedSelectors(plat, 'title', ['#ai-title', '#a']);
    ok(dup.length === 2 && dup[0] === '#ai-title' && dup[1] === '#a', '候选里已有同一 selector 时不重复');

    section('[4] 回写 success / fail');
    fake.learned = [];
    const used = t.aiRuleFor(plat, 'title');
    t.aiRuleFeedback(plat, 'title', used, true, '填入成功');
    ok(fake.learned.length === 1 && fake.learned[0].success === true, '成功回写 success=true');
    ok(fake.learned[0].selector === '#ai-title' && fake.learned[0].platform === plat.id, '回写带 platform/selector');
    t.aiRuleFeedback(plat, 'title', used, false, '填入失败');
    ok(fake.learned.length === 2 && fake.learned[1].success === false, '失败回写 success=false');

    section('[5] 快照回退只在 AH_AI_ASSIST=1 时发生');
    fake.snapshotCalls = [];
    ok((await t.aiExportSnapshot({ id: 'acc_1' }, 'cover')) === null, '开关关闭 → 不导出');
    ok(fake.snapshotCalls.length === 0, '开关关闭 → 没调用 ai-assist');
    process.env.AH_AI_ASSIST = '1';
    fake.snapshotResult = { ok: true, screenshotRel: 'snapshots/acc_1/1.png', refCount: 7 };
    const shot = await t.aiExportSnapshot({ id: 'acc_1' }, 'cover');
    ok(shot && shot.ok === true && /已导出 AI 快照/.test(shot.detail) && /7/.test(shot.detail), '开导出返回快照路径与 ref 数');
    fake.snapshotResult = { ok: false, error: '该账号没有可用的页面', status: 404 };
    const bad = await t.aiExportSnapshot({ id: 'acc_1' }, 'cover');
    ok(bad && bad.ok === false && /页面/.test(bad.detail), '快照失败只返回 detail，不抛异常');
    delete process.env.AH_AI_ASSIST;

    section('[6] ai-assist 不可用 → 静默跳过');
    const saved = require.cache[AI_PATH];
    require.cache[AI_PATH] = { id: AI_PATH, filename: AI_PATH, loaded: true, exports: null, children: [], paths: [] };
    t.resetAiAssistCache();
    ok(t.aiRuleFor(plat, 'title') === null, 'ai-assist 返回空时 aiRuleFor 为 null');
    ok(t.aiPrependedSelectors(plat, 'title', base).length === 2, '候选选择器不受影响');
    require.cache[AI_PATH] = saved;
    t.resetAiAssistCache();

    section('[7] waitUploadStarted：learned selector 作为补充证据');
    fake.rules = [rule({ step: 'upload-start', selector: '#ai-upload', successCount: 2 })];
    let waited = 0;
    const fakePage = {
      frames: () => [{ evaluate: async () => '' }],
      waitForTimeout: async () => { waited += 1; },
      locator: () => ({ first: () => ({ count: async () => 1 }) }),
    };
    const started = await waitUploadStarted(fakePage, 'x.mp4', 1500, { hits: [] }, { learnedSelector: '#ai-upload' });
    ok(started.ok === true && started.kind === 'learned', 'selector 出现 → 判定已开始接收');
    ok(/AI 规则命中/.test(started.evidence), 'evidence 写明 AI 规则命中');
    const textPage = {
      frames: () => [{ evaluate: async () => '上传中 27%' }],
      waitForTimeout: async () => {},
      locator: () => ({ first: () => ({ count: async () => 1 }) }),
    };
    const byText = await waitUploadStarted(textPage, 'x.mp4', 800, { hits: [] }, { learnedSelector: '#ai-upload' });
    ok(byText.ok === true && byText.kind === 'progress', '原有文案判据优先于 learned 兜底');

    const missPage = {
      frames: () => [{ evaluate: async () => '' }],
      waitForTimeout: async () => {},
      locator: () => ({ first: () => ({ count: async () => 0 }) }),
    };
    const miss = await waitUploadStarted(missPage, 'x.mp4', 600, { hits: [] }, { learnedSelector: '#ai-upload' });
    ok(miss.ok === false, 'selector 没出现 → 不误判为已开始');
  } finally {
    fs.rmSync(TMP, { recursive: true, force: true });
  }
  console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
