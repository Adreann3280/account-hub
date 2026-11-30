'use strict';
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const { buildArticleDocx } = require('./article-docx');
const { findArticleBody, bodyImages, verifyArticleImages } = require('./article-images');
const { setFilesFromDataTransfer } = require('./file-transfer');

const WORD_PLATFORMS = new Set(['zhihu', 'toutiao', 'baijiahao', 'yiche', 'autohome', 'sohu', 'yidian']);
const WORD_TEXT = /^(?:(?:导入|上传)(?:\s*Word\s*(?:文档|文件)?|\s*(?:文档|文章))|Word\s*(?:导入|上传)|文档导入|文件导入)$/i;
const frames = page => typeof page.frames === 'function' ? page.frames() : [page];
function usesWordImport(id) { return WORD_PLATFORMS.has(id); }

async function wordInput(page, opened = false) {
  const found = [];
  for (const frame of frames(page)) {
    const inputs = frame.locator('input[type="file"]');
    for (let i = 0, n = await inputs.count(); i < n; i++) {
      const input = inputs.nth(i);
      const suitable = await input.evaluate((el, active) => {
        const accept = (el.getAttribute('accept') || '').toLowerCase();
        const label = [el.id, el.name, el.className, el.getAttribute('aria-label')].join(' ');
        if (/image|video|audio|\.png|\.jpe?g|\.mp4|cover|封面/i.test(accept + ' ' + label)) return false;
        for (let node = el, depth = 0; node && depth < 4 && !node.matches('body,html,form'); node = node.parentElement, depth++) {
          const attrs = [node.id, node.className, node.getAttribute('aria-label')].join(' ');
          if (/attachment|附件|attach-file/i.test(attrs + ((node.textContent || '').length < 100 ? ' ' + node.textContent : ''))) return false;
        }
        const dialog = el.closest('[role="dialog"],dialog,.el-dialog,.ant-modal,.upFileLayer');
        if (dialog && !dialog.getClientRects().length) return false;
        const explicit = /\.docx?|wordprocessingml|msword/.test(accept);
        const documentDialog = active && dialog && /Word|文档|\.docx/i.test(dialog.textContent || '');
        return explicit || (!accept && documentDialog);
      }, opened).catch(() => false);
      if (suitable) found.push(input);
    }
  }
  return found.length === 1 ? found[0] : null;
}
async function wordTrigger(page, platformId) {
  for (const frame of frames(page)) {
    if (platformId === 'sohu') {
      const specific = frame.locator('button[aria-label="import"]');
      if (await specific.count() === 1 && await specific.isVisible().catch(() => false)) return specific;
    }
    // Like the extracted Yixiaoer RPA, locate the platform's component before
    // falling back to text. Current Toutiao's import icon has no text/title.
    if (platformId === 'toutiao') {
      const specific = frame.locator('.syl-editor-toolbar .syl-toolbar-tool.doc-import button');
      if (await specific.count() === 1 && await specific.isVisible().catch(() => false)) return specific;
    }
    // 易车's own current editor bundle binds fileHandler to ql-file and labels
    // the tooltip 文档导入. This is a document button, not the ql-image button.
    if (platformId === 'yiche') {
      const specific = frame.locator('button.ql-file');
      if (await specific.count() === 1 && await specific.isVisible().catch(() => false)) return specific;
    }
    const semantic = frame.locator('[data-command="insert-doc"],[data-type="insert-doc"],[title="文档导入"],[aria-label="文档导入"],[title="导入文档"],[aria-label="导入文档"]');
    for (let i = 0, n = await semantic.count(); i < n; i++) if (await semantic.nth(i).isVisible().catch(() => false)) return semantic.nth(i);
    for (const role of ['button', 'menuitem', 'link']) {
      const candidates = frame.getByRole(role, { name: WORD_TEXT });
      for (let i = 0, n = await candidates.count(); i < n; i++) if (await candidates.nth(i).isVisible().catch(() => false)) return candidates.nth(i);
    }
    const candidates = frame.getByText(WORD_TEXT, { exact: true });
    for (let i = 0, n = await candidates.count(); i < n; i++) {
      const loc = candidates.nth(i);
      if (await loc.isVisible().catch(() => false)) return loc;
    }
  }
  return null;
}
async function openWordMenu(page, platformId) {
  for (const frame of frames(page)) {
    // Observed on 2026-11-12: Baijiahao mounts 导入文档 only after opening
    // the UEditor insertion drawer. It is separate from formatting/cover tools.
    if (platformId === 'baijiahao') {
      const drawer = frame.locator('.edui-for-bjhInsertionDrawer [class*="-entry"]');
      if (await drawer.count() === 1 && await drawer.isVisible().catch(() => false)) {
        await drawer.click({ timeout: 5000 }); return true;
      }
    }
    const menus = frame.getByText('导入', { exact: true });
    for (let i = 0, n = await menus.count(); i < n; i++) {
      const menu = menus.nth(i);
      if (!await menu.isVisible().catch(() => false)) continue;
      const toolbar = await menu.evaluate(el => !!el.closest('[role="toolbar"],[class*="toolbar" i]')).catch(() => false);
      if (!toolbar) continue;
      await menu.click({ timeout: 5000 }); return true;
    }
  }
  return false;
}
async function findWordImportEntry(page, platformId, timeoutMs = 5000) {
  if (platformId === 'baijiahao') {
    // The account upgrade notice covers the insertion toolbar on first use.
    // Dismiss only this informational notice, leaving editor choices intact.
    const acknowledgements = page.getByRole('button', { name: '好的', exact: true });
    for (let i = 0, n = await acknowledgements.count(); i < n; i++) {
      const button = acknowledgements.nth(i);
      if (!await button.isVisible().catch(() => false)) continue;
      const upgradeNotice = await button.evaluate(el => {
        for (let node = el.parentElement, depth = 0; node && depth < 4 && !node.matches('body,html'); node = node.parentElement, depth++) {
          if (/恭喜您加入新功能内测/.test(node.textContent || '') && /有驾专属标识/.test(node.textContent || '')) return true;
        }
        return false;
      });
      if (upgradeNotice) await button.click({ timeout: 5000 });
    }
  }
  const input = await wordInput(page);
  if (input) return { input, trigger: null };
  let trigger = await wordTrigger(page, platformId);
  if (!trigger && await openWordMenu(page, platformId)) {
    const deadline = Date.now() + timeoutMs;
    do {
      trigger = await wordTrigger(page, platformId);
      if (!trigger) await page.waitForTimeout(200);
    } while (!trigger && Date.now() < deadline);
  }
  return { input: null, trigger };
}
async function confirmWordDialog(page) {
  for (const frame of frames(page)) {
    const dialogs = frame.locator('[role="dialog"],dialog[open],.el-dialog,.ant-modal,.upFileLayer');
    for (let i = 0, n = await dialogs.count(); i < n; i++) {
      const dialog = dialogs.nth(i);
      if (!await dialog.isVisible().catch(() => false) || !/Word|文档|\.docx/i.test(await dialog.innerText().catch(() => ''))) continue;
      // No publish/submit buttons are accepted here. Some document uploaders
      // require a second explicit import after the file's on-change event.
      const buttons = dialog.getByRole('button', { name: /^(?:开始导入|确认导入|导入(?:文档)?|确定|确认上传)$/ });
      if (await buttons.count() === 1 && await buttons.isEnabled().catch(() => false)) await buttons.click({ timeout: 5000 });
    }
  }
}
async function importWordArticle(page, platformId, rule, content, adapted, options = {}) {
  // Local Yixiaoer RPA 2.1.21 delivers files through native Chromium inputs or
  // File/DataTransfer change events. Its extracted scripts cover video/image
  // tasks. These article selectors are verified against the current editors.
  const editorSelector = platformId === 'yiche' ? '.yc-quill-editor .ql-editor'
    : platformId === 'autohome' ? '.editor-input[contenteditable="true"]'
    : platformId === 'sohu' ? '#editor .ql-editor[contenteditable="true"]' : '';
  const editors = [];
  if (editorSelector) for (const frame of frames(page)) {
    const candidates = frame.locator(editorSelector);
    for (let i = 0, count = await candidates.count(); i < count; i++) {
      const candidate = candidates.nth(i);
      if (await candidate.isVisible().catch(() => false) && await candidate.isEditable().catch(() => false)) {
        editors.push({ body: candidate, frame });
      }
    }
  }
  if (editors.length > 1) return { ok: false, attempted: false, code: 'ARTICLE_EDITOR_AMBIGUOUS',
    detail: '找到多个可编辑的文章正文，请关闭多余编辑器后重试' };
  if (editors.length === 1) {
    const { body, frame: editorFrame } = editors[0];
    const reader = require('./article-images');
    const blocks = content.articleBlocks || [{ type: 'text', text: content.desc || '' },
      ...(content.images || []).map((_, imageIndex) => ({ type: 'image', imageIndex }))];
    const plan = reader.prepareArticleBlocks(blocks, content.images || [], content.desc, adapted.desc);
    if (!plan.ok) return { ok: false, attempted: false, detail: plan.detail };
    const trigger = platformId === 'sohu' ? editorFrame.locator('.editor-main button[aria-label="image"]')
      : platformId === 'autohome' ? editorFrame.locator('form button[data-title="添加图片"]') : null;
    const input = platformId === 'sohu' ? editorFrame.locator('.win-mask:visible #new-file')
      : platformId === 'autohome' ? editorFrame.locator('#panelContainer:visible [class*="SelectCarModal_Upload"] input[type="file"]') : null;
    const network = [], pending = [], requests = new Map();
    const onRequest = request => {
      const url = new URL(request.url());
      if (platformId !== 'autohome' || !['xhr', 'fetch'].includes(request.resourceType()) ||
          /applog|analytics|record[-.]|log\/|report|track|statistic/.test(url.hostname + url.pathname) || network.length >= 30) return;
      const entry = { path: url.origin + url.pathname, method: request.method(), status: 'pending' };
      network.push(entry); requests.set(request, entry);
    };
    const onFailed = request => {
      const entry = requests.get(request);
      if (entry) { entry.status = 'failed'; entry.error = request.failure()?.errorText || '图片上传请求失败'; }
    };
    const onResponse = response => {
      const entry = requests.get(response.request());
      if (!entry) return;
      entry.status = response.status();
      pending.push(response.json().then(data => Object.assign(entry, { code: data.returncode ?? data.code,
        message: String(data.returnmsg ?? data.message ?? data.msg ?? '').slice(0, 200) })).catch(() => {}));
    };
    page.on('request', onRequest); page.on('requestfailed', onFailed); page.on('response', onResponse);
    let result;
    try {
      result = await reader.fillArticleBlocks(page, body, plan, content.images || [], {
        nativeInput: platformId === 'autohome', trigger, input,
        timeoutMs: platformId === 'autohome' ? 120000 : 45000,
      });
    } finally {
      page.off('request', onRequest); page.off('requestfailed', onFailed); page.off('response', onResponse);
      await Promise.race([Promise.allSettled(pending), new Promise(resolve => setTimeout(resolve, 1000))]);
    }
    if (!result.ok) return { ...result, attempted: true, method: 'local-rpa', evidence: { network },
      detail: result.detail + (network.length ? '；平台上传响应 ' + JSON.stringify(network).slice(0, 400) : '') };
    const sources = plan.blocks.filter(block => block.type === 'image').map(block => content.images[block.imageIndex]);
    const checked = await reader.verifyArticleImages(body, result.snapshot, result.layout);
    const registeredAssets = (await reader.bodyImages(body)).map(image => image.registered);
    const identity = await require('./article-image-identity').verifyImageIdentity(page, sources, result.snapshot || [], { body, registeredAssets });
    return { ...result, ok: identity.ok && checked.ok, attempted: true, method: 'local-rpa', body,
      evidence: { ...checked.evidence, identity, network, engine: 'yixiaoer-local-rpa',
        transfer: platformId === 'autohome' ? 'chromium-file-input' : 'file-data-transfer' },
      detail: identity.ok ? '蚁小二本地文件交付流程，' + result.detail + '；' + identity.detail : identity.detail };
  }
  let attempted = false;
  const responses = [];
  const errors = [];
  const onError = error => errors.push(String(error.message || error).slice(0, 300));
  const onConsole = message => { if (message.type() === 'error') errors.push(message.text().slice(0, 300)); };
  const onRequestFailed = request => {
    const url = new URL(request.url());
    if (/convert_html|doc_import|importDocument|news\/import/.test(url.pathname)) {
      errors.push(url.pathname + ' ' + (request.failure()?.errorText || '请求失败'));
    }
  };
  const responseTasks = [];
  const onResponse = response => {
    if (!['xhr', 'fetch'].includes(response.request().resourceType())) return;
    const task = (async () => {
      const url = new URL(response.url());
      if (/applog|record-|log\/|report|track|statistic/i.test(url.hostname + url.pathname) || responses.length >= 40) return;
      const data = await response.json().catch(() => null);
      responses.push({ path: url.origin + url.pathname, status: response.status(), code: data?.code ?? data?.returncode ?? data?.errno,
        keys: data && typeof data === 'object' ? Object.keys(data).slice(0, 12) : [],
        message: String(data?.message ?? data?.msg ?? data?.returnmsg ?? data?.errmsg ?? '').slice(0, 300) });
    })().catch(() => {});
    responseTasks.push(task);
  };
  page.on('response', onResponse);
  page.on('pageerror', onError);
  page.on('console', onConsole);
  page.on('requestfailed', onRequestFailed);
  try {
    const docx = buildArticleDocx(content, adapted);
    if (platformId === 'toutiao' && docx.buffer.length > 15 * 1024 * 1024) throw new Error('今日头条 Word 文档最多 15MB，请压缩正文图片');
    if (platformId === 'baijiahao' && docx.buffer.length > 10 * 1024 * 1024) throw new Error('百家号 Word 文档最多 10MB，请压缩正文图片');
    if (platformId === 'yiche' && docx.buffer.length >= 15 * 1024 * 1024) throw new Error('易车 Word 文档需小于 15MB，请压缩正文图片');
    if (platformId === 'autohome' && docx.buffer.length > 20 * 1024 * 1024) throw new Error('汽车之家 Word 文档最多 20MB，请压缩正文图片');
    if (platformId === 'sohu' && docx.buffer.length > 15 * 1024 * 1024) throw new Error('搜狐号 Word 文档最多 15MB，请压缩正文图片');
    // The same strict parser used by manual uploads also rejects corrupt image
    // payloads before a generated document is transmitted to any platform.
    await require('./word-import').importWord(docx.buffer, { filename: docx.name });
    const entry = await findWordImportEntry(page, platformId, options.entryTimeoutMs || 5000);
    let input = entry.input, chosen = null;
    if (!input) {
      const trigger = entry.trigger;
      if (!trigger) return { ok: false, attempted, code: 'WORD_ENTRY_MISSING', detail: '未找到明确的 Word 文档导入入口，请核对当前文章编辑页；未改写正文、未使用封面框替代' };
      const chooserTask = page.waitForEvent('filechooser', { timeout: 1200 }).catch(() => null);
      await trigger.click({ timeout: 5000 });
      chosen = await chooserTask;
      if (!chosen) {
        const deadline = Date.now() + (options.entryTimeoutMs || 5000);
        while (!input && Date.now() < deadline) {
          input = await wordInput(page, true);
          if (!input) await page.waitForTimeout(200);
        }
      }
    }
    if (!input && !chosen) return { ok: false, attempted, code: 'WORD_INPUT_MISSING', detail: '已打开文档导入入口，但未找到唯一的 Word 文件上传框；未改写正文' };
    // Use a memory file: no extra document copies enter the data/profile tree.
    const upload = { name: docx.name, mimeType: docx.mimeType, buffer: docx.buffer };
    // Some editors insert the import at the caret in an automatically restored
    // draft. Replace that draft only after locating the document upload target.
    if (WORD_PLATFORMS.has(platformId)) {
      const existingBody = await findArticleBody(page, rule.selectors?.body || []);
      if (!existingBody) throw new Error('Word 导入前未找到正文，无法安全替换还原草稿');
      await existingBody.fill('');
    }
    attempted = true;
    const uploadTarget = chosen ? chosen.element() : input;
    if (platformId === 'autohome') await uploadTarget.setInputFiles(upload, { timeout: 30000 });
    else await setFilesFromDataTransfer(uploadTarget, upload, { timeout: 30000 });
    await confirmWordDialog(page);
    const deadline = Date.now() + (options.timeoutMs || rule.wordImport?.timeoutMs || 120000);
    let body, last, verifiedSamples = 0;
    while (Date.now() < deadline) {
      if (page.isClosed?.()) throw new Error('发布页面已关闭或转为人工接管');
      const rejected = responses.find(response => /convert_html/.test(response.path) && response.code != null && Number(response.code) !== 0);
      if (rejected) return { ok: false, attempted, code: 'WORD_CONVERSION_REJECTED',
        detail: '平台文档解析失败：' + rejected.message, evidence: { responses, errors } };
      for (const frame of frames(page)) {
        if (!/captcha/i.test(frame.url())) continue;
        const element = await frame.frameElement().catch(() => null);
        const visible = element && await element.isVisible().catch(() => false);
        if (element) await element.dispose();
        if (visible && /安全验证|滑块|验证码/.test(await frame.locator('body').innerText().catch(() => ''))) {
          return { ok: false, attempted, code: 'HUMAN_VERIFICATION_REQUIRED',
            detail: '平台要求完成安全验证，请接管浏览器完成验证后继续上传', evidence: { responses } };
        }
      }
      body = await findArticleBody(page, rule.selectors?.body || []);
      if (body) {
        const snapshot = (await bodyImages(body)).map(img => img.src);
        last = await verifyArticleImages(body, snapshot, docx.layout);
        verifiedSamples = last.ok ? verifiedSamples + 1 : 0;
        if (verifiedSamples >= 2) {
          const sources = content.articleBlocks
            ? content.articleBlocks.filter(block => block.type === 'image').map(block => content.images[block.imageIndex])
            : content.images || [];
          const identity = await require('./article-image-identity').verifyImageIdentity(page, sources, snapshot, { body });
          return { ok: identity.ok, attempted, body, inserted: snapshot.length, snapshot, layout: docx.layout,
            evidence: { ...last.evidence, identity, responses },
            detail: identity.ok ? 'Word 已导入，正文、' + snapshot.length + ' 张配图、图片内容及图文位置复核通过' : identity.detail };
        }
      } else verifiedSamples = 0;
      await page.waitForTimeout(350);
    }
    await Promise.race([Promise.all(responseTasks), page.waitForTimeout(1000)]);
    return { ok: false, attempted, code: 'WORD_IMPORT_UNVERIFIED', inserted: last?.actualCount || 0, evidence: { ...last?.evidence, responses, errors },
      detail: 'Word 文件已交付；' + (last?.detail || '未读取到导入后的正文编辑器，请检查平台是否完成文档解析') + '；已停止后续封面与发布' };
  } catch (error) {
    return { ok: false, attempted, code: 'WORD_IMPORT_FAILED', detail: 'Word 导入失败：' + String(error.message || error).slice(0, 180) + '；已阻止发布' };
  } finally {
    page.off('response', onResponse);
    page.off('pageerror', onError);
    page.off('console', onConsole);
    page.off('requestfailed', onRequestFailed);
  }
}

