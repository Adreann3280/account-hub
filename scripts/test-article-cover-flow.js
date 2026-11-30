'use strict';
// Real app UI + HTTP, synthetic accounts, temporary database, future-only jobs.
// The browser is restricted to this test origin; no account publisher is run.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const zlib = require('node:zlib');
const { spawn } = require('node:child_process');
const { chromium } = require('playwright-core');

const crc32 = bytes => { let crc = 0xffffffff; for (const byte of bytes) { crc ^= byte; for (let n = 0; n < 8; n++) crc = crc >>> 1 ^ (crc & 1 ? 0xedb88320 : 0); } return (crc ^ 0xffffffff) >>> 0; };
const chunk = (name, data) => { const size = Buffer.alloc(4), sum = Buffer.alloc(4), payload = Buffer.concat([Buffer.from(name), data]); size.writeUInt32BE(data.length); sum.writeUInt32BE(crc32(payload)); return Buffer.concat([size, payload, sum]); };
function png(width, height, color) {
  const header = Buffer.alloc(13); header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2;
  const row = Buffer.alloc(1 + width * 3); for (let x = 1; x < row.length; x += 3) { row[x] = color; row[x + 1] = 100; row[x + 2] = 180; }
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), chunk('IHDR', header), chunk('IDAT', zlib.deflateSync(Buffer.concat(Array(height).fill(row)))), chunk('IEND', Buffer.alloc(0))]);
}
// 高熵图：逐像素随机（固定种子的 xorshift32，可重复），deflate 压不动，体积是真的超限，
// 不再靠私有 chunk 垫体积——那种图重编码必然丢 pad，"压缩成功"是假的
function noiseBytes(length) {
  const out = Buffer.alloc(length);
  let seed = 20261029 >>> 0;
  for (let i = 0; i + 4 <= length; i += 4) {
    seed ^= seed << 13; seed >>>= 0;
    seed ^= seed >>> 17;
    seed ^= seed << 5; seed >>>= 0;
    out.writeUInt32LE(seed >>> 0, i);
  }
  return out;
}
function noisePng(width, height) {
  const header = Buffer.alloc(13); header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 6;
  // 不透明随机像素：alpha 必须固定 255——半透明像素画到 canvas 会被预乘，
  // 低 alpha 处的颜色信息被抹平，重编码就"凭空变小"，测不到真实的体积压缩路径
  const rgb = noiseBytes(width * 3 * height), rows = [];
  for (let y = 0; y < height; y++) {
    const row = Buffer.alloc(1 + width * 4);
    for (let x = 0; x < width; x++) {
      const from = (y * width + x) * 3, to = 1 + x * 4;
      row[to] = rgb[from]; row[to + 1] = rgb[from + 1]; row[to + 2] = rgb[from + 2]; row[to + 3] = 255;
    }
    rows.push(row);
  }
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))]);
}
// 24 位未压缩 BMP：随机像素直接超过 10MB。非 PNG/GIF 走 JPEG 分支、prepared.note 为空，
// 正好覆盖「确实重编码了但不能静默降质」那条提示
function noiseBmp(width, height) {
  const rowBytes = Math.ceil(width * 3 / 4) * 4, size = 54 + rowBytes * height;
  const head = Buffer.alloc(54);
  head.write('BM', 0); head.writeUInt32LE(size, 2); head.writeUInt32LE(54, 10);
  head.writeUInt32LE(40, 14); head.writeInt32LE(width, 18); head.writeInt32LE(height, 22);
  head.writeUInt16LE(1, 26); head.writeUInt16LE(24, 28); head.writeUInt32LE(rowBytes * height, 34);
  return Buffer.concat([head, noiseBytes(rowBytes * height)]);
}

