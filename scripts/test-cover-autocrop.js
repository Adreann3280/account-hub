'use strict';
/**
 * 缺方向封面自动补齐（lib/cover-autocrop.js）回归测试
 *
 * 背景：平台要横版 16:9，用户只传了一张竖版 9:16 —— 改动前 lib/publish.js 会直接停掉
 * 这个平台（need_confirm「缺少横版封面」）。现在改成按目标槽位比例裁一张补上，
 * 裁不出来才退回 need_confirm。本文件只测这一层"挑源图 / 定比例 / 验方向 / 塞回 content"，
 * 裁切算法本身在 test-cover-derive.js 里测。
 *
 * 跑法：node scripts/test-cover-autocrop.js
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const assert = require('node:assert');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-autocrop-'));
process.env.AH_DATA_DIR = TMP; // 派生图落在这个临时目录里，绝不碰真实 data/

const FFMPEG = require('ffmpeg-static');
const mediaSpec = require('../lib/media-spec');
const coverDerive = require('../lib/cover-derive');
const coverResolve = require('../public/cover-resolve');
const { getPlatform } = require('../lib/platforms');
const autocrop = require('../lib/cover-autocrop');

let pass = 0;
let fail = 0;
const ok = (cond, msg) => {
  if (cond) { pass++; console.log('  ✓ ' + msg); } else { fail++; console.log('  ✗ ' + msg); process.exitCode = 1; }
};
const section = (t) => console.log('\n' + t);

function makeImage(file, args) {
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y'].concat(args, ['-frames:v', '1', '-update', '1', file]));
  return file;
}

/** 竖版 1080×1920 灰底 + 偏下的肤色主体带（智能取景会把它框进去） */
function portraitWithSubject(file) {
  return makeImage(file, [
    '-f', 'lavfi', '-i', 'color=c=0x808080:s=1080x1920',
    '-vf', 'drawbox=x=300:y=1300:w=480:h=350:color=0xc79170:t=fill',
  ]);
}
/** 横版 1920×1080 灰底 + 偏右的肤色主体块（反向：要补竖版） */
function landscapeWithSubject(file) {
  return makeImage(file, [
    '-f', 'lavfi', '-i', 'color=c=0x808080:s=1920x1080',
    '-vf', 'drawbox=x=1300:y=300:w=420:h=480:color=0xc79170:t=fill',
  ]);
}

/** 一张"元信息齐全"的封面：与 inputs 里拿到的一致 */
function coverOf(file) {
  const p = mediaSpec.probeImage(file);
  return {
    path: file,
    fileName: path.basename(file),
    width: p.width,
    height: p.height,
    bytes: fs.statSync(file).size,
  };
}

const derivedDir = () => path.join(TMP, 'derived', 'covers');
function derivedCount() {
  try { return fs.readdirSync(derivedDir()).filter((f) => f.endsWith('.jpg')).length; } catch (e) { return 0; }
}