// Scope cover uploads to a specific article slot. Video uploader configuration
// cannot be reused: an article may have a 3:2 main cover and a separate portrait.
async function markCoverInput(page, slot, token, allowDialog = false) {
  const candidates = [];
  for (const frame of frames(page)) {
    const inputs = frame.locator('input[type="file"]');
    for (let i = 0, n = await inputs.count(); i < n; i++) {
      const input = inputs.nth(i);
      if (await input.evaluate((el, args) => {
        const accept = el.getAttribute('accept') || '';
        if (/video|audio|word|\.doc|\.mp4/i.test(accept) || accept && !/image|\.png|\.jpe?g|\.webp|\.gif|\*/i.test(accept)) return false;
        const dialog = el.closest('[role="dialog"],dialog,.el-dialog,.ant-modal,.cheetah-modal,.byte-modal');
        if (args.allowDialog && dialog && dialog.getClientRects().length) {
          if (el.closest('.cheetah-upload') && !/本地上传/.test(el.closest('.cheetah-upload').textContent || '')) return false;
          el.setAttribute('data-ah-article-cover-input', args.token); return true;
        }
        let node = el;
        for (let depth = 0; node && depth < 6 && !node.matches('body,html,form'); depth++, node = node.parentElement) {
          const attrs = [node.id, node.className, node.getAttribute('aria-label'), node.getAttribute('title'), node.getAttribute('data-cover-slot')].join(' ');
          const text = (node.textContent || '').trim();
          const label = attrs + (text.length < 180 ? ' ' + text : '');
          if (!/cover|封面/i.test(label)) continue;
          const portrait = /portrait|vertical|upright|竖版|竖封面/i.test(label);
          if (portrait !== (args.slot === 'portrait')) return false;
          if (node.querySelectorAll('input[type="file"]').length > 1) return false;
          el.setAttribute('data-ah-article-cover-input', args.token); return true;
        }
        return false;
      }, { slot, token, allowDialog }).catch(() => false)) candidates.push(input);
    }
  }
  if (candidates.length !== 1) {
    for (const frame of frames(page)) await frame.locator('[data-ah-article-cover-input="' + token + '"]').evaluateAll(els => els.forEach(el => el.removeAttribute('data-ah-article-cover-input')));
    return false;
  }
  return true;
}
async function coverPreviews(page, slot, platformId = '') {
  const images = [];
  for (const frame of frames(page)) {
    const found = await frame.evaluate(({ wanted, platformId }) => {
      const result = [];
      for (const el of document.querySelectorAll('img,[style*="background-image"]')) {
        if (!el.getClientRects().length || getComputedStyle(el).visibility === 'hidden') continue;
        if (platformId === 'toutiao' && !el.matches('.article-cover-images .article-cover-img-wrap img')) continue;
        if (platformId === 'yidian' && el.closest('.cover-selector')) continue;
        if (platformId === 'autohome' && document.querySelector('.editor-input[data-lexical-editor]')) {
          const scope = wanted === 'portrait' ? '#imgVerticals' : '#imageUrls';
          if (!el.matches(scope + ' [class*="imgWarp"] img')) continue;
        }
        if (el.closest('[contenteditable="true"],[role="dialog"],dialog,.el-dialog,.ant-modal,.cheetah-modal,.byte-modal')) continue;
        let label = '';
        if (platformId === 'autohome' && document.querySelector('.editor-input[data-lexical-editor]')) {
          label = wanted === 'portrait' ? 'cover portrait' : 'cover main';
        }
        if (platformId === 'yiche') {
          const box = el.closest('.cover-box');
          if (!box) continue;
          const title = box.closest('.item-box')?.querySelector('.item-title')?.textContent || '';
          label = /竖版/.test(title) ? 'cover portrait'
            : /封面/.test(title) || /630\s*[*×]\s*420/.test(box.textContent) ? 'cover main' : 'cover portrait';
        }
        for (let node = platformId === 'yiche' ? null : el, depth = 0; node && depth < 7 && !node.matches('body,html,form'); node = node.parentElement, depth++) {
          if (node.querySelectorAll('input[type="file"]').length > 1) break;
          const text = (node.textContent || '').trim();
          label += ' ' + [node.id, node.className, node.getAttribute('aria-label'), node.getAttribute('title'), text.length < 120 ? text : ''].join(' ');
        }
        if (!/cover|封面/i.test(label) || /portrait|vertical|upright|竖版|竖封面/i.test(label) !== (wanted === 'portrait')) continue;
        if (el.tagName === 'IMG') {
          const src = el.currentSrc || el.getAttribute('src') || '';
          if (src && el.complete && el.naturalWidth > 0) result.push(src);
        } else {
          const value = getComputedStyle(el).backgroundImage;
          const match = value.match(/^url\(["']?(.*?)["']?\)$/); if (match) result.push(match[1]);
        }
      }
      return result;
    }, { wanted: slot, platformId }).catch(() => []);
    images.push(...found);
  }
  return [...new Set(images)];
}
async function uploadArticleCover(page, platform, descriptor, slot = 'main', options = {}) {
  if (!descriptor?.path) return { ok: false, detail: '未准备' + (slot === 'portrait' ? '竖版封面' : '文章封面') + '，请回操作台选择并裁剪' };
  try {
    const meta = require('./media-spec').probeImage(descriptor.path);
    if (!meta || !meta.width || !meta.height) return { ok: false, detail: '无法读取文章封面，请选择可读取的 JPG / PNG 图片' };
    const mimeType = ({ png: 'image/png', jpeg: 'image/jpeg', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp' })[meta.format] || '';
    const actual = { ...descriptor, ...meta, mimeType, sizeMB: fs.statSync(descriptor.path).size / (1024 * 1024) };
    const checked = require('../public/article-cover').assess(platform.id, { [slot]: actual }).slots.find(row => row.id === slot);
    if (checked?.unsupportedFormat) return { ok: false, detail: '文章封面格式不受平台支持，请转换为 JPG / PNG' };
    if (checked?.tooLarge || checked?.belowMinimum) return { ok: false, detail: checked.tooLarge ? '文章封面超过平台文件大小上限，请压缩或裁剪' : '文章封面低于平台最低尺寸，请更换原图后裁剪' };
  } catch (error) { return { ok: false, detail: '文章封面不可用：' + String(error.message || error).slice(0, 120) }; }
  if (platform.id === 'toutiao' && slot === 'main') {
    const single = page.getByText('单图', { exact: true });
    if (await single.count() === 1) await single.click({ timeout: 5000 });
  }
  const existing = await coverPreviews(page, slot, platform.id);
  if (existing.length === 1) {
    const identity = await require('./article-image-identity').verifyImageIdentity(page, [descriptor], existing, { body: page.locator('body') });
    if (identity.ok) return { ok: true, verified: true, identity, detail: '文章封面已存在，平台缩略图与所选封面像素比对通过' };
  }
  if (platform.id === 'toutiao' && slot === 'main') {
    const covers = page.locator('.article-cover-images');
    const replace = covers.locator('.article-cover-img-wrap').getByText('替换', { exact: true });
    if (await replace.count() === 1) await replace.click({ timeout: 5000 });
    else if (await covers.count() === 1 && await covers.locator('img').count() === 0) {
      // The empty cover slot opens the picker without a text label.
      await covers.click({ timeout: 5000 });
    }
  }
  const token = randomUUID();
  async function locateInput(opened) {
    if (platform.id === 'autohome' && opened && await page.locator('.editor-input[data-lexical-editor]').count() === 1) {
      const modal = page.locator('.ant-modal:visible');
      const tab = modal.getByRole('tab', { name: '上传图片', exact: true });
      if (await tab.count() === 1) await tab.click({ timeout: 5000 });
      const local = modal.locator('input[type="file"][accept*=".jpg"]');
      if (await local.count() !== 1) return false;
      await local.evaluate((el, value) => el.setAttribute('data-ah-article-cover-input', value), token);
      return true;
    }
    if (platform.id === 'sohu' && opened) {
      const localTab = page.locator('.el-dialog:visible').getByText('本地上传', { exact: true });
      if (await localTab.count() === 1) await localTab.click({ timeout: 5000 });
    }
    if (platform.id === 'toutiao') {
      const uploadTab = page.getByText('上传图片', { exact: true });
      if (await uploadTab.count() === 1 && await uploadTab.isVisible()) await uploadTab.click({ timeout: 5000 });
      const local = page.locator('.upload-image-panel .btn-upload-handle input[type="file"]');
      if (await local.count() === 1) {
        await local.evaluate((el, value) => el.setAttribute('data-ah-article-cover-input', value), token);
        return true;
      }
    }
    return markCoverInput(page, slot, token, opened);
  }
  let marked = false, reusedBodyCover = false;
  const bodyCandidates = [];
  if (platform.id === 'yiche') {
    const candidates = page.locator('.cover-box .el-upload input[type="file"]');
    for (let i = 0, n = await candidates.count(); i < n; i++) {
      const input = candidates.nth(i);
      if (await input.evaluate((el, wanted) => {
        if (el.closest('.cover-mask')) return false;
        const item = el.closest('.item-box');
        const text = el.closest('.el-upload').textContent;
        const title = item?.querySelector('.item-title')?.textContent || '';
        const portrait = /竖版/.test(title) || !title && /3:4/.test(text);
        return wanted === 'portrait' ? portrait : !portrait && (/封面/.test(title) || /630\s*[*×]\s*420/.test(text));
      }, slot)) {
        await input.evaluate((el, value) => el.setAttribute('data-ah-article-cover-input', value), token); marked = true;
      }
    }
  } else if (platform.id === 'autohome' && await page.locator('.editor-input[data-lexical-editor]').count() === 1) {
    const scope = page.locator(slot === 'portrait' ? '#imgVerticals' : '#imageUrls');
    const entry = scope.locator('[class*="leftPart"]');
    if (await entry.count() === 1) await entry.click({ timeout: 5000 });
    else {
      const replace = scope.getByText('替换', { exact: true });
      if (await replace.count() === 1) await replace.click({ timeout: 5000 });
    }
    const modal = page.locator('.ant-modal:visible');
    await modal.waitFor({ state: 'visible', timeout: 5000 });
    const bodyTab = modal.getByRole('tab', { name: '正文图片', exact: true });
    if (await bodyTab.count() === 1) await bodyTab.click({ timeout: 5000 });
    const thumbnails = modal.locator('.ant-tabs-tabpane-active [class*="Item_imageWarp"] img');
    await thumbnails.first().waitFor({ state: 'visible', timeout: 3000 }).catch(() => {});
    const bodyUrls = await page.locator('.editor-input img').evaluateAll(images => [...new Set(images.map(img => img.src))]);
    bodyCandidates.push({ thumbnails: await thumbnails.count(), bodyImages: bodyUrls.length });
    const seen = new Set();
    for (let i = 0; !options.skipBodyReuse && i < await thumbnails.count(); i++) {
      const thumbnail = thumbnails.nth(i);
      const url = await thumbnail.getAttribute('src');
      if (!url || seen.has(url)) continue;
      seen.add(url);
      const asset = url.split('autohomecar__')[1];
      const originalUrl = asset && bodyUrls.find(source => source.split('autohomecar__')[1] === asset);
      const identity = await require('./article-image-identity').verifyImageIdentity(page, [descriptor], [originalUrl || url],
        { body: originalUrl ? page.locator('.editor-input') : modal });
      bodyCandidates.push({ source: originalUrl ? 'body' : 'thumbnail', identity });
      // The picker thumbnail may have a different aspect ratio. This chooses
      // a candidate. The applied cover still needs the strict final comparison.
      if (!identity.ok && !(identity.checks[0]?.difference <= 0.15)) continue;
      await thumbnail.click({ timeout: 5000 });
      const confirm = modal.getByRole('button', { name: /^确\s*定$/ }).filter({ visible: true });
      if (await confirm.count() === 1) { await confirm.click({ timeout: 5000 }); marked = true; reusedBodyCover = true; }
      break;
    }
    if (!marked) marked = await locateInput(true);
  } else marked = await locateInput(false);
  if (!marked) {
    const names = slot === 'portrait' ? ['上传竖版封面', '选择竖版封面', '竖版封面', '竖封面图']
      : platform.id === 'sohu' ? ['上传图片', '选择封面', '上传封面']
      : ['选择封面', '上传封面', '添加封面', '设置封面', '更换封面', '封面图'];
    for (const frame of frames(page)) {
      for (const name of names) {
        const triggers = frame.getByText(name, { exact: true });
        const visible = [];
        for (let i = 0, n = await triggers.count(); i < n; i++) if (await triggers.nth(i).isVisible().catch(() => false)) visible.push(triggers.nth(i));
        if (visible.length !== 1) continue;
        await visible[0].click({ timeout: 5000 });
        const until = Date.now() + (options.entryTimeoutMs || 4000);
        while (!marked && Date.now() < until) { marked = await locateInput(true); if (!marked) await page.waitForTimeout(200); }
        if (marked) break;
      }
      if (marked) break;
    }
  }
  if (!marked) return { ok: false, detail: '未找到唯一的' + (slot === 'portrait' ? '竖版' : '主') + '文章封面上传框；未使用正文插图入口替代' };
  let uploadRegistered = false;
  const onUpload = response => {
    if (platform.id !== 'yiche' || !/\/api\/upload_image\/mp_real_upload/.test(response.url())) return;
    response.json().then(data => {
      if (String(data.status) === '1' && data.data?.imgKey) uploadRegistered = true;
    }).catch(() => {});
  };
  page.on('response', onUpload);
  try {
    const previousCandidates = platform.id === 'yidian' ? await page.locator('.cover-selector .pre-img-container').count() : 0;
    let selectedCandidate = false;
    for (const frame of frames(page)) {
      const input = frame.locator('[data-ah-article-cover-input="' + token + '"]');
      if (await input.count() === 1) {
        if (platform.id === 'autohome' || platform.id === 'yiche') await input.setInputFiles(descriptor.path, { timeout: 30000 });
        else await setFilesFromDataTransfer(input, descriptor.path, { timeout: 30000 });
      }
    }
    const until = Date.now() + (options.timeoutMs || 45000);
    let identity = { ok: false };
    while (Date.now() < until) {
      await page.waitForTimeout(500);
      if (platform.id === 'yidian' && !selectedCandidate) {
        const candidates = page.locator('.cover-selector .pre-img-container');
        if (await candidates.count() > previousCandidates) {
          const last = candidates.last(); await last.hover({ timeout: 3000 });
          const select = last.getByText('设为封面图', { exact: true });
          if (await select.count() === 1) { await select.click({ timeout: 5000 }); selectedCandidate = true; }
        }
      }
      if (platform.id === 'sohu') {
        const board = page.locator('.el-dialog:visible .board:visible');
        if (await board.count() === 1 && !/已选择\s*[1-9]\d*\s*张/.test(await board.innerText())) continue;
      }
      if (platform.id === 'autohome') {
        const modal = page.locator('.ant-modal:visible');
        if (await modal.locator('input[type="file"]').count() && !await modal.locator('.ant-upload-list-item-done').count()) continue;
      }
      const candidates = page.getByRole('button', { name: /^(?:确\s*定|确\s*认|完成|完成裁剪|确认裁剪|确认选择|保存|应用)(?:\s*[（(]\d+[）)])?$/ });
      const visible = [];
      for (let i = 0, n = await candidates.count(); i < n; i++) {
        if (await candidates.nth(i).isVisible() && await candidates.nth(i).isEnabled()) visible.push(candidates.nth(i));
      }
      if (!visible.length) {
        const texts = page.getByText(/^(?:确\s*定|确\s*认|完成|完成裁剪|确认裁剪)(?:\s*[（(]\d+[）)])?$/, { exact: true });
        for (let i = 0, n = await texts.count(); i < n; i++) {
          const target = texts.nth(i);
          if (await target.isVisible() && !await target.evaluate(el => !!el.closest('[contenteditable="true"]'))) visible.push(target);
        }
      }
      if (visible.length === 1) {
        try { await visible[0].click({ timeout: 5000 }); }
        catch (error) { if (await visible[0].isVisible().catch(() => false)) throw error; }
        await page.waitForTimeout(300);
      }
      const current = await coverPreviews(page, slot, platform.id);
      if (current.length !== 1) continue;
      identity = await require('./article-image-identity').verifyImageIdentity(page, [descriptor], current,
        { body: page.locator('body'), registeredAssets: [uploadRegistered] });
      if (identity.ok) return { ok: true, verified: true, identity,
        detail: '文章' + (slot === 'portrait' ? '竖版' : '主') + '封面已应用，与所选封面逐图比对通过' };
    }
    if (reusedBodyCover) {
      const fallback = await uploadArticleCover(page, platform, descriptor, slot, { ...options, skipBodyReuse: true });
      return { ...fallback, identity: { ...fallback.identity, previousSelection: { ...identity, bodyCandidates } } };
    }
    return { ok: false, verified: false, identity: { ...identity, bodyCandidates }, detail: '封面文件已选择，但未确认对应封面位与所选图片一致，请检查平台裁剪结果' };
  } catch (error) {
    return { ok: false, detail: '文章封面上传失败：' + String(error.message || error).split('\n')[0].slice(0, 150) };
  } finally {
    page.off('response', onUpload);
    for (const frame of frames(page)) await frame.locator('[data-ah-article-cover-input="' + token + '"]').evaluateAll(els => els.forEach(el => el.removeAttribute('data-ah-article-cover-input'))).catch(() => {});
  }
}
module.exports = { usesWordImport, findWordImportEntry, importWordArticle, uploadArticleCover };
