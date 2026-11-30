'use strict';
// 静态素材响应头：直接装一个最小 express，用 /uploads 与 /avatars 的真实 setHeaders 校验。
// 不启动真的 server.js、不碰 data/（item 2 的验收脚本）。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const uploadSafety = require('../lib/upload-safety');

const EXPECTED = {
  'a.jpg': 'image/jpeg',
  'b.jpeg': 'image/jpeg',
  'c.jfif': 'image/jpeg',
  'd.png': 'image/png',
  'e.mp4': 'video/mp4',
};

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-static-headers-'));
  const uploadDir = path.join(root, 'uploads');
  const avatarDir = path.join(root, 'avatars');
  fs.mkdirSync(uploadDir); fs.mkdirSync(avatarDir);
  for (const name of Object.keys(EXPECTED)) fs.writeFileSync(path.join(uploadDir, name), 'fixture');
  // 旧的上传产物：SVG 属于「未知扩展名」，必须保持 octet-stream + 附件下载
  fs.writeFileSync(path.join(uploadDir, 'legacy.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  fs.writeFileSync(path.join(uploadDir, 'blob.bin'), 'fixture');
  fs.writeFileSync(path.join(avatarDir, 'avatar.png'), 'fixture');
  fs.writeFileSync(path.join(avatarDir, 'avatar.ico'), 'fixture');

  const app = express();
  app.use('/uploads', express.static(uploadDir, { maxAge: '1h', setHeaders: uploadSafety.staticHeaders }));
  app.use('/avatars', express.static(avatarDir, { maxAge: '1h', setHeaders: uploadSafety.staticInlineHeaders }));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const head = async route => {
      const response = await fetch(base + route);
      assert.equal(response.status, 200, `${route} 应命中静态文件`);
      await response.arrayBuffer();
      return {
        type: response.headers.get('content-type'),
        disposition: response.headers.get('content-disposition'),
        nosniff: response.headers.get('x-content-type-options'),
        csp: response.headers.get('content-security-policy'),
      };
    };
    const assertSafe = (route, headers) => {
      assert.equal(headers.nosniff, 'nosniff', `${route} 必须 nosniff`);
      assert.match(headers.csp || '', /sandbox/, `${route} 必须带 CSP sandbox`);
    };

    for (const [name, expected] of Object.entries(EXPECTED)) {
      const route = '/uploads/' + name;
      const headers = await head(route);
      assertSafe(route, headers);
      assert.equal(headers.type, expected, `${route} 的 Content-Type 必须是 ${expected}`);
      assert.equal(headers.disposition, null, `${route} 是媒体，不能按附件下载`);
    }
    // 关键回归：mime-types 会把 .jfif 判成非标准的 image/pjpeg
    assert.notEqual((await head('/uploads/c.jfif')).type, 'image/pjpeg', '.jfif 不能再是 image/pjpeg');

    for (const name of ['legacy.svg', 'blob.bin']) {
      const route = '/uploads/' + name;
      const headers = await head(route);
      assertSafe(route, headers);
      assert.equal(headers.type, 'application/octet-stream', `${route} 仍按未知格式下发`);
      assert.equal(headers.disposition, 'attachment', `${route} 仍按附件下载（隔离旧的主动内容）`);
    }

    // 头像必须能内联渲染（<img>）：同样的安全头，但没有 attachment
    for (const name of ['avatar.png', 'avatar.ico']) {
      const route = '/avatars/' + name;
      const headers = await head(route);
      assertSafe(route, headers);
      assert.equal(headers.disposition, null, `${route} 不能是附件（否则头像裂图）`);
    }
    assert.equal((await head('/avatars/avatar.png')).type, 'image/png', '头像 png 应显式 image/png');
    // 平台给的 .ico 不强行改类型，交给 express 按 mime-types 提供
    assert.notEqual((await head('/avatars/avatar.ico')).type, 'application/octet-stream', '头像 .ico 不能被降级成下载');

    // 纯函数层面也钉一遍（防止有人在 staticHeaders 里回退到 mime-types）
    assert.equal(uploadSafety.staticContentType('x.JFIF'), 'image/jpeg', '扩展名比较必须忽略大小写');
    assert.equal(uploadSafety.staticContentType('x.mp4'), 'video/mp4');
    assert.equal(uploadSafety.staticContentType('x.svg'), '', '未知扩展名不应有显式类型');

    console.log('PASS: /uploads 媒体显式 Content-Type（.jfif→image/jpeg，不再 image/pjpeg），未知扩展名仍 octet-stream+attachment；/avatars 带 nosniff+CSP 且无 attachment（含 .ico）。');
  } finally {
    await new Promise(resolve => server.close(resolve));
    const absolute = path.resolve(root);
    assert.equal(path.dirname(absolute).toLowerCase(), path.resolve(os.tmpdir()).toLowerCase());
    assert.ok(path.basename(absolute).startsWith('ah-static-headers-'));
    fs.rmSync(absolute, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