(async () => {
  try {
    const bili = getPlatform('bilibili');   // 要横版 16:9
    const douyin = getPlatform('douyin');   // 竖版 3:4 + 横版 4:3（横版比例 2026-11-17 真机核对后补上）

    section('[1] ratioForSlot：平台声明优先，缺声明时用槽位默认');
    ok(autocrop.ratioForSlot(bili, 'landscape') === '16:9', 'B 站横版用平台声明的 16:9');
    ok(autocrop.ratioForSlot(douyin, 'portrait') === '3:4', '抖音竖版用平台声明的 3:4');
    ok(autocrop.ratioForSlot(douyin, 'landscape') === '4:3',
      '抖音横版用平台声明 4:3（发布页卡片灰字「横封面4:3」+ 弹层页签 + 右侧预览，2026-11-17 实测）');
    ok(autocrop.ratioForSlot({ publish: {} }, 'portrait') === coverResolve.SLOT_META.portrait.ratio, '没有 coverSlots 也不炸');
    ok(autocrop.ratioForSlot(null, 'portrait') === '9:16', '平台信息缺失时兜底 9:16');
    ok(autocrop.ratioForSlot(null, 'landscape') === '16:9', '平台信息缺失时兜底 16:9');
    ok(autocrop.slotMetaName('landscape') === '横版封面' && autocrop.slotMetaName('portrait') === '竖版封面', '槽位名称来自 cover-resolve');

    section('[2] 已经有目标方向封面时什么都不做（不覆盖用户自己的选择）');
    const px = portraitWithSubject(path.join(TMP, 'portrait.png'));
    const lx = landscapeWithSubject(path.join(TMP, 'landscape.png'));
    const already = await autocrop.fillMissingCover({ covers: { landscape: coverOf(lx) } }, bili, {});
    ok(already.ok === false && already.already === true, '已有横版：直接说不必补');
    ok(already.reason.indexOf('已有') === 0, 'reason 说清是"已有"：' + already.reason);
    ok(derivedCount() === 0, '没落任何派生图');

    section('[3] 只有竖版 → 按平台横版比例裁一张，并塞回 content.covers.landscape');
    const content3 = { covers: { portrait: coverOf(px) } };
    const made = await autocrop.fillMissingCover(content3, bili, {});
    ok(made.ok === true, '补齐成功：' + (made.reason || ''));
    ok(made.slot === 'landscape' && made.wanted === 'landscape', '补的是横版槽：' + made.slot);
    ok(made.ratio === '16:9', '用平台声明的比例：' + made.ratio);
    ok(made.width === 1080 && made.height === 608, '只裁不放大，横版 1080×608：' + made.width + '×' + made.height);
    ok(made.cover && made.cover.autoCrop === true && made.cover.derived === true, '封面被标记成自动派生');
    ok(made.cover.path === made.path && fs.existsSync(made.path), '派生图真的在磁盘上：' + made.path);
    ok(content3.covers.landscape === made.cover, '结果塞进了 content.covers.landscape（上层后面就看得到）');
    ok(content3.covers.portrait, '原竖版封面没被覆盖');
    ok(/横版封面/.test(made.note) && /1080×608/.test(made.note), 'note 说清补了什么：' + made.note);
    ok(made.focus === 'center' || /^x\d+y\d+$/.test(made.focus), 'focus 标记合法：' + made.focus);

    section('[4] 裁出来的图方向必须是目标方向（自检）');
    const real = mediaSpec.probeImage(made.path);
    ok(coverResolve.slotOfImage(real.width, real.height) === 'landscape', '成品按宽高算就是横版');

    section('[5] peekOnly：只说要不要补，不落盘');
    const before = derivedCount();
    const peek = await autocrop.fillMissingCover({ covers: { portrait: coverOf(px) } }, bili, { peekOnly: true });
    ok(peek.ok === true && peek.peek === true, 'peek 返回需要补');
    ok(derivedCount() === before, 'peek 没有写派生图');
    ok(/16:9/.test(peek.note), 'peek 的 note 说明会用哪个比例：' + peek.note);

    section('[6] 反向：只有横版 → 补竖版 3:4（抖音）');
    const content6 = { covers: { landscape: coverOf(lx) } };
    const made6 = await autocrop.fillMissingCover(content6, douyin, {});
    ok(made6.ok === true, '补齐竖版成功：' + (made6.reason || ''));
    ok(made6.slot === 'portrait' && made6.ratio === '3:4', '按平台展示位的 3:4 裁（不是画幅默认的 9:16）：' + made6.ratio);
    ok(made6.width === 810 && made6.height === 1080, '3:4 只裁不放大：' + made6.width + '×' + made6.height);
    ok(made6.height > made6.width, '成品是竖的：' + made6.width + '×' + made6.height);
    ok(content6.covers.portrait && content6.covers.portrait.autoCrop === true, '塞回 content.covers.portrait');

    section('[7] 复用：同一张源图再补一次不重复裁');
    const again = await autocrop.fillMissingCover({ covers: { portrait: coverOf(px) } }, bili, {});
    ok(again.ok === true && again.reused === true, '第二次直接复用派生图');
    ok(/复用/.test(again.note), 'note 说明是复用：' + again.note);

    section('[8] 强制居中（排障开关）也要能用');
    const centered = await autocrop.fillMissingCover({ covers: { portrait: coverOf(px) } }, { id: 'bilibili-probe', publish: { coverSlots: { landscape: { ratio: '16:9' } } } }, { autoFocus: false });
    ok(centered.ok === true && centered.width === 1080 && centered.height === 608, 'autoFocus:false 仍然产出 1080×608');
    ok(centered.path !== made.path, '居中版和智能取景版是两份成品（文件名带 -center）');

    section('[9] 做不到就说清楚，交给上层退回 need_confirm');
    const noSource = await autocrop.fillMissingCover({ covers: {} }, bili, {});
    ok(noSource.ok === false && noSource.hard === true, '没有源图 → hard 失败');
    ok(/没有可用的源封面/.test(noSource.reason), 'reason 说明原因：' + noSource.reason);
    ok(noSource.wantedName === '横版封面', '带上目标槽位名称：' + noSource.wantedName);

    const gone = path.join(TMP, 'gone.png');
    fs.writeFileSync(gone, Buffer.from('not a png'));
    const bad = await autocrop.fillMissingCover({ covers: { portrait: { path: gone, width: 1080, height: 1920 } } }, bili, {});
    ok(bad.ok === false && bad.hard === true, '源图不是图片 → hard 失败而不是抛错');
    ok(/自动裁横版封面失败/.test(bad.reason), 'reason 带上前缀，方便上层拼话术：' + bad.reason);

    const missing = await autocrop.fillMissingCover({ covers: { portrait: { path: path.join(TMP, 'nope.png'), width: 1080, height: 1920 } } }, bili, {});
    ok(missing.ok === false && missing.hard === true, '源图文件不存在 → 当作没有源图');

    const nothing = await autocrop.fillMissingCover(null, bili, {});
    ok(nothing.ok === false && nothing.hard === true, 'content 缺失也不抛错');
    ok((await autocrop.fillMissingCover({ covers: {} }, null, {})).ok === false, 'platform 缺失也不抛错');

    section('[10] 派生目录可被环境变量改指向（不会污染真实 data/）');
    ok(coverDerive.DERIVED_DIR.indexOf(TMP) === 0, 'DERIVED_DIR 跟着 AH_DATA_DIR：' + coverDerive.DERIVED_DIR);
    ok(derivedCount() === 3, '本用例总共只产出 3 张派生图（横版/竖版/居中版）：' + derivedCount());
  } catch (e) {
    fail++;
    process.exitCode = 1;
    console.error('\n✗ 用例抛错：' + (e && e.stack ? e.stack : e));
  } finally {
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* 清理失败不影响判定 */ }
  }
  console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
})();
