'use strict';
const sanitizeHtml = require('sanitize-html');
const { DOMParser } = require('@xmldom/xmldom');

// Article text is stored separately from its presentation. Keep only document
// formatting here: media must use the validated, ordered image blocks.
const color = /^(?:#[a-f\d]{3,8}|[a-z]+|(?:rgb|hsl)a?\([\d\s.,%+\-/deg]*\))$/i;
const spacing = /^(?:normal|(?:-?\d+(?:\.\d+)?(?:px|pt|em|rem|%)?|auto)(?:\s+(?:-?\d+(?:\.\d+)?(?:px|pt|em|rem|%)?|auto)){0,3})$/i;
const border = new RegExp('^\\d+(?:\\.\\d+)?(?:px|pt)\\s+(?:solid|dashed|dotted)\\s+' + color.source.slice(1, -1) + '$', 'i');
const styles = {
  color: [color], 'background-color': [color],
  'font-weight': [/^(?:normal|bold|bolder|lighter|[1-9]00)$/i],
  'font-style': [/^(?:normal|italic|oblique)$/i],
  'text-decoration': [/^(?:(?:none|underline|line-through|overline|solid|double|dotted|dashed|wavy)\s*)+$/i],
  'text-decoration-line': [/^(?:(?:none|underline|line-through|overline|solid|double|dotted|dashed|wavy)\s*)+$/i],
  'text-align': [/^(?:left|center|right|justify|start|end)$/i],
  'font-size': [/^(?:\d+(?:\.\d+)?(?:px|pt|em|rem|%)|small|medium|large|x-large|xx-large)$/i],
  'font-family': [/^[\w\s,"'\-\u4e00-\u9fff]+$/],
  'line-height': [spacing],
  'white-space': [/^(?:normal|pre|pre-wrap|pre-line|break-spaces)$/i],
  'vertical-align': [/^(?:baseline|sub|super|top|middle|bottom|text-top|text-bottom)$/i],
  'text-indent': [spacing], 'letter-spacing': [spacing], margin: [spacing], padding: [spacing],
  border: [border], 'border-collapse': [/^(?:collapse|separate)$/i],
  'list-style-type': [/^(?:none|disc|circle|square|decimal|decimal-leading-zero|lower-alpha|upper-alpha|lower-roman|upper-roman)$/i],
};
for (const side of ['top', 'right', 'bottom', 'left']) {
  styles['margin-' + side] = [spacing]; styles['padding-' + side] = [spacing]; styles['border-' + side] = [border];
}
const ARTICLE_HTML_OPTIONS = {
  allowedTags: ['p', 'div', 'span', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'strong', 'b', 'em', 'i', 'u', 's', 'strike', 'del', 'blockquote', 'ul', 'ol', 'li', 'br', 'hr', 'pre', 'code', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'a', 'sup', 'sub', 'font', 'section', 'article', 'main', 'figure', 'figcaption'],
  allowedAttributes: { '*': ['style', 'dir'], a: ['href', 'title', 'rel'], ol: ['start', 'reversed', 'type'], li: ['value'], td: ['colspan', 'rowspan'], th: ['colspan', 'rowspan'] },
  allowedStyles: { '*': styles },
  allowedSchemes: ['http', 'https', 'mailto', 'tel'], allowProtocolRelative: false,
  transformTags: {
    a(tagName, attribs) {
      const safe = { ...attribs };
      if (!safe.href || safe.href.length > 2048) delete safe.href;
      return { tagName, attribs: safe };
    },
  },
};
function sanitizeArticleHTML(html) {
  return sanitizeHtml(String(html || ''), ARTICLE_HTML_OPTIONS);
}
function articleHTMLText(html) {
  return new DOMParser().parseFromString('<div>' + html + '</div>', 'text/html').documentElement.textContent;
}
module.exports = { ARTICLE_HTML_OPTIONS, sanitizeArticleHTML, articleHTMLText };
