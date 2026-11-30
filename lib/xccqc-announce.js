'use strict';

const os = require('node:os');
const path = require('node:path');

const MAX_LENGTH = 12000;
const MODEL = 'Xenova/bge-small-zh-v1.5';
const REVISION = '75c43b069aac4d136ba6bc1122f995fedcfd2781';
const FIELDS = [
  ['直播主题', ['直播标题', '直播活动名称', '本场主题', '节目名称', '活动全称', '活动名目']],
  ['直播简介', ['直播内容简介', '活动介绍', '活动内容', '本场看点', '节目内容概述', '活动亮点']],
  ['直播时间', ['正式直播时间', '公开直播时段', '对外播出安排', '节目正式开播时间', '正式播出档期']],
  ['备注', ['通知', '说明', '注意事项', '素材网盘链接', '直播流程', '联系人', '地点', '观看入口',
    '设备准备', '彩排联调测试时间', '拉流时间', '上传截止时间', '开播平台']],
];
const EXACT = /^(?:直播主题|直播简介|直播素材|(?:正式)?直播时间|拉流时间|拉流地址|主路地址|备路地址|直播流程|备注)$/;
const EXCLUDED = /彩排|排练|联排|预演|预播|预直播|测试|非正式|备播|演练|走位|对台|复盘|联调|拉流|推流|调试|素材|上传|网盘|链接|截止|报名|进场|签到/;
const CLOCK = /[0-9０-９]{1,2}[:：][0-9０-９]{2}/;
let modelPromise;

async function embed(extractor, texts) {
  return (await extractor(texts, { pooling: 'cls', normalize: true })).tolist();
}

function getModel() {
  if (!modelPromise) {
    modelPromise = (async () => {
      const { pipeline } = await import('@huggingface/transformers');
      const extractor = await pipeline('feature-extraction', MODEL, {
        revision: REVISION,
        dtype: 'q8',
        device: 'cpu',
        cache_dir: path.join(os.homedir(), '.cache', 'account-hub', 'models'),
        session_options: { intraOpNumThreads: 2, interOpNumThreads: 1 },
      });
      const references = await embed(extractor, FIELDS.flatMap(([, examples]) => examples));
      return { extractor, references };
    })().catch((error) => {
      modelPromise = undefined;
      throw error;
    });
  }
  return modelPromise;
}

function matchHeading(vector, references) {
  let offset = 0;
  const ranked = FIELDS.map(([field, examples]) => {
    const score = Math.max(...examples.map(() =>
      references[offset++].reduce((sum, value, index) => sum + value * vector[index], 0)));
    return { field, score };
  }).sort((a, b) => b.score - a.score);
  const [first, second] = ranked;
  return first.score >= 0.70 && first.score - second.score >= 0.04 ? first.field : '';
}

async function recognizeAnnouncement(text) {
  const lines = text.split(/\r?\n/);
  const headings = [];
  const explicit = new Set();
  for (const [index, line] of lines.entries()) {
    const clean = line.trim().replace(/^(?:[【\[（(]?\s*\d{1,2}\s*[、.．)）\]]\s*|[-*•]\s*)/, '');
    const heading = /^([^:：\d０-９/]{1,30})\s*[:：]\s*(.*)$/.exec(clean);
    const bare = !heading && /^【([^】]{1,24})】\s*$/.exec(clean);
    if (!heading && !bare) continue;
    const label = (heading || bare)[1].replace(/^[【\[\s]+|[】\]\s]+$/g, '');
    const value = heading?.[2] || '';
    if (EXACT.test(label)) {
      explicit.add(label === '正式直播时间' ? '直播时间' : label);
      lines[index] = label + '：' + value;
      continue;
    }
    if (EXCLUDED.test(label)) {
      if (CLOCK.test(value) || CLOCK.test(lines[index + 1] || '')) lines[index] = '非正式安排 ' + clean;
      continue;
    }
    if (!/\p{Script=Han}/u.test(label) || /^\s*\/\//.test(value) || headings.length >= 48) continue;
    headings.push({ index, label, value });
  }
  if (!headings.length) return { text: lines.join('\n'), usedModel: false };

  const { extractor, references } = await getModel();
  const vectors = await embed(extractor, headings.map(({ label }) => label));
  const matches = new Map();
  for (const [i, candidate] of headings.entries()) {
    const field = matchHeading(vectors[i], references);
    const details = candidate.value || lines[candidate.index + 1] || '';
    const hasClock = CLOCK.test(details) || (!candidate.value && CLOCK.test(lines[candidate.index + 2] || ''));
    if (field === '备注' || (!field && hasClock) || (field === '直播时间' && EXCLUDED.test(details))) {
      lines[candidate.index] = '备注：' + candidate.label + ' ' + candidate.value;
      continue;
    }
    if (!field || explicit.has(field) || (field === '直播时间' && !hasClock && !CLOCK.test(lines[candidate.index + 1] || ''))) continue;
    const sameField = matches.get(field) || [];
    sameField.push(candidate);
    matches.set(field, sameField);
  }
  let timeNote = '';
  for (const [field, candidates] of matches) {
    if (candidates.length === 1) {
      const [{ index, value }] = candidates;
      lines[index] = field + '：' + value;
    } else if (field === '直播时间') {
      // 同一份公告里的多个候选时段交给用户确认。
      for (const { index } of candidates) lines[index] = '非正式安排 ' + lines[index];
      timeNote = '公告里有多个可能的直播时段，请手动确认开播和结束时间。';
    }
  }
  return { text: lines.join('\n'), usedModel: true, timeNote };
}

module.exports = { MAX_LENGTH, recognizeAnnouncement };
