'use strict';
const { sanitizeArticleHTML, articleHTMLText } = require('./article-format');

function layoutError(message) {
  const error = new Error(message);
  error.status = 400; error.code = 'ARTICLE_LAYOUT_INVALID';
  return error;
}
const normalize = value => String(value == null ? '' : value).replace(/\r\n?/g, '\n').trim();
function parseArticleBlocks(raw, images = [], desc = '') {
  if (raw == null || raw === '' || raw === 'null') return null;
  let blocks;
  try { blocks = typeof raw === 'string' ? JSON.parse(raw) : raw; }
  catch (_) { throw layoutError('文章图文布局格式无效，请重新导入或粘贴'); }
  if (!Array.isArray(blocks) || blocks.length > 2000 || !Array.isArray(images) || images.length > 20) {
    throw layoutError('文章图文布局过大或图片超过20张');
  }
  const used = new Set(); let characters = 0, htmlCharacters = 0;
  const safe = blocks.map(block => {
    if (!block || typeof block !== 'object') throw layoutError('文章包含无法识别的段落');
    if (block.type === 'text' && typeof block.text === 'string') {
      characters += block.text.length;
      if (characters > 20000) throw layoutError('文章正文超过20000字，请拆分后导入');
      const result = { type: 'text', text: block.text.replace(/\r\n?/g, '\n') };
      if (block.html !== undefined) {
        if (typeof block.html !== 'string' || (htmlCharacters += block.html.length) > 2 * 1024 * 1024) {
          throw layoutError('文章格式内容过大或无效，请拆分后重新导入');
        }
        result.html = sanitizeArticleHTML(block.html);
        // Block wrappers and line breaks vary between Word and browser editors.
        // Meaningful characters must still match the plain-text fallback exactly.
        const compact = value => value.replace(/\s/g, '');
        if (compact(articleHTMLText(result.html)) !== compact(result.text)) {
          throw layoutError('文章格式与正文不一致，请重新编辑或导入');
        }
      }
      return result;
    }
    if (block.type === 'image' && Number.isInteger(block.imageIndex) && block.imageIndex >= 0 &&
        block.imageIndex < images.length && !used.has(block.imageIndex)) {
      used.add(block.imageIndex); return { type: 'image', imageIndex: block.imageIndex };
    }
    throw layoutError('文章配图位置失效、重复或缺少图片，请重新导入');
  });
  if (used.size !== images.length) throw layoutError('文章图文布局与所选图片数量不一致，请重新导入');
  if (normalize(safe.filter(block => block.type === 'text').map(block => block.text).join('')) !== normalize(desc)) {
    throw layoutError('文章正文与配图位置不一致，请保留图片标记或重新导入');
  }
  return safe;
}
module.exports = { parseArticleBlocks, sanitizeArticleHTML };
