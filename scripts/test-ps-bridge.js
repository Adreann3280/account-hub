'use strict';
/**
 * Photoshop 图层桥接 + 账号浏览器扩展 —— 不需要真 Photoshop、不需要浏览器
 *
 * 锁三件事：
 *   1) JSX 生成器：12 个操作都能生成语法合法的脚本，参数以 JSON 字面量内联（不依赖 ExtendScript
 *      的 `arguments`），每个脚本都以 __write 收尾、整体包在 try/catch 里 —— 否则 PS 里报错时
 *      只会弹个对话框，Node 侧拿不到任何错误信息。
 *   2) 模拟后端：sample → inspect → replace → move → transform → export 全流程真的改状态、
 *      真的能导出 PNG；错误码（找不到图层 / 找不到文档 / 图片不存在）能被上层正确分类。
 *   3) 扩展接线：壹伴的 manifest 就位、launchArgs 真的生成 --load-extension，且
 *      --disable-extensions 被从 Playwright 默认参数里摘掉（否则扩展永远加载不上）。
 *
 * 数据目录走 AH_TEST_DATA_DIR / AH_DATA_DIR，跑完不往真实 data/ 里留东西：
 *   node scripts/test-ps-bridge.js
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-bridge-'));
process.env.AH_DATA_DIR = process.env.AH_TEST_DATA_DIR || isolated;
process.env.AH_PS = 'mock';
process.env.AH_PS_POWERSHELL = process.env.AH_PS_POWERSHELL || '';

const psJsx = require(path.join(root, 'lib', 'ps-jsx'));
const ps = require(path.join(root, 'lib', 'photoshop'));
const extensions = require(path.join(root, 'lib', 'extensions'));

const checks = [];
function ok(name, pass, detail = '') {
  checks.push({ name, pass: !!pass, detail });
  console.log(`${pass ? 'ok  ' : 'FAIL'} ${name}${detail ? '   —— ' + detail : ''}`);
}

// 这些调用都是 async 的，只 catch 同步抛出的异常会把 Promise 拒绝漏成未捕获异常
async function codeOf(fn) {
  try {
    const value = await fn();
    return { ok: true, value };
  } catch (error) {
    return { ok: false, error };
  }
}

/* ---------------- 1. JSX 生成器 ---------------- */
console.log('· JSX 生成');

const ops = Object.keys(psJsx.OPS).map((k) => psJsx.OPS[k]);
ok('OPS 覆盖 12 个操作', ops.length === 12, ops.join(', '));

