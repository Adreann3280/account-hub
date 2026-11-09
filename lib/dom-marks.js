'use strict';
/**
 * 页面临时标记的清理
 *
 * 自动化流程为了定位元素，会在平台页面元素上打 `data-ah-*` 属性作为临时锚点
 * （封面框 `data-ah-cover-pick`、视频框 `data-ah-video`、正文块 `data-ah-article-target`
 * 等）。这些属性如果残留在页面上，平台侧只要跑一行
 *
 *     document.querySelectorAll('[data-ah-video]').length
 *
 * 就能确认"这个页面被某个工具操作过"——零成本、可枚举、跨平台通用。
 * 所以任何流程结束（成功、失败、异常都算）都必须清干净。
 *
 * 单独成模块的原因：标记由 cover-upload / article-images / content-screenshots /
 * publish* 多处写入，清理必须有一个唯一入口，否则一定会漏。
 */

const PREFIX = 'data-ah-';

/** 清掉一个 frame 内的全部 data-ah-* 属性，返回清掉的个数 */
async function clearMarksInFrame(frame) {
  if (!frame || typeof frame.evaluate !== 'function') return 0;
  try {
    return await frame.evaluate((prefix) => {
      let n = 0;
      const all = document.querySelectorAll('*');
      for (let i = 0; i < all.length; i += 1) {
        const el = all[i];
        const attrs = el.attributes;
        if (!attrs || !attrs.length) continue;
        // 倒序删除，避免 live collection 索引错位
        for (let j = attrs.length - 1; j >= 0; j -= 1) {
          const name = attrs[j] && attrs[j].name;
          if (name && name.indexOf(prefix) === 0) {
            el.removeAttribute(name);
            n += 1;
          }
        }
      }
      return n;
    }, PREFIX);
  } catch (e) {
    return 0;
  }
}

/**
 * 清掉 page 及其全部子 frame 的标记。
 * page 也可以是单个 Frame；传 null / 已关闭的页面时安静返回 0。
 */
async function clearMarks(page) {
  if (!page) return 0;
  let total = 0;
  let frames = [];
  try {
    frames = typeof page.frames === 'function' ? page.frames() : [page];
  } catch (e) {
    return 0;
  }
  for (const f of frames) total += await clearMarksInFrame(f);
  // page.frames() 在页面已关闭时可能返回空数组，主 frame 单独兜一次
  if (!frames.length) total += await clearMarksInFrame(page);
  return total;
}

module.exports = { clearMarks, clearMarksInFrame, PREFIX };