(async () => {
  const root = path.resolve(__dirname, '..');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-article-cover-flow-'));
  const platforms = ['zhihu', 'toutiao', 'baijiahao', 'yiche', 'autohome'];
  const accounts = platforms.map(platform => ({ id: 'test-' + platform, platform, nickname: '测试文章-' + platform,
    fingerprint: require('../lib/fingerprint').buildFingerprint('test-' + platform) }));
  fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify({ version: 1, accounts, contents: [], metrics: [], logs: [], inbox: [], jobs: [], ipLabels: {}, accountMerges: [] }));
  fs.writeFileSync(path.join(dir, 'wechat-sync.json'), JSON.stringify({ enabled: false, autoTrigger: false, intervalMinutes: 0, workDir: dir }));
  const port = await new Promise(resolve => { const listener = net.createServer().listen(0, '127.0.0.1', () => { const number = listener.address().port; listener.close(() => resolve(number)); }); });
  const origin = 'http://127.0.0.1:' + port;
  const child = spawn(process.execPath, ['server.js'], { cwd: root, windowsHide: true,
    env: { ...process.env, AH_DATA_DIR: dir, AH_NO_SEED: '1', AH_PORT: String(port), YICHEN_VAULT_DIR: path.join(dir, 'vault') }, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '', browser;
  child.stdout.on('data', value => logs += value); child.stderr.on('data', value => logs += value);
  const request = async (url, options = {}) => { const response = await fetch(origin + url, { ...options, signal: AbortSignal.timeout(15000), headers: { origin, ...options.headers } }); return { response, body: await response.json() }; };
  try {
    for (let attempt = 0; attempt < 100; attempt++) { if (child.exitCode !== null) throw Error(logs); try { if ((await request('/api/meta')).response.ok) break; } catch (_) {} await new Promise(resolve => setTimeout(resolve, 100)); }
    browser = await chromium.launch({ executablePath: require('../lib/browser').EXEC.path, headless: true });
    const context = await browser.newContext({ viewport: { width: 1500, height: 1100 } });
    await context.route('**/*', route => route.request().url().startsWith(origin + '/') || /^(?:blob:|data:)/.test(route.request().url()) ? route.continue() : route.abort());
    const page = await context.newPage(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    // 全局套用会覆盖已准备槽位时必须二次确认：这里记录弹窗文案，并按 dialogAction 决定接受/取消
    const coverConfirms = [];
    let dialogAction = 'accept';
    page.on('dialog', async dialog => {
      coverConfirms.push(dialog.message());
      await (dialogAction === 'accept' ? dialog.accept() : dialog.dismiss());
    });
    await page.goto(origin, { waitUntil: 'networkidle' });
    await page.click('[data-view="distribute"]');
    await page.check('input[name="distType"][value="article"]');
    for (const account of accounts) await page.check('[data-acc="' + account.id + '"]');
    assert.equal(await page.locator('[data-article-cover-platform]').count(), 5, 'selection immediately shows each selected platform');
    assert.match(await page.locator('[data-article-cover-platform="yiche"]').innerText(), /630×420/);
    assert.equal(await page.locator('[data-article-cover-platform="yiche"] [data-article-cover-slot]').count(), 2);
    await page.fill('#distTitle', '五平台文章封面测试');
    await page.fill('#distArticlePreview', '这是完全隔离的合成文章，验证平台封面独立裁剪与保存。'.repeat(20));
    for (const [index, platform] of platforms.entries()) {
      const chooser = page.waitForEvent('filechooser');
      await page.click('[data-article-cover-choose][data-platform="' + platform + '"][data-slot="main"]');
      await (await chooser).setFiles({ name: platform + '-main.png', mimeType: 'image/png', buffer: png(1200, 800, 30 + index * 30) });
      await page.locator('[data-article-cover-platform="' + platform + '"] .article-cover-file').filter({ hasText: platform + '-main.png' }).waitFor();
    }
    for (const platform of ['yiche', 'autohome']) {
      const portraitChooser = page.waitForEvent('filechooser');
      await page.click('[data-article-cover-choose][data-platform="' + platform + '"][data-slot="portrait"]');
      await (await portraitChooser).setFiles({ name: platform + '-portrait.png', mimeType: 'image/png', buffer: png(960, 1280, 222) });
      await page.getByText(platform + '-portrait.png', { exact: true }).waitFor();
    }
    // Crop only the selected platform: the other platform files must remain intact.
    await page.click('[data-article-cover-crop][data-platform="yiche"][data-slot="main"]');
    await page.locator('#coverStudioDialog[open]').waitFor();
    assert.equal(await page.locator('[data-ratio="3:2"]').getAttribute('aria-pressed'), 'true');
    await page.click('#coverStudioApply');
    await page.waitForFunction(() => distArticleCovers.yiche.main.file.name.endsWith('.jpg'));
    const payload = await page.evaluate(async () => {
      const form = buildDistForm(true);
      form.set('scheduledAt', '2099-12-31T12:30:00+08:00');
      const created = await fetch('/api/distribute/run', { method: 'POST', body: form });
      return { status: created.status, json: await created.json(), fields: [...form.entries()].filter(([, value]) => value instanceof File).map(([field, file]) => [field, file.name]) };
    });
    assert.equal(payload.status, 200, JSON.stringify(payload.json));
    assert.equal(payload.fields.length, 7);
    const detail = (await request('/api/jobs/' + payload.json.jobId)).body.job;
    assert.equal(detail.status, 'scheduled');
    assert.equal(Object.keys(detail.content.articleCovers).length, 5);
    for (const platform of platforms) {
      const cover = detail.content.articleCovers[platform].main;
      assert.ok(fs.existsSync(cover.path)); assert.ok(cover.width > 0 && cover.height > 0);
      assert.equal(cover.name, payload.fields.find(([field]) => field === 'articleCover_' + platform + '_main')[1]);
    }
    assert.equal(detail.content.articleCovers.yiche.portrait.width, 960);
    assert.equal(detail.content.articleCovers.yiche.portrait.height, 1280);
    assert.equal(detail.items.every(item => !item.steps.length), true);
    // Cached JSON preview must keep per-platform crops without recreating jobs.
    await page.click('#btnDistPreview');
    await page.waitForFunction(() => S.distPreview?.items?.length === 5);
    const preview = await page.evaluate(() => S.distPreview);
    for (const platform of platforms) assert.equal(preview.items.find(item => item.platform === platform).cover.name, detail.content.articleCovers[platform].main.name);
    if (process.env.AH_ARTICLE_TEST_SCREENSHOT_DIR) {
      fs.mkdirSync(process.env.AH_ARTICLE_TEST_SCREENSHOT_DIR, { recursive: true });
      await page.addStyleTag({ content: '.toasts { display:none !important; }' });
      await page.locator('[data-article-cover-platform="yiche"]').screenshot({ path: path.join(process.env.AH_ARTICLE_TEST_SCREENSHOT_DIR, 'article-cover-panel.png') });
    }
    assert.equal((await request('/api/jobs')).body.jobs.length, 1);
    const mainPaths = new Set(platforms.map(platform => detail.content.articleCovers[platform].main.path));
    assert.equal(mainPaths.size, 5, 'platforms keep independent crop files');
    // 从正文配图选题图：3 张不同尺寸的配图，推荐第 2 张（1200×800），点它就套用到所有平台的槽位
    await page.setInputFiles('#distImages', [
      { name: 'body-1.png', mimeType: 'image/png', buffer: png(100, 80, 10) },
      { name: 'body-2.png', mimeType: 'image/png', buffer: png(1200, 800, 120) },
      { name: 'body-3.png', mimeType: 'image/png', buffer: png(480, 320, 200) },
    ]);
    await page.locator('[data-article-cover-from-article]').filter({ hasText: '3 张' }).waitFor();
    assert.equal(await page.evaluate(() => document.querySelector('[data-article-cover-from-article]').disabled), false);
    await page.click('[data-article-cover-from-article]');
    await page.locator('#distArticleImagePicker[open]').waitFor();
    assert.equal(await page.locator('#distArticleImagePickerGrid .article-image-pick').count(), 3, 'every body image is offered once');
    assert.equal(await page.locator('#distArticleImagePickerGrid img').count(), 3, 'each tile has a thumbnail');
    // 打开弹窗只做推荐，不许替用户写槽位：这时 7 个槽位还是上一轮手选/裁剪的结果，没有 source
    assert.equal(await page.evaluate(() => Object.values(distArticleCovers)
      .some(slots => Object.values(slots).some(cover => cover.source))), false, 'opening the picker never auto-applies a cover');
    assert.equal(await page.locator('#distArticleImagePickerGrid .article-image-pick.best').count(), 1, 'exactly one recommendation');
    assert.equal(await page.locator('#distArticleImagePickerGrid .article-image-pick.best .article-image-pick-size').innerText(), '1200×800');
    assert.match(await page.locator('#distArticleImagePickerGrid .article-image-pick.best [data-article-image-tag]').innerText(), /推荐/);
    if (process.env.AH_ARTICLE_TEST_SCREENSHOT_DIR) {
      await page.addStyleTag({ content: '.toasts { display:none !important; }' });
      await page.screenshot({ path: path.join(process.env.AH_ARTICLE_TEST_SCREENSHOT_DIR, 'article-image-picker.png') });
    }
    // 已经有 7 个手选/裁剪好的槽位：点全局套用必须先确认，确认文案要写清覆盖谁、不可恢复
    coverConfirms.length = 0;
    await page.click('[data-pick-article-image="1"]');
    await page.waitForFunction(() => !document.querySelector('#distArticleImagePicker').open);
    assert.equal(await page.evaluate(() => distArticlePickerUrls.length), 0, 'closing the picker revokes every thumbnail objectURL');
    assert.equal(await page.evaluate(() => document.querySelectorAll('#distArticleImagePickerGrid img').length), 0, 'and drops the decoded thumbnails');
    await page.waitForFunction(() => Object.values(distArticleCovers).every(slots => Object.values(slots)
      .every(cover => cover.source && cover.source.kind === 'article' && cover.source.index === 1)));
    // 覆盖不是静默的：确认弹窗先出现，文案逐条列出被覆盖的平台·槽位，并说明不可恢复
    assert.equal(coverConfirms.length, 1, 'overwriting prepared slots asks for confirmation first');
    assert.match(coverConfirms[0], /这次套用会覆盖 7 个已经准备好的封面槽位/);
    for (const name of ['知乎', '今日头条', '百家号', '易车', '汽车之家']) assert.match(coverConfirms[0], new RegExp(name));
    assert.match(coverConfirms[0], /易车 · 竖版封面（portrait）/, 'the confirmation names every platform and slot it overwrites');
    assert.match(coverConfirms[0], /覆盖后原来的裁剪结果无法恢复/);
    await page.waitForFunction(() => document.querySelector('#toasts')?.textContent.includes('覆盖了 7 个已准备槽位'));
    for (const platform of platforms) {
      const source = await page.locator('[data-article-cover-platform="' + platform + '"] [data-article-cover-slot="main"] [data-article-cover-source]').innerText();
      assert.match(source, /来自正文第 2 张 · body-2\.png/, 'each platform main slot records where the image came from');
    }
    // 各槽位仍按自己的平台规则评估，不因为"用户选了"就当成合格
    const mainStates = await page.evaluate(() => {
      const covers = ArticleCover.summarize(mediaPlatformRows(), distArticleCovers);
      return Object.fromEntries(covers.rows.map(row => [row.id, row.slots.find(slot => slot.id === 'main').state]));
    });
    assert.deepEqual(mainStates, { zhihu: 'ready', toutiao: 'crop', baijiahao: 'unverified', yiche: 'ready', autohome: 'crop' });
    assert.equal(await page.evaluate(() => ArticleCover.summarize(mediaPlatformRows(), distArticleCovers)
      .rows.find(row => row.id === 'yiche').slots.find(slot => slot.id === 'portrait').state), 'crop', 'the portrait slot keeps its own crop warning');
    if (process.env.AH_ARTICLE_TEST_SCREENSHOT_DIR) {
      await page.addStyleTag({ content: '.toasts { display:none !important; }' });
      await page.locator('[data-article-cover-platform="yiche"]').screenshot({ path: path.join(process.env.AH_ARTICLE_TEST_SCREENSHOT_DIR, 'article-cover-from-body.png') });
    }
    const bodyFields = await page.evaluate(() => [...buildDistForm(true).entries()]
      .filter(([, value]) => value instanceof File).map(([field, file]) => [field, file.name]));
    for (const platform of platforms) {
      const field = bodyFields.find(([name]) => name === 'articleCover_' + platform + '_main');
      assert.ok(field, 'articleCover_' + platform + '_main is still submitted as a File');
      assert.equal(field[1], 'body-2.png');
    }
    const coverSnapshot = () => page.evaluate(() => Object.fromEntries(Object.entries(distArticleCovers)
      .flatMap(([platform, slots]) => Object.entries(slots).map(([slot, cover]) => [platform + '.' + slot, cover.file.name]))));
    // 已有裁剪结果时点全局选图 → 取消 → 一个槽位都不写
    const beforeCancel = await coverSnapshot();
    dialogAction = 'dismiss'; coverConfirms.length = 0;
    await page.click('[data-article-cover-from-article]');
    await page.locator('#distArticleImagePicker[open]').waitFor();
    await page.click('[data-pick-article-image="0"]');
    await page.waitForFunction(() => !document.querySelector('#distArticleImagePicker').open);
    await page.waitForFunction(() => document.querySelector('#toasts')?.textContent.includes('已取消套用'));
    assert.equal(coverConfirms.length, 1, 'the confirmation is still raised, only the answer differs');
    assert.deepEqual(await coverSnapshot(), beforeCancel, 'cancelling the confirmation writes nothing: prepared crops survive');
    dialogAction = 'accept';
    // 没有已准备槽位时不弹确认（别把常规操作变成两步）
    await page.evaluate(() => { for (const platform of Object.keys(distArticleCovers)) delete distArticleCovers[platform]; });
    coverConfirms.length = 0;
    await page.click('[data-article-cover-from-article]');
    await page.locator('#distArticleImagePicker[open]').waitFor();
    await page.click('[data-pick-article-image="0"]');
    await page.waitForFunction(() => Object.keys(distArticleCovers).length === 5 && Object.values(distArticleCovers)
      .every(slots => Object.values(slots).every(cover => cover.source && cover.source.index === 0)));
    assert.equal(coverConfirms.length, 0, 'an empty panel needs no confirmation');
    // 同一张正文图单独裁过一次后，再点同一张的「选它」同样要确认：不然裁剪结果会被静默换回原图
    await page.click('[data-article-cover-crop][data-platform="yiche"][data-slot="main"]');
    await page.locator('#coverStudioDialog[open]').waitFor();
    await page.click('#coverStudioApply');
    await page.waitForFunction(() => distArticleCovers.yiche.main.cropped === true
      && distArticleCovers.yiche.main.file.name.endsWith('.jpg'));
    const croppedName = await page.evaluate(() => distArticleCovers.yiche.main.file.name);
    coverConfirms.length = 0;
    await page.click('[data-article-cover-from-article]');
    await page.locator('#distArticleImagePicker[open]').waitFor();
    await page.click('[data-pick-article-image="0"]');
    await page.waitForFunction(() => !document.querySelector('#distArticleImagePicker').open);
    await page.waitForFunction(() => distArticleCovers.yiche.main.file.name === 'body-1.png');
    assert.equal(coverConfirms.length, 1, 're-applying the same body image over a crop is not silent');
    assert.match(coverConfirms[0], /这次套用会覆盖 1 个已经准备好的封面槽位/);
    assert.match(coverConfirms[0], /易车 · 文章封面（main）/, 'the cropped slot is named, not counted as "same image"');
    assert.notEqual(await page.evaluate(() => distArticleCovers.yiche.main.file.name), croppedName,
      'after confirming, the crop is replaced by the plain body image');
    // 「选它并裁剪」：只对第一个带比例的目标槽位进裁剪器，其余槽位先按原图套用；取消裁剪不覆盖原图
    coverConfirms.length = 0;
    await page.click('[data-article-cover-from-article]');
    await page.locator('#distArticleImagePicker[open]').waitFor();
    // 按钮文案必须写明按哪个平台的比例裁（primary 是头条，不是用户当前看的平台）
    assert.match(await page.locator('[data-pick-article-image-crop="2"]').innerText(), /选它并按 今日头条 113:88 裁剪/);
    await page.click('[data-pick-article-image-crop="2"]');
    await page.locator('#coverStudioDialog[open]').waitFor();
    assert.equal(await page.locator('#coverStudioRatios [data-ratio="113:88"]').getAttribute('aria-pressed'), 'true');
    await page.click('#coverStudioCancel');
    await page.waitForFunction(() => !document.querySelector('#coverStudioDialog').open);
    assert.equal(await page.evaluate(() => distArticleCovers.toutiao.main.source.index), 2);
    assert.equal(await page.evaluate(() => distArticleCovers.yiche.main.file.name), 'body-3.png', 'cancelling the quick crop keeps the applied body image');
    assert.equal(await page.evaluate(() => document.querySelector('#distArticleImagePicker').open), false);
    assert.equal(coverConfirms.length, 1, 'replacing body-1 covers with body-3 also asks before overwriting');
    assert.match(coverConfirms[0], /这次套用会覆盖 7 个已经准备好的封面槽位/);
    const invalid = new FormData();
    invalid.append('contentType', 'article'); invalid.append('title', '尺寸不足的隔离封面');
    invalid.append('desc', '验证服务端拒绝尺寸不足的封面。'.repeat(20));
    invalid.append('accountIds', JSON.stringify(['test-autohome'])); invalid.append('mode', 'fill');
    invalid.append('scheduledAt', '2099-12-31T12:30:00+08:00');
    invalid.append('articleCover_autohome_main', new Blob([png(100, 100, 40)], { type: 'image/png' }), 'too-small.png');
    const rejected = await request('/api/distribute/run', { method: 'POST', body: invalid });
    assert.equal(rejected.response.status, 422, JSON.stringify(rejected.body));
    assert.equal(rejected.body.code, 'ARTICLE_COVER_INVALID');
    assert.equal((await request('/api/jobs')).body.jobs.length, 1, 'invalid cover must not create a job');
    // Moving to another draft clears cover files, including pending pick state.
    await page.evaluate(() => clearDistMedia());
    assert.equal(await page.evaluate(() => Object.keys(distArticleCovers).length), 0);
    assert.equal(await page.evaluate(() => distArticlePickerUrls.length), 0, 'clearing the draft also drops picker thumbnails');
    // 超过 10MB 的正文图：不能因为体积被判成"不可用"——会被压缩的槽位要说"选后尝试自动压缩"
    const noisy = noisePng(2200, 1700);
    assert.ok(noisy.length > 10 * 1024 * 1024, 'fixture must really exceed the ceiling: ' + noisy.length);
    await page.setInputFiles('#distImages', [{ name: 'huge-body.png', mimeType: 'image/png', buffer: noisy }]);
    await page.locator('[data-article-cover-from-article]').filter({ hasText: '1 张' }).waitFor();
    await page.click('[data-article-cover-from-article]');
    await page.locator('#distArticleImagePicker[open]').waitFor();
    const hugeHint = await page.locator('#distArticleImagePickerGrid .article-image-pick-hint').innerText();
    assert.match(hugeHint, /7 个选后尝试自动压缩体积/, 'oversize-but-compressible slots are not counted as failures');
    assert.doesNotMatch(hugeHint, /尺寸或格式不符/, 'compression-only problems never show up as unusable');
    assert.match(await page.locator('#distArticleImagePickerGrid .article-image-pick').getAttribute('title'),
      /autohome 横版封面：体积超限，选后自动压缩/, 'each slot still reports its own verdict');
    // 标签承诺的上限必须是压缩产物的真实上限（10MB），不是 20MB 的头条槽位上限
    assert.match(await page.locator('#distArticleImagePickerGrid [data-article-image-tag]').innerText(),
      /体积 \d+\.\dMB，选后会尝试压到 10MB 内（压不下来会提示并保留原图）/);
    assert.equal(await page.locator('#distArticleImagePickerGrid .article-image-pick.best').count(), 1, 'size alone never disqualifies a recommendation');
    assert.equal(await page.evaluate(() => Object.keys(distArticleCovers).length), 0, 'opening the picker still writes nothing');
    // 点选超限图：产物必须真的落在上限之内，光"标签说会压"不算数
    await page.click('[data-pick-article-image="0"]');
    await page.waitForFunction(() => Object.keys(distArticleCovers).length === 5 && Object.values(distArticleCovers)
      .every(slots => Object.values(slots).every(cover => cover.file && cover.source && cover.source.key)));
    const shrunken = await page.evaluate(() => Object.values(distArticleCovers).flatMap(slots => Object.values(slots))
      .map(cover => ({ size: cover.file.size, type: cover.file.type })));
    assert.equal(shrunken.length, 7, 'every target slot receives the compressed file');
    for (const cover of shrunken) assert.ok(cover.size < 10 * 1024 * 1024,
      'compressed output must stay inside the promised ceiling: ' + cover.size);
    assert.ok(shrunken.every(cover => /^image\/(jpeg|png)$/.test(cover.type)), 'the output is a re-encoded image');
    await page.waitForFunction(() => document.querySelector('#toasts')?.textContent.includes('已把正文第 1 张套用到 7 个封面槽位'));
    // 重编码过就必须说出来（PNG 走无损/转 JPEG 都算），不能静默降质
    assert.match(await page.locator('#toasts').innerText(), /已转 JPEG|已重编码为 (PNG|JPEG)（原 \d+\.\dMB）/,
      're-encoding is announced instead of silently degrading the image');
    // 同上，但走 prepared.note 为空的 JPEG 分支（BMP 输入）：toast 必须自己补一句"已重编码为 JPEG"
    await page.evaluate(() => clearDistMedia());
    await page.setInputFiles('#distImages', [{ name: 'huge-body.bmp', mimeType: 'image/bmp', buffer: noiseBmp(2100, 1800) }]);
    await page.locator('[data-article-cover-from-article]').filter({ hasText: '1 张' }).waitFor();
    await page.click('[data-article-cover-from-article]');
    await page.locator('#distArticleImagePicker[open]').waitFor();
    assert.equal(await page.locator('#distArticleImagePickerGrid .article-image-pick').count(), 1);
    await page.click('[data-pick-article-image="0"]');
    await page.waitForFunction(() => Object.keys(distArticleCovers).length === 5 && Object.values(distArticleCovers)
      .every(slots => Object.values(slots).every(cover => cover.file && cover.file.type === 'image/jpeg')));
    await page.waitForFunction(() => /已重编码为 JPEG（原 \d+\.\dMB）/.test(document.querySelector('#toasts')?.textContent || ''));
    const bmpSizes = await page.evaluate(() => Object.values(distArticleCovers).flatMap(slots => Object.values(slots))
      .map(cover => cover.file.size));
    for (const size of bmpSizes) assert.ok(size < 10 * 1024 * 1024, 'the BMP also lands under the ceiling: ' + size);
    // 覆盖判定按文件身份，不按正文下标：删掉正文第 1 张后第 2 张变成 index 0，
    // 再用它套用时是"换成另一张图"，必须弹确认，不能因为下标相同就静默覆盖
    await page.evaluate(() => clearDistMedia());
    await page.setInputFiles('#distImages', [
      { name: 'body-a.png', mimeType: 'image/png', buffer: png(1200, 800, 10) },
      { name: 'body-b.png', mimeType: 'image/png', buffer: png(800, 600, 200) },
    ]);
    await page.locator('[data-article-cover-from-article]').filter({ hasText: '2 张' }).waitFor();
    await page.click('[data-article-cover-from-article]');
    await page.locator('#distArticleImagePicker[open]').waitFor();
    coverConfirms.length = 0;
    await page.click('[data-pick-article-image="0"]');
    await page.waitForFunction(() => Object.keys(distArticleCovers).length === 5 && Object.values(distArticleCovers)
      .every(slots => Object.values(slots).every(cover => cover.source && cover.source.name === 'body-a.png')));
    assert.equal(coverConfirms.length, 0, 'applying onto an empty panel needs no confirmation');
    await page.evaluate(() => setInputFiles('#distImages', Array.from(document.querySelector('#distImages').files).slice(1)));
    await page.locator('[data-article-cover-from-article]').filter({ hasText: '1 张' }).waitFor();
    await page.click('[data-article-cover-from-article]');
    await page.locator('#distArticleImagePicker[open]').waitFor();
    coverConfirms.length = 0;
    await page.click('[data-pick-article-image="0"]');
    await page.waitForFunction(() => Object.values(distArticleCovers)
      .every(slots => Object.values(slots).every(cover => cover.source && cover.source.name === 'body-b.png')));
    assert.equal(coverConfirms.length, 1, 'a different file at the same body index is an overwrite, not a no-op');
    assert.match(coverConfirms[0], /这次套用会覆盖 7 个已经准备好的封面槽位/);
    assert.match(await page.locator('[data-article-cover-platform="yiche"] [data-article-cover-slot="main"] [data-article-cover-source]').innerText(),
      /来自正文第 1 张 · body-b\.png/, 'the shift is only visible through the displayed index');
    // 只选规则未知的平台（百家号这类）：比例待确认，不许把"排第一张"说成"推荐"
    for (const platform of ['zhihu', 'toutiao', 'yiche', 'autohome']) await page.uncheck('[data-acc="test-' + platform + '"]');
    await page.evaluate(() => clearDistMedia()); // 文章模式下新选的图会追加，先清空再放这两张
    await page.setInputFiles('#distImages', [
      { name: 'unverified-1.png', mimeType: 'image/png', buffer: png(1200, 800, 10) },
      { name: 'unverified-2.png', mimeType: 'image/png', buffer: png(1200, 800, 200) },
    ]);
    await page.locator('[data-article-cover-from-article]').filter({ hasText: '2 张' }).waitFor();
    await page.click('[data-article-cover-from-article]');
    await page.locator('#distArticleImagePicker[open]').waitFor();
    assert.equal(await page.locator('#distArticleImagePickerGrid .article-image-pick.best').count(), 0,
      'unverified platforms alone never produce a recommendation');
    assert.match(await page.locator('#distArticleImagePickerHint').innerText(),
      /各平台比例待确认，无法给出推荐，请按原图自行判断/);
    assert.deepEqual(await page.locator('#distArticleImagePickerGrid [data-article-image-tag]').allInnerTexts(),
      ['比例待确认', '比例待确认'], 'both tiles are labelled honestly instead of one being crowned');
    await page.click('#distArticleImagePickerClose');
    // 知乎：verified 但只有 maxMB 一个硬性约束，两张都合格时同样是并列，不能挑一张当推荐
    await page.uncheck('[data-acc="test-baijiahao"]');
    await page.check('[data-acc="test-zhihu"]');
    assert.deepEqual(await page.evaluate(() => mediaPlatformRows().map(row => row.id)), ['zhihu']);
    await page.click('[data-article-cover-from-article]');
    await page.locator('#distArticleImagePicker[open]').waitFor();
    assert.equal(await page.locator('#distArticleImagePickerGrid .article-image-pick.best').count(), 0,
      'a single-constraint (file-size only) platform never crowns one of several valid images');
    assert.match(await page.locator('#distArticleImagePickerHint').innerText(), /多张配图在已核实的槽位上得分相同/);
    assert.deepEqual(await page.locator('#distArticleImagePickerGrid [data-article-image-tag]').allInnerTexts(), ['可用', '可用']);
    await page.click('#distArticleImagePickerClose');
    // 一张都不合格（topScore === 0）时，退场文案必须说"没有一张合格"，不能复用"得分相同"
    await page.uncheck('[data-acc="test-zhihu"]');
    await page.check('[data-acc="test-autohome"]');
    await page.evaluate(() => clearDistMedia());
    await page.setInputFiles('#distImages', [
      { name: 'tiny-1.png', mimeType: 'image/png', buffer: png(100, 80, 60) },
      { name: 'tiny-2.png', mimeType: 'image/png', buffer: png(120, 90, 160) },
    ]);
    await page.locator('[data-article-cover-from-article]').filter({ hasText: '2 张' }).waitFor();
    await page.click('[data-article-cover-from-article]');
    await page.locator('#distArticleImagePicker[open]').waitFor();
    assert.equal(await page.evaluate(() => ArticleCover.rankSlots(articleCoverSlots(), [], { willShrink: true }).constrainedSlotCount), 2,
      'autohome contributes two constrained slots');
    assert.match(await page.locator('#distArticleImagePickerHint').innerText(),
      /当前没有一张配图满足已核实的硬性要求/, 'nothing qualifies is a different reason than a tie');
    assert.deepEqual(await page.locator('#distArticleImagePickerGrid [data-article-image-tag]').allInnerTexts(),
      ['尺寸偏小', '尺寸偏小']);
    await page.click('#distArticleImagePickerClose');
    assert.deepEqual(errors, []);
    assert.deepEqual(fs.readdirSync(path.join(dir, 'profiles')), []);
    console.log('PASS: real app + isolated HTTP: five selected platforms immediately show article-cover guidance, independent seven cover files, Yiche3:2 crop, preview-cache routing, durable future job and draft reset;' +
      ' body-image picker offers all 3 images with one recommendation, applying the 2nd first raises a confirmation listing every overwritten platform slot and mentions the overwrite in its toast,' +
      ' cancelling that confirmation leaves every prepared cover untouched, an empty panel applies without confirmation, and the quick-crop path opens CoverStudio on the first ratio slot without clobbering the applied image on cancel;' +
      ' an 11MB body image is reported per slot as "will be compressed" instead of unusable and selecting it really writes files under the 10MB ceiling (high-entropy fixture, no pad chunk), a BMP that is re-encoded with an empty note still announces "已重编码为 JPEG",' +
      ' overwrite detection follows the file identity so a shifted body index is not mistaken for the same image, unverified-only platforms produce no recommendation at all, a zhihu-only (file-size-only) platform never crowns one of two valid images, and an autohome-only panel where nothing qualifies says so instead of blaming a tie;' +
      ' articleCover_<platform>_main still submits as a File; no account browser or publishing.');
  } finally {
    if (browser) await browser.close();
    if (child.exitCode === null) { child.kill(); await new Promise(resolve => child.once('exit', resolve)); }
    const absolute = path.resolve(dir);
    assert.equal(path.dirname(absolute).toLowerCase(), path.resolve(os.tmpdir()).toLowerCase());
    assert.ok(path.basename(absolute).startsWith('ah-article-cover-flow-'));
    fs.rmSync(absolute, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