const sampleParams = {
  document: 0,
  layer: '主图',
  imagePath: 'C:/tmp/a.png',
  fit: 'cover',
  align: 'center',
  x: 10,
  y: 20,
  scale: 120,
};
const broken = [];
for (const op of ops) {
  const code = psJsx.build(op, sampleParams, 'C:/tmp/out.json');
  if (!code || code.length < 400) { broken.push(`${op}:empty`); continue; }
  try {
    // ExtendScript 是 ES3，能被现代解析器解析（这里只验语法，不执行）
    new vm.Script(code, { filename: `${op}.jsx` });
  } catch (error) {
    broken.push(`${op}:${error.message}`);
    continue;
  }
  if (!/__write\(\{\s*ok:\s*true/.test(code)) broken.push(`${op}:no-success-write`);
  if (!/catch\s*\(\s*__err/.test(code)) broken.push(`${op}:no-catch`);
  if (/\barguments\b/.test(code)) broken.push(`${op}:uses-arguments`);
  if (!code.includes('C:/tmp/out.json')) broken.push(`${op}:no-out-path`);
}
ok('每个操作都能生成可解析、带 try/catch 与 __write 的脚本', broken.length === 0, broken.join(' | '));

const injected = psJsx.build('inspect', { document: 1, layer: '带"引号"的\\名字' }, 'C:/tmp/o.json');
ok('参数以 JSON 字面量内联且做了转义', /var P = \{/.test(injected) && injected.includes('\\"引号\\"'),
  injected.match(/var P = \{[^\n]*/)?.[0]?.slice(0, 90) || '');

ok('rulerUnits 用完会还原（finally）', /finally\s*\{[^}]*rulerUnits\s*=\s*__oldUnits/.test(
  psJsx.build('inspect', {}, 'C:/tmp/o.json')));

const textItem = { contents: '原文\r第二行', size: 40 };
const textLayer = { id: 42, name: '标题', kind: 'TEXT', textItem };
const textDoc = { id: 10, name: '封面.psd', layers: [textLayer] };
function textJsx(params) {
  let result;
  vm.runInNewContext(psJsx.build('replaceText', { document: 0, documentId: '10', layer: '42', ...params }, 'out.json'), {
    app: { documents: [textDoc], activeDocument: textDoc },
    LayerKind: { TEXT: 'TEXT' },
    File: function () {
      this.open = () => true;
      this.write = (data) => { result = JSON.parse(data); };
      this.close = () => {};
    }
  });
  return result;
}
const staleText = textJsx({ text: '待发布', expectedText: '旧文案' });
ok('拒绝覆盖 Photoshop 中已经变化的文字', staleText.ok === false && textItem.contents === '原文\r第二行');
const wrongDoc = textJsx({ documentId: '20', text: '其他文档', expectedText: null });
ok('文档索引变化时按文档 ID 拒绝写入', wrongDoc.ok === false && textItem.contents === '原文\r第二行');
const newText = '新文案\n第二行';
const updated = textJsx({ text: newText, expectedText: '原文\n第二行' });
ok('原地更新文字图层并转换换行符', updated.ok && updated.result.text === newText
  && textItem.contents === '新文案\r第二行' && textItem.size === 40);

/* ---------------- 2. 模拟后端全流程 ---------------- */
(async () => {
  console.log('\n· 模拟后端');

  const status = await ps.status();
  ok('status 走 mock 且可用', status.backend === 'mock' && status.available === true,
    `${status.backend} / ${status.name || ''}`);

  const created = await ps.createSample({});
  ok('sample 建出示例文档', created.document && created.document.width === 1200 && created.layers === 3,
    `${created.document?.name} layers=${created.layers}`);

  const docIndex = created.document.index;
  const first = await ps.inspectDocument({ document: docIndex });
  const names = first.layers.map((l) => l.name);
  ok('inspect 列出三层图层', first.layers.length === 3, names.join(' / '));
  const main = first.layers.find((l) => l.name === '主图');
  ok('图层带画布坐标（bounds 是对象）',
    !!main && main.bounds.width > 0 && main.bounds.height > 0 && Number.isFinite(main.bounds.left),
    main ? JSON.stringify(main.bounds) : '');
  ok('图层带可显示的图片地址', !!main && /^\//.test(String(main.imageUrl || '')), main?.imageUrl || '');
  ok('背景层也标记为可编辑（换图时先复制副本）', first.layers.every((l) => l.name === '主图' || l.editable !== false),
    first.layers.map((l) => `${l.name}:${l.editable}`).join(' '));

  const replacement = path.join(root, 'data', 'samples', 'cover-3x4.png');
  const replaced = await ps.replaceLayer({ document: docIndex, layer: main.id, imagePath: replacement, fit: 'cover' });
  ok('替换图层图片成功', !!replaced.layer && replaced.method !== undefined,
    `method=${replaced.method} bounds=${JSON.stringify(replaced.layer?.bounds)}`);
  ok('替换后仍停在原来的框里（不会把图层弹到别处）',
    !!replaced.layer && replaced.layer.bounds.left === main.bounds.left && replaced.layer.bounds.top === main.bounds.top,
    `${JSON.stringify(main.bounds)} → ${JSON.stringify(replaced.layer?.bounds)}`);

  const moved = await ps.moveLayer({ document: docIndex, layer: main.id, x: main.bounds.left + 60, y: main.bounds.top + 30 });
  ok('拖动图层生效',
    moved.layer.bounds.left === main.bounds.left + 60 && moved.layer.bounds.top === main.bounds.top + 30,
    JSON.stringify(moved.layer.bounds));
  ok('拖动不改变尺寸', moved.layer.bounds.width === main.bounds.width && moved.layer.bounds.height === main.bounds.height,
    `${moved.layer.bounds.width}×${moved.layer.bounds.height}`);

  const scaled = await ps.transformLayer({ document: docIndex, layer: main.id, width: 480, height: 360 });
  ok('缩放图层生效（按原比例装进目标框，不硬拉变形）',
    scaled.layer.bounds.width === 480 && Math.abs(scaled.layer.bounds.height - 368) <= 1,
    JSON.stringify(scaled.layer.bounds));

  const again = await ps.inspectDocument({ document: docIndex });
  const refreshed = again.layers.find((l) => l.id === main.id);
  ok('重新 inspect 与写入结果一致',
    refreshed && refreshed.bounds.width === 480 && refreshed.bounds.left === scaled.layer.bounds.left,
    JSON.stringify(refreshed?.bounds));

  // 导出的主力路径是「服务端调 scripts/ps/compose.ps1 用 System.Drawing 合成」；
  // 沙箱里拿不到 spawn 权限时会 EPERM，那条分支算跳过（正常 shell 里会真的跑）。
  const onePixel = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const direct = await ps.exportDocument({ document: docIndex, format: 'png', dataUrl: onePixel });
  const directHead = fs.readFileSync(direct.path).subarray(0, 8);
  ok('前端合成结果可以直写导出（不走 Photoshop）',
    directHead[0] === 0x89 && directHead.toString('latin1', 1, 4) === 'PNG' && direct.width === 1200,
    `${direct.path} ${fs.statSync(direct.path).size}B`);

  let composed = null;
  try {
    composed = await ps.exportDocument({ document: docIndex, format: 'png' });
  } catch (error) {
    if (error && error.code === 'EPERM') {
      console.log('skip 服务端合成导出（当前环境禁止 spawn PowerShell，正常 shell 里会跑）');
    } else {
      throw error;
    }
  }
  if (composed) {
    const head = fs.readFileSync(composed.path).subarray(0, 8);
    ok('服务端合成导出真的落盘且是 PNG',
      head[0] === 0x89 && head.toString('latin1', 1, 4) === 'PNG' && composed.width === 1200 && composed.height === 800,
      `${composed.path} ${fs.statSync(composed.path).size}B ${composed.width}×${composed.height}`);
  }

  const saved = await codeOf(() => ps.saveDocument({ document: docIndex, path: '' }));
  ok('模拟模式保存 PSD 会明确拒绝（不是静默成功）',
    !saved.ok && saved.error.code === 'PS_MOCK_NO_SAVE',
    saved.ok ? '' : saved.error.message);

  console.log('\n· 错误分类');
  const missingImage = await codeOf(() => ps.replaceLayer({ document: docIndex, layer: main.id, imagePath: 'C:/no/such/file.png' }));
  ok('图片不存在 → PS_IMAGE_MISSING', !missingImage.ok && missingImage.error.code === 'PS_IMAGE_MISSING',
    missingImage.ok ? '' : `${missingImage.error.code} ${missingImage.error.message}`);

  const missingLayer = await codeOf(() => ps.moveLayer({ document: docIndex, layer: '不存在的图层', x: 1, y: 2 }));
  ok('图层不存在 → PS_LAYER_NOT_FOUND', !missingLayer.ok && missingLayer.error.code === 'PS_LAYER_NOT_FOUND',
    missingLayer.ok ? '' : missingLayer.error.code);

  const missingDoc = await codeOf(() => ps.inspectDocument({ document: 99 }));
  ok('文档不存在 → PS_NO_DOCUMENT', !missingDoc.ok && missingDoc.error.code === 'PS_NO_DOCUMENT',
    missingDoc.ok ? '' : missingDoc.error.code);

  const badExt = await codeOf(() => ps.replaceLayer({ document: docIndex, layer: main.id, imagePath: 'C:/tmp/x.exe' }));
  ok('不支持的图片后缀 → PS_IMAGE_UNSUPPORTED', !badExt.ok && badExt.error.code === 'PS_IMAGE_UNSUPPORTED',
    badExt.ok ? '' : badExt.error.code);

  /* ---------------- 3. 扩展接线 ---------------- */
  console.log('\n· 账号浏览器扩展');

  const yiban = extensions.yiban();
  ok('壹伴 manifest 就位且是 MV3', yiban.present === true && Number(yiban.manifestVersion) >= 3,
    `${yiban.version} mv${yiban.manifestVersion} ${yiban.dir}`);
  ok('默认只挂公众号', JSON.stringify(yiban.platforms) === '["wechat"]', JSON.stringify(yiban.platforms));

  const wechat = extensions.forPlatform('wechat');
  const toutiao = extensions.forPlatform('toutiao');
  ok('wechat 命中扩展、toutiao 不挂', wechat.length === 1 && toutiao.length === 0,
    `${wechat.length}/${toutiao.length}`);

  const args = wechat.length ? extensions.launchArgs(wechat) : [];
  ok('launchArgs 带上 --load-extension 与 --disable-extensions-except',
    args.some((a) => a.startsWith('--load-extension=')) && args.some((a) => a.startsWith('--disable-extensions-except=')),
    args.map((a) => a.slice(0, 46)).join(' | '));

  const ignore = extensions.ignoreDefaultArgs(wechat, ['--enable-automation']);
  ok('需要侧载时把 --disable-extensions 从默认参数里摘掉',
    ignore.includes('--disable-extensions') && ignore.includes('--enable-automation'),
    ignore.join(', '));
  ok('不需要侧载时不动默认参数', JSON.stringify(extensions.ignoreDefaultArgs([], ['--enable-automation']))
    === JSON.stringify(['--enable-automation']));

  /* ---------------- 4. 接线静态断言 ---------------- */
  console.log('\n· 接线静态断言');
  const browserSrc = fs.readFileSync(path.join(root, 'lib', 'browser.js'), 'utf8');
  ok('browser.js 把扩展参数拼进启动参数', /\.\.\.extArgs/.test(browserSrc) && /extensions\.launchArgs\(/.test(browserSrc));
  ok('browser.js 用 extensions.ignoreDefaultArgs 覆盖默认参数',
    /ignoreDefaultArgs:\s*extensions\.ignoreDefaultArgs\(/.test(browserSrc));
  ok('browser.js 打开后探测 service worker 并回写会话',
    /extensions\.inspect\(context/.test(browserSrc) && /extensionState/.test(browserSrc));

  const serverSrc = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
  const psRoutes = ['/api/ps/status', '/api/ps/inspect', '/api/ps/replace-layer', '/api/ps/move-layer',
    '/api/ps/transform-layer', '/api/ps/export', '/api/ps/layer-image', '/api/ps/templates'];
  const missingRoutes = psRoutes.filter((r) => !serverSrc.includes(`'${r}'`));
  ok('server.js 注册了全部 PS 路由', missingRoutes.length === 0, missingRoutes.join(', '));
  ok('server.js 有 /api/extensions', serverSrc.includes("'/api/extensions'"));

  /* ---------------- 汇总 ---------------- */
  const failed = checks.filter((c) => !c.pass);
  console.log(`\n${checks.length - failed.length}/${checks.length} 通过`);
  if (failed.length) {
    console.log('失败用例：' + failed.map((c) => c.name).join('；'));
    process.exitCode = 1;
  }
  try {
    fs.rmSync(isolated, { recursive: true, force: true });
  } catch (error) { /* 临时目录删不掉不影响结论 */ }
})().catch((error) => {
  console.error('用例自身崩了：', error && error.stack ? error.stack : error);
  process.exitCode = 1;
});
