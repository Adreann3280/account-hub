'use strict';
/** 纯文章适配回归：node scripts/test-article.js */
const { adaptArticle } = require('../lib/adapt');
const { PLATFORMS, getPlatform } = require('../lib/platforms');

let pass = 0;
let fail = 0;
const ok = (cond, label) => {
  if (cond) {
    pass++;
    console.log('  ✓ ' + label);
  } else {
    fail++;
    console.log('  ✗ ' + label);
  }
};

const BODY = '矩阵运营最容易踩的坑不是账号多，而是把同一份内容无脑同步到所有平台。'.repeat(4);

console.log('[1] 支持纯文章的平台');
const arts = PLATFORMS.filter((p) => p.publish && p.publish.imageText === undefined && p.publish.article);
const withArticle = PLATFORMS.filter((p) => p.publish && p.publish.article);
ok(withArticle.length >= 5, `已配置文章规则的平台 ${withArticle.length} 个（≥5）`);
ok(
  withArticle.every((p) => p.publish.article.titleMax > 0 && p.publish.article.descMax > 0),
  '每个都声明了 titleMax / descMax'
);
ok(
  withArticle.filter((p) => !p.publish.article.api)
    .every((p) => Array.isArray(p.publish.article.selectors.title) && Array.isArray(p.publish.article.selectors.body)),
  '浏览器文章平台都有 title / body 选择器候选（API 平台不需要）'
);
ok(
  withArticle.every((p) => p.publish.article.verified === false),
  '全部 verified:false（选择器未实测）'
);

console.log('\n[1b] 星车场资讯（API 文章规则）');
const xccqc = getPlatform('xccqc');
ok(!!(xccqc.publish.article && xccqc.publish.article.api === true), '星车场配置了走 API 的文章规则');
ok(xccqc.contentTypes.includes('article'), '星车场 contentTypes 含 article');
const xa = adaptArticle({ title: '星车场资讯文章标题', desc: BODY }, xccqc);
ok(xa.supported === true && xa.blocked === false, '星车场文章适配 supported 且正文合规时 blocked=false');
ok(xa.limits.titleMin === 6 && xa.limits.titleMax === 30, '星车场文章标题 6~30 字');

console.log('\n[2] 基础适配');
const r1 = adaptArticle({ title: '矩阵运营的三个笨办法', desc: BODY, topics: ['矩阵运营', '效率'] }, getPlatform('toutiao'));
ok(r1.supported === true, '头条 supported=true');
ok(r1.blocked === false, '正文合规时 blocked=false');
ok(r1.charCount.title === 10, `标题字数 ${r1.charCount.title}（期望 10）`);
ok(r1.desc.includes('#矩阵运营'), '话题已追加到正文末尾');
ok(r1.limits.titleMax === 30, `头条标题上限 ${r1.limits.titleMax}`);

console.log('\n[3] 校验与拦截');
const emptyTitle = adaptArticle({ title: '', desc: BODY }, getPlatform('toutiao'));
ok(emptyTitle.blocked === true, '空标题 → blocked');
const shortBody = adaptArticle({ title: '标题够长了', desc: '太短' }, getPlatform('toutiao'));
ok(shortBody.blocked === true, '正文低于 descMin → blocked');
ok(
  shortBody.warnings.some((w) => /正文至少/.test(w.message)),
  '提示「正文至少 N 字」'
);

console.log('\n[4] 截断');
const longTitle = adaptArticle({ title: '标'.repeat(80), desc: BODY }, getPlatform('toutiao'));
ok(Array.from(longTitle.title).length === 30, `超长标题截断到 ${Array.from(longTitle.title).length}`);
ok(longTitle.titleTruncated === true, 'titleTruncated 标记为 true');
ok(longTitle.warnings.some((w) => /标题超过/.test(w.message)), '给出标题截断警告');

console.log('\n[5] 不支持文章的平台');
const dy = adaptArticle({ title: '标题够长了', desc: BODY }, getPlatform('douyin'));
ok(dy.supported === false, '抖音 supported=false');
ok(dy.blocked === true, '抖音 → blocked');
ok(
  dy.warnings.some((w) => w.level === 'error' && /不支持纯文章/.test(w.message)),
  '明确提示「不支持纯文章」'
);

console.log('\n[6] 话题上限');
const many = adaptArticle({ title: '标题够长了', desc: BODY, topics: ['a', 'b', 'c', 'd', 'e'] }, getPlatform('toutiao'));
ok(many.topics.length === 3, `话题保留 ${many.topics.length} 个（头条上限 3）`);
ok(many.warnings.some((w) => /话题 5 个/.test(w.message)), '提示话题被裁剪');

console.log('\n[7] 文章配图');
const pictures = [{ name: 'first.png', sizeMB: 0.2 }, { name: 'second.jpg', sizeMB: 0.3 }];
const illustrated = adaptArticle({ title: '带配图的文章标题', desc: BODY, images: pictures }, getPlatform('toutiao'));
ok(illustrated.contentType === 'article' && !illustrated.blocked, '文章配图不变成图文类型且不被拦截');
ok(illustrated.images.count === 2 && illustrated.images.maxCount === 20, '预览返回完整配图数量与上限');
ok(illustrated.limits.imageMaxMB === 10, '显示单张配图大小限制');
ok(pictures[0].name === 'first.png' && pictures[1].name === 'second.jpg', '适配不改变原配图顺序');
ok(r1.images.count === 0 && !r1.images.over, '无配图文章仍然可用');
ok(adaptArticle({ title: '过多配图的文章标题', desc: BODY, images: Array(21).fill(pictures[0]) }, getPlatform('toutiao')).blocked, '超过20张配图明确拦截');
ok(adaptArticle({ title: '过大配图的文章标题', desc: BODY, images: [{ sizeMB: 11 }] }, getPlatform('toutiao')).blocked, '过大配图明确拦截');

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail) process.exitCode = 1;
