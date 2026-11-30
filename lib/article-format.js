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

// Creator editors can strip paragraph CSS during paste or Word conversion.
// Carry positive first-line indentation as typographic space in the payload.
function articleUploadHTML(html) {
  if (!/text-indent\s*:/i.test(html)) return html;
  const document = new DOMParser().parseFromString('<div>' + html + '</div>', 'text/html');
  const root = document.documentElement;
  const isParagraph = node => node.nodeType === 1 && /^(p|div|h[1-6]|li|blockquote|pre|td|th)$/i.test(node.tagName);
  const converted = new Set();
  function property(node, name) {
    return (node.getAttribute('style') || '').split(';').findLast(rule => rule.split(':', 1)[0].trim() === name)?.split(':')[1]?.trim() || '';
  }
  function leadingText(node) {
    if (node.nodeType === 3) return node.nodeValue.trim() ? node : null;
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (isParagraph(child)) continue;
      const match = leadingText(child);
      if (match) return match;
    }
    return null;
  }
  function fontPoints(node) {
    for (let current = node; current && current !== root; current = current.parentNode) {
      const font = /^(\d+(?:\.\d+)?)(pt|px)$/i.exec(property(current, 'font-size'));
      if (font && Number(font[1]) > 0) return Number(font[1]) * (font[2].toLowerCase() === 'px' ? 0.75 : 1);
    }
    return 12;
  }
  for (const paragraph of Array.from(root.getElementsByTagName('*'))) {
    if (!isParagraph(paragraph)) continue;
    let owner = paragraph;
    while (owner !== root && !property(owner, 'text-indent')) owner = owner.parentNode;
    const indent = /^(\d*\.?\d+)(em|rem|pt|px|%)$/i.exec(property(owner, 'text-indent'));
    if (!indent || Number(indent[1]) <= 0) continue;
    const first = leadingText(paragraph);
    if (!first) continue;
    const unit = indent[2].toLowerCase();
    const font = fontPoints(first.parentNode);
    const points = { em: font, rem: 12, pt: 1, px: 0.75, '%': 4.52 }[unit];
    const halves = Math.min(64, Math.round(2 * Number(indent[1]) * points / font));
    if (!halves) continue;
    first.insertData(0, '\u3000'.repeat(Math.floor(halves / 2)) + (halves % 2 ? '\u2002' : ''));
    converted.add(owner);
  }
  for (const owner of converted) {
    const style = owner.getAttribute('style').split(';').filter(rule => rule.split(':', 1)[0].trim() !== 'text-indent').join(';');
    if (style) owner.setAttribute('style', style); else owner.removeAttribute('style');
  }
  return Array.from(root.childNodes, node => node.toString()).join('');
}

module.exports = { ARTICLE_HTML_OPTIONS, sanitizeArticleHTML, articleHTMLText, articleUploadHTML };
