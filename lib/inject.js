'use strict';
/**
 * 指纹注入脚本
 * 在页面任何脚本执行之前运行（context.addInitScript），把不一致的特征抹平成"一台普通电脑"。
 * 只做一致性修复，不做夸张伪装 —— 过度伪装反而更容易被判为异常环境。
 */
function buildInjection(fp, options = {}) {
  const payload = {
    hardwareConcurrency: fp.hardwareConcurrency,
    platform: fp.platform,
    languages: fp.languages,
    gpuVendor: fp.gpu.vendor,
    gpuRenderer: fp.gpu.renderer,
    screen: fp.screen,
    emulateScreen: options.emulateScreen !== false,
    colorDepth: fp.colorDepth,
    maxTouchPoints: fp.maxTouchPoints,
    canvasNoise: fp.canvasNoise,
    audioNoise: Number(fp.audioNoise),
    webglNoise: fp.webglNoise,
    seed: fp.seed,
  };

  // 注意：这里刻意不再注入 navigator.deviceMemory。
  // 该 API 的合法取值是固定枚举 {0.25,0.5,1,2,4,8}，历史上按 [8,8,16,16,32] 注入
  // 会让 29/52 个账号报出规范外的 16/32，属于确定性伪造特征；而 deviceMemory 只在
  // 安全上下文（https）下暴露，让浏览器自己报真值才是最一致的做法。
  return `(() => {
  const FP = ${JSON.stringify(payload)};

  const def = (obj, prop, getter) => {
    try { Object.defineProperty(obj, prop, { get: getter, configurable: true, enumerable: true }); } catch (e) {}
  };
  const ok = typeof Proxy !== 'undefined';

  // 1. navigator 基础特征
  def(Navigator.prototype, 'webdriver', () => false);
  def(Navigator.prototype, 'hardwareConcurrency', () => FP.hardwareConcurrency);
  def(Navigator.prototype, 'platform', () => FP.platform);
  def(Navigator.prototype, 'language', () => FP.languages[0]);
  def(Navigator.prototype, 'languages', () => Object.freeze(FP.languages.slice()));
  def(Navigator.prototype, 'maxTouchPoints', () => FP.maxTouchPoints);
  def(Navigator.prototype, 'doNotTrack', () => null);
  def(Navigator.prototype, 'vendor', () => 'Google Inc.');

  // 2. plugins / mimeTypes：真实 Chrome 桌面版内置 PDF 插件
  const pluginNames = ['PDF Viewer', 'Chrome PDF Viewer', 'Chromium PDF Viewer', 'Microsoft Edge PDF Viewer', 'WebKit built-in PDF'];
  const fakePlugins = pluginNames.map((name, i) => {
    const p = Object.create(Plugin.prototype);
    def(p, 'name', () => name);
    def(p, 'filename', () => 'internal-pdf-viewer');
    def(p, 'description', () => 'Portable Document Format');
    def(p, 'length', () => 2);
    return p;
  });
  const pluginArray = Object.create(PluginArray.prototype);
  pluginNames.forEach((_, i) => { pluginArray[i] = fakePlugins[i]; });
  def(pluginArray, 'length', () => fakePlugins.length);
  def(pluginArray, 'item', () => (i) => fakePlugins[i] || null);
  def(pluginArray, 'namedItem', () => (n) => fakePlugins.find(p => p.name === n) || null);
  def(pluginArray, 'refresh', () => () => {});
  def(Navigator.prototype, 'plugins', () => pluginArray);
  const mimeArray = Object.create(MimeTypeArray.prototype);
  def(mimeArray, 'length', () => 2);
  def(mimeArray, 'item', () => () => null);
  def(mimeArray, 'namedItem', () => () => null);
  def(Navigator.prototype, 'mimeTypes', () => mimeArray);

  // 3. window.chrome：无头环境最容易缺的一层
  if (!window.chrome) {
    window.chrome = {};
  }
  window.chrome.app = window.chrome.app || { isInstalled: false, InstallState: { DISABLED: 'disabled', INSTALLED: 'installed', NOT_INSTALLED: 'not_installed' }, RunningState: { CANNOT_RUN: 'cannot_run', READY_TO_RUN: 'ready_to_run', RUNNING: 'running' } };
  window.chrome.runtime = window.chrome.runtime || { OnInstalledReason: {}, OnRestartRequiredReason: {}, PlatformArch: {}, PlatformOs: {}, RequestUpdateCheckStatus: {} };
  window.chrome.csi = window.chrome.csi || function () { return { onloadT: Date.now(), startE: Date.now() - 300, pageT: 300, tran: 15 }; };
  window.chrome.loadTimes = window.chrome.loadTimes || function () { return { commitLoadTime: Date.now() / 1000, connectionInfo: 'h2', finishDocumentLoadTime: 0, finishLoadTime: 0, firstPaintAfterLoadTime: 0, firstPaintTime: 0, navigationType: 'Other', npnNegotiatedProtocol: 'h2', requestTime: Date.now() / 1000, startLoadTime: Date.now() / 1000, wasAlternateProtocolAvailable: false, wasFetchedViaSpdy: true, wasNpnNegotiated: true }; };

  // 4. 后台环境模拟屏幕；可见窗口保留系统屏幕与 DPI，避免平台错误计算布局和滚动区。
  if (FP.emulateScreen) {
    const s = FP.screen;
    def(Screen.prototype, 'width', () => s.width);
    def(Screen.prototype, 'height', () => s.height);
    def(Screen.prototype, 'availWidth', () => s.width);
    def(Screen.prototype, 'availHeight', () => s.height - 40);
    def(Screen.prototype, 'colorDepth', () => FP.colorDepth);
    def(Screen.prototype, 'pixelDepth', () => FP.colorDepth);
    def(window, 'devicePixelRatio', () => s.dpr || 1);
  }

  // 5. WebGL 厂商/型号（ANGLE 字符串必须自洽）
  const patchGL = (proto) => {
    if (!proto) return;
    const raw = proto.getParameter;
    proto.getParameter = function (p) {
      if (p === 37445) return FP.gpuVendor;
      if (p === 37446) return FP.gpuRenderer;
      if (p === 7937) return FP.gpuRenderer; // UNMASKED_RENDERER_WEBGL
      if (p === 7936) return FP.gpuVendor;   // UNMASKED_VENDOR_WEBGL
      return raw.apply(this, arguments);
    };
    const gp = proto.getSupportedExtensions;
    if (gp) {
      proto.getSupportedExtensions = function () {
        const list = gp.apply(this, arguments) || [];
        return list.includes('WEBGL_debug_renderer_info') ? list : list.concat(['WEBGL_debug_renderer_info']);
      };
    }
  };
  patchGL(window.WebGLRenderingContext && WebGLRenderingContext.prototype);
  patchGL(window.WebGL2RenderingContext && WebGL2RenderingContext.prototype);

  // 6. Canvas 噪声：同一 seed 输出稳定，换账号就换一张"显卡"
  // Derive noise from coordinates, never read count; keep the original canvas untouched.
  const perturb = (img, left = 0, top = 0) => {
    for (let y = 0; y < img.height; y++) for (let x = 0; x < img.width; x++) {
      const px = left + x, py = top + y;
      if (px < 0 || py < 0 || px >= 12 || py >= 12) continue;
      const n = Math.imul((FP.canvasNoise ^ (px * 31) ^ (py * 131)) >>> 0, 2654435761) >>> 0;
      const i = (y * img.width + x) * 4;
      img.data[i] = Math.max(0, Math.min(255, img.data[i] + (n % 3) - 1));
    }
    return img;
  };
  const origToDataURL = HTMLCanvasElement.prototype.toDataURL;
  const origGetImageData = CanvasRenderingContext2D.prototype.getImageData;
  HTMLCanvasElement.prototype.toDataURL = function () {
    try {
      if (this.width > 0 && this.height > 0) {
        const ctx = this.getContext('2d');
        if (ctx) {
          const w = Math.min(this.width, 12), h = Math.min(this.height, 12);
          const copy = document.createElement('canvas');
          copy.width = this.width; copy.height = this.height;
          const out = copy.getContext('2d');
          out.drawImage(this, 0, 0);
          const img = origGetImageData.call(ctx, 0, 0, w, h);
          out.putImageData(perturb(img), 0, 0);
          return origToDataURL.apply(copy, arguments);
        }
      }
    } catch (e) {}
    return origToDataURL.apply(this, arguments);
  };
  CanvasRenderingContext2D.prototype.getImageData = function () {
    const res = origGetImageData.apply(this, arguments);
    try {
      perturb(res, Number(arguments[0]) + Math.min(0, Number(arguments[2])), Number(arguments[1]) + Math.min(0, Number(arguments[3])));
    } catch (e) {}
    return res;
  };

  // 7. AudioContext 指纹加微噪声
  if (window.AnalyserNode) {
    const orig = AnalyserNode.prototype.getFloatFrequencyData;
    AnalyserNode.prototype.getFloatFrequencyData = function (arr) {
      orig.apply(this, arguments);
      for (let i = 0; i < arr.length; i++) arr[i] = arr[i] + FP.audioNoise;
      return undefined;
    };
  }

  // 8. 权限查询与 Notification 保持一致
  if (navigator.permissions && navigator.permissions.query) {
    const q = navigator.permissions.query.bind(navigator.permissions);
    navigator.permissions.query = function (p) {
      if (p && p.name === 'notifications') return Promise.resolve({ state: Notification.permission, onchange: null });
      return q(p);
    };
  }

  // 9. 语言与时区兜底（Date 时区由启动参数保证，这里防脚本读取 mismatch）
  try {
    if (Intl && Intl.DateTimeFormat) {
      const ro = Intl.DateTimeFormat.prototype.resolvedOptions;
      Intl.DateTimeFormat.prototype.resolvedOptions = function () {
        const r = ro.apply(this, arguments);
        if (!r.timeZone || r.timeZone === 'UTC') r.timeZone = ${JSON.stringify(fp.timezone)};
        return r;
      };
    }
  } catch (e) {}
})();`;
}

module.exports = { buildInjection };
