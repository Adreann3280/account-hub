'use strict';
// 离线回归：易车头像地址的尺寸占位符、登录校验路径的同一处理、本地缓存头像不被覆盖。
// 不启动浏览器、不访问平台、不碰真实账号数据目录。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-yiche-avatar-'));
process.env.AH_DATA_DIR = tmp;

const { normalizeAvatarUrl, extractByConfig } = require('../lib/profile');
const { parseLogin } = require('../lib/yiche');
const platform = require('../lib/platforms').getPlatform('yiche');
const { verifyByApi } = require('../lib/browser');
const store = require('../lib/store');

// 易车真实返回过的头像地址形态：{0} 是尺寸占位符，只有 60 / 120 存在
const templated = 'http://pic.baa.bitautotech.com/newavatar/2023/04/06/106587737_{0}_144266a5-9240-4d45-8e62-e415624d2bd1.jpg';
const sized = templated.replace('{0}', '120');

const main = async () => {
  // 1) 规范化：占位符替换、协议补全、残留占位符不落库
  assert.equal(normalizeAvatarUrl(templated, platform.profile), sized);
  assert.equal(normalizeAvatarUrl('//pic.invalid/a.jpg', platform.profile), 'https://pic.invalid/a.jpg');
  assert.equal(normalizeAvatarUrl('  ', platform.profile), '');
  assert.equal(normalizeAvatarUrl(null, platform.profile), '');
  // 规则没覆盖的占位符必然 404，宁可返空让上层保留旧头像
  assert.equal(normalizeAvatarUrl('https://pic.invalid/a_{1}.jpg', platform.profile), '');

  // 2) 用户信息接口（avatarPath）
  assert.equal(
    extractByConfig({ data: { showName: '星车场', id: 9, avatarPath: templated } }, platform.profile).avatar,
    sized
  );

  // 3) 登录校验接口（avator）：必须替换，否则「检测登录态」写进档案的就是裂图地址
  assert.equal(parseLogin({ status: '1', data: { mediaName: '星车场', avator: templated } }).profile.avatar, templated);
  const ctx = {
    request: {
      post: async () => ({
        status: () => 200,
        text: async () => JSON.stringify({ status: 1, data: { mediaName: '星车场', avator: templated } }),
      }),
    },
  };
  const verify = await verifyByApi(ctx, platform);
  assert.equal(verify.verdict, 'in');
  assert.equal(verify.profile.name, '星车场');
  assert.equal(verify.profile.avatar, sized);
  assert.ok(!/\{\d+\}/.test(verify.profile.avatar), '写入档案的头像地址不能残留占位符');

  // 4) 已下载到本地的头像不能被登录态探测的远程地址覆盖
  const acc = store.createAccount({ platform: 'yiche', nickname: '星车场', group: '默认分组' });
  store.updateAccount(acc.id, { platformProfile: { name: '星车场', avatar: '/avatars/' + acc.id + '.jpg?v=1' } });
  store.updateAccount(acc.id, { platformProfile: { name: '星车场', avatar: sized } });
  assert.equal(store.getAccount(acc.id).platformProfile.avatar, '/avatars/' + acc.id + '.jpg?v=1');
  // 探测结果没有头像时也不能抹掉旧的
  store.updateAccount(acc.id, { platformProfile: { name: '星车场' } });
  assert.equal(store.getAccount(acc.id).platformProfile.avatar, '/avatars/' + acc.id + '.jpg?v=1');
  // 新号还没有本地头像时，规范化后的远程地址正常写入
  const fresh = store.createAccount({ platform: 'yiche', nickname: '', group: '默认分组' });
  store.updateAccount(fresh.id, { platformProfile: { name: '新号', avatar: sized } });
  assert.equal(store.getAccount(fresh.id).platformProfile.avatar, sized);

  // store 的落盘有 120ms 合并窗口，等它写完再清理临时目录
  await new Promise((r) => setTimeout(r, 300));
  console.log('PASS: 易车头像占位符替换、校验接口同源处理、本地缓存头像不被覆盖。');
};

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch (e) {}
  });
