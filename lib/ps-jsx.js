'use strict';
/**
 * 生成送给 Photoshop 的 ExtendScript 源码（lib/ps-jsx.js）
 *
 * 为什么要有这一层：
 *   Node 通过 COM 调 `app.DoJavaScript(code)`，只能拿到一个字符串（而且是不可靠的），
 *   所以真正的结果一律由 JSX 自己用 ExtendScript 的 `File` 以 UTF-8 写盘，Node 再读那个文件。
 *   这样中文图层名、复杂结构都能原样回来，不会被 COM/PowerShell 的编码搞坏。
 *
 * 约束（重要，改这个文件前先记住）：
 *   1. 生成出来的代码必须是 **ES3**：没有 JSON、没有 map/filter/forEach/indexOf、
 *      没有 let/const、没有箭头函数、没有模板字符串。ExtendScript 就是 ES3。
 *   2. 不弹任何对话框：调用前宿主会把 app.displayDialogs 设成 NO，
 *      但脚本自己也不要 use DialogModes.ALL / 不要调 app.refresh() 以外会弹窗的东西。
 *   3. 不认识的枚举（LayerKind / SaveOptions / Extension / AnchorPosition）一律 try/catch 包起来：
 *      PS 2019 之前 / 之后的 DOM 有差异，缺一个枚举不能让整个操作挂掉。
 *   4. 参数以 JSON 字面量内联（`var P = {...}`），不依赖 DoJavaScript 的第二、三个参数
 *      —— 那几个参数在不同 PS 版本上签名不一致。
 */
const fs = require('fs');
const path = require('path');

/** 生成代码里共用的工具函数（ES3） */
const PRELUDE = `
var __OUT = "__OUT_PATH__";
var __oldUnits = null;
try { __oldUnits = app.preferences.rulerUnits; app.preferences.rulerUnits = Units.PIXELS; } catch (__e0) {}

function __jstr(s) {
  s = String(s);
  var out = '"';
  for (var i = 0; i < s.length; i++) {
    var c = s.charAt(i);
    var code = s.charCodeAt(i);
    if (c === '\\\\') out += '\\\\\\\\';
    else if (c === '"') out += '\\\\"';
    else if (code === 13) out += '\\\\r';
    else if (code === 10) out += '\\\\n';
    else if (code === 9) out += '\\\\t';
    else if (code < 32) out += '\\\\u' + ('0000' + code.toString(16)).slice(-4);
    else out += c;
  }
  return out + '"';
}

function __json(v) {
  if (v === null || v === undefined) return 'null';
  var t = typeof v;
  if (t === 'number') return isFinite(v) ? String(v) : 'null';
  if (t === 'boolean') return v ? 'true' : 'false';
  if (t === 'string') return __jstr(v);
  var i, parts = [];
  if (v instanceof Array || (typeof v.length === 'number' && typeof v.push === 'function')) {
    for (i = 0; i < v.length; i++) parts.push(__json(v[i]));
    return '[' + parts.join(',') + ']';
  }
  for (var k in v) {
    if (typeof v[k] === 'function') continue;
    parts.push(__jstr(k) + ':' + __json(v[k]));
  }
  return '{' + parts.join(',') + '}';
}

function __write(obj) {
  var f = new File(__OUT);
  f.encoding = 'UTF8';
  if (!f.open('w')) throw new Error('无法写入结果文件：' + __OUT);
  f.write(__json(obj));
  f.close();
}

function __px(v) {
  try { return Math.round(Number(v.as ? v.as('px') : v)); } catch (e) { return Math.round(Number(v)); }
}

function __bounds(layer) {
  try {
    var b = layer.bounds;
    return [__px(b[0]), __px(b[1]), __px(b[2]), __px(b[3])];
  } catch (e) { return [0, 0, 0, 0]; }
}

function __kind(layer) {
  try { if (layer.typename === 'LayerSet') return 'group'; } catch (e) {}
  try { if (layer.kind === LayerKind.SMARTOBJECT) return 'smartObject'; } catch (e) {}
  try { if (layer.kind === LayerKind.TEXT) return 'text'; } catch (e) {}
  try { if (layer.kind === LayerKind.NORMAL) return 'normal'; } catch (e) {}
  return 'other';
}

function __layerId(layer, fallback) {
  try { if (layer.id !== undefined && layer.id !== null) return String(layer.id); } catch (e) {}
  return 'idx:' + fallback;
}

function __docInfo(doc) {
  var info = { id: '', name: '', title: '', path: '', width: 0, height: 0, resolution: 0, mode: '', profile: '', index: null };
  try { if (doc.id !== undefined) info.id = String(doc.id); } catch (e) {}
  try { info.name = String(doc.name); info.title = String(doc.name); } catch (e) {}
  try { info.path = doc.fullName ? String(doc.fullName.fsName) : ''; } catch (e) {}
  try { info.width = Math.round(Number(doc.width.as('px'))); } catch (e) {}
  try { info.height = Math.round(Number(doc.height.as('px'))); } catch (e) {}
  try { info.resolution = Math.round(Number(doc.resolution)); } catch (e) {}
  try { info.mode = String(doc.mode); } catch (e) {}
  try { info.profile = String(doc.colorProfileName); } catch (e) {}
  try {
    for (var i = 0; i < app.documents.length; i++) {
      if (app.documents[i].name === doc.name) { info.index = i; break; }
    }
  } catch (e) {}
  return info;
}

function __docCount() {
  try { return app.documents.length; } catch (e) { return 0; }
}

function __findDoc(index) {
  if (__docCount() === 0) throw new Error('Photoshop 里没有打开的文档，请先打开一个 PSD');
  if (index === null || index === undefined || index === '') {
    try { return app.activeDocument; } catch (e) { return app.documents[0]; }
  }
  var want = Number(index);
  // 明确给了索引却找不到文档时不许悄悄退回活动文档：用户可能刚关掉一份 PSD，
  // 这时顺手改掉的会是另一份文档 —— 宁可报错让他重新选。
  if (!isFinite(want) || want < 0 || want >= app.documents.length) {
    throw new Error('找不到第 ' + index + ' 份文档（当前打开 ' + app.documents.length + ' 份）');
  }
  return app.documents[want];
}

function __textContents(layer) {
  return String(layer.textItem.contents).replace(/\\r\\n?/g, '\\n');
}

function __collect(layers, depth, parentId, out) {
  for (var i = 0; i < layers.length; i++) {
    var l = layers[i];
    var item = {
      id: __layerId(l, depth + '-' + i),
      name: '',
      type: __kind(l),
      visible: true,
      opacity: 100,
      blendMode: '',
      depth: depth,
      parentId: parentId,
      index: i,
      editable: true,
      bounds: [0, 0, 0, 0],
      isBackground: false
    };
    try { item.name = String(l.name); } catch (e) {}
    try { item.visible = !!l.visible; } catch (e) {}
    try { item.opacity = Math.round(Number(l.opacity)); } catch (e) {}
    try { item.blendMode = String(l.blendMode); } catch (e) {}
    try { item.isBackground = !!l.isBackgroundLayer; } catch (e) {}
    if (item.type === 'text') {
      try { item.text = __textContents(l); } catch (e) {}
      try { item.textLocked = !!l.allLocked; } catch (e) {}
    }
    if (item.type !== 'group') item.bounds = __bounds(l);
    item.editable = item.type !== 'group' && !item.isBackground;
    out.push(item);
    if (item.type === 'group') {
      try { __collect(l.layers, depth + 1, item.id, out); } catch (e) {}
    }
  }
}

// 在文档里按 id 或名字找图层
function __resolve(doc, key) {
  var target = key === null || key === undefined ? '' : String(key);
  var byId = null, byName = [];
  var stack = [doc];
  while (stack.length) {
    var cur = stack.pop();
    var layers;
    try { layers = cur.layers ? cur.layers : null; } catch (e) { layers = null; }
    if (!layers) continue;
    for (var i = 0; i < layers.length; i++) {
      var l = layers[i];
      var lid = __layerId(l, '');
      var lname = '';
      try { lname = String(l.name); } catch (e) {}
      if (target !== '' && lid === target) byId = l;
      if (target !== '' && lname === target) byName.push(l);
      if (__kind(l) === 'group') stack.push(l);
    }
  }
  if (byId) return { layer: byId, ambiguous: 0, matchedBy: 'id' };
  if (byName.length === 1) return { layer: byName[0], ambiguous: 0, matchedBy: 'name' };
  if (byName.length > 1) return { layer: null, ambiguous: byName.length, matchedBy: 'name' };
  return { layer: null, ambiguous: 0, matchedBy: 'none' };
}

function __allLayers(doc) {
  var out = [];
  var stack = [doc];
  while (stack.length) {
    var cur = stack.pop();
    var layers = null;
    try { layers = cur.layers ? cur.layers : null; } catch (e) { layers = null; }
    if (!layers) continue;
    for (var i = 0; i < layers.length; i++) {
      out.push(layers[i]);
      if (__kind(layers[i]) === 'group') stack.push(layers[i]);
    }
  }
  return out;
}

// 在预览副本中只显示目标图层和它的父级组。
function __isolate(layer, layers) {
  var visible = {};
  var cur = layer;
  var guard = 0;
  while (cur && guard++ < 40) {
    visible['$' + __layerId(cur, '')] = true;
    try { cur = cur.parent && cur.parent.typename !== 'Document' ? cur.parent : null; } catch (e) { cur = null; }
  }
  for (var i = 0; i < layers.length; i++) {
    var target = !!visible['$' + __layerId(layers[i], '')];
    try { if (layers[i].visible !== target) layers[i].visible = target; } catch (e) {}
  }
}

function __unit(px) {
  try { return new UnitValue(px, 'px'); } catch (e) { return px; }
}

function __anchor() {
  try { return AnchorPosition.MIDDLECENTER; } catch (e) { return undefined; }
}

// 把图层等比/拉伸规整到目标框，并按 align 摆放（换图不改版式的关键）
function __fitTo(layer, target, fit, align) {
  var tw = target[2] - target[0];
  var th = target[3] - target[1];
  var b = __bounds(layer);
  var w = b[2] - b[0], h = b[3] - b[1];
  if (!(w > 0) || !(h > 0) || !(tw > 0) || !(th > 0)) return __bounds(layer);
  var sx = 1, sy = 1;
  if (fit === 'cover') { var s1 = Math.max(tw / w, th / h); sx = s1; sy = s1; }
  else if (fit === 'contain') { var s2 = Math.min(tw / w, th / h); sx = s2; sy = s2; }
  else if (fit === 'stretch') { sx = tw / w; sy = th / h; }
  if (Math.abs(sx - 1) > 0.0005 || Math.abs(sy - 1) > 0.0005) {
    try { layer.resize(sx * 100, sy * 100, __anchor()); } catch (e) {
      // 文字层等不允许 resize 的类型：直接放弃缩放，位置照旧
    }
  }
  var nb = __bounds(layer);
  var dx = 0, dy = 0;
  var nw = nb[2] - nb[0], nh = nb[3] - nb[1];
  if (align === 'left') dx = target[0] - nb[0];
  else if (align === 'right') dx = target[2] - nb[2];
  else if (align === 'top') dx = target[0] + Math.round((tw - nw) / 2) - nb[0];
  else if (align === 'bottom') dx = target[0] + Math.round((tw - nw) / 2) - nb[0];
  else dx = target[0] + Math.round((tw - nw) / 2) - nb[0];
  if (align === 'top') dy = target[1] - nb[1];
  else if (align === 'bottom') dy = target[3] - nb[3];
  else if (align === 'left' || align === 'right') dy = target[1] + Math.round((th - nh) / 2) - nb[1];
  else dy = target[1] + Math.round((th - nh) / 2) - nb[1];
  if (dx !== 0 || dy !== 0) {
    try { layer.translate(__unit(dx), __unit(dy)); } catch (e) {}
  }
  return __bounds(layer);
}

// 替换智能对象内容：优先 DOM 方法，退化到 action，再退化到"Place 新层 + 对齐"
function __replaceContents(layer, file, targetBounds, fit, align, name, opacity, blend) {
  var method = '';
  // 1) 官方 DOM 方法（PS 2020+ 稳定）
  try {
    if (typeof layer.placedLayerReplaceContents === 'function') {
      layer.placedLayerReplaceContents(file);
      method = 'placedLayerReplaceContents';
    }
  } catch (e1) { method = ''; }
  // 2) 动作描述符 replaceContents（CC 2018+）
  if (!method) {
    try {
      app.activeDocument.activeLayer = layer;
      var d = new ActionDescriptor();
      var keyPath = null;
      try { keyPath = stringIDToTypeID('null'); } catch (e2) { keyPath = charIDToTypeID('null'); }
      d.putPath(keyPath, file);
      var act = null;
      try { act = stringIDToTypeID('replaceContents'); } catch (e3) { act = charIDToTypeID('Rplc'); }
      executeAction(act, d, DialogModes.NO);
      method = 'action-replaceContents';
    } catch (e4) { method = ''; }
  }
  // 3) 兜底：把新图 Place 进来当新层，对齐后删掉旧层（会丢掉原层的蒙版/样式）
  if (!method) {
    var doc = app.activeDocument;
    var d2 = new ActionDescriptor();
    d2.putPath(charIDToTypeID('Null'), file);
    try {
      d2.putEnumerated(charIDToTypeID('FtCs'), charIDToTypeID('QCSt'), charIDToTypeID('Qcsa'));
    } catch (e5) {}
    executeAction(charIDToTypeID('Plc '), d2, DialogModes.NO);
    var placed = doc.activeLayer;
    try { placed.name = name; } catch (e6) {}
    try { placed.opacity = opacity; } catch (e7) {}
    try { placed.blendMode = blend; } catch (e8) {}
    __fitTo(placed, targetBounds, fit, align);
    try { layer.remove(); } catch (e9) {}
    method = 'place-and-replace';
  }
  return method;
}
`;

/** 每个 op 的 JSX 函数体；可用变量：P（参数）、__result（返回值） */
const OPS = {
  status: `
    var docs = [];
    for (var i = 0; i < app.documents.length; i++) {
      var d = app.documents[i];
      var info = __docInfo(d);
      info.index = i;
      var active = false;
      try { active = (d.name === app.activeDocument.name); } catch (e) { active = false; }
      info.active = active;
      docs.push(info);
    }
    var docCount = __docCount();
    __result = {
      running: true,
      version: String(app.version),
      name: String(app.name),
      documents: docs,
      activeDocument: docCount ? String(app.activeDocument.name) : null,
      hasDocument: docCount > 0
    };
  `,

  open: `
    var f = new File(P.path);
    if (!f.exists) throw new Error('文件不存在：' + P.path);
    var opened = app.open(f);
    __result = { document: __docInfo(opened), layers: opened.layers.length };
  `,

  inspect: `
    var doc = __findDoc(P.document);
    var layers = [];
    __collect(doc.layers, 0, null, layers);
    __result = { document: __docInfo(doc), layers: layers };
  `,

  replaceText: `
    var doc = __findDoc(P.document);
    if (P.documentId && String(doc.id) !== P.documentId) throw new Error('目标文档已切换，请刷新后重新选中图层');
    var hit = __resolve(doc, P.layer);
    if (hit.ambiguous > 1) throw new Error('图层名「' + P.layer + '」匹配到 ' + hit.ambiguous + ' 个图层，请改用图层 id');
    if (!hit.layer) throw new Error('找不到图层：' + P.layer);
    var layer = hit.layer;
    if (__kind(layer) !== 'text') throw new Error('选中的图层不是文字图层');
    if (layer.allLocked) throw new Error('文字图层已锁定，请在 Photoshop 解锁后重试');
    var current = __textContents(layer);
    if (current !== P.text) {
      if (P.expectedText !== null && current !== P.expectedText) {
        throw new Error('文字内容已在 Photoshop 中变更，请刷新后重试');
      }
      layer.textItem.contents = P.text.replace(/\\n/g, '\\r');
    }
    __result = { id: __layerId(layer, ''), text: __textContents(layer), document: __docInfo(doc) };
  `,

  replace: `
    var doc = __findDoc(P.document);
    var hit = __resolve(doc, P.layer);
    if (hit.ambiguous > 1) throw new Error('图层名「' + P.layer + '」匹配到 ' + hit.ambiguous + ' 个图层，请改用图层 id');
    if (!hit.layer) throw new Error('找不到图层：' + P.layer);
    var layer = hit.layer;
    if (__kind(layer) === 'group') throw new Error('「' + P.layer + '」是图层组，不能替换图片');
    var file = new File(P.imagePath);
    if (!file.exists) throw new Error('替换图片不存在：' + P.imagePath);
    var doc2 = app.activeDocument;
    var before = __bounds(layer);
    if (before[2] - before[0] <= 0 || before[3] - before[1] <= 0) {
      throw new Error('「' + P.layer + '」当前是空的（可视框为 0），请先给它一个可见区域');
    }
    var name = String(layer.name);
    var opacity = 100;
    try { opacity = layer.opacity; } catch (e) {}
    var blend = '';
    try { blend = layer.blendMode; } catch (e) {}
    try { doc2.activeLayer = layer; } catch (e) {}
    var method = '';
    var kind = __kind(layer);
    if (kind === 'smartObject') {
      method = __replaceContents(layer, file, before, P.fit, P.align, name, opacity, blend);
    } else if (kind === 'text') {
      throw new Error('「' + P.layer + '」是文字图层，请另选图片图层');
    } else {
      // 普通像素层：先转智能对象（保留名字/不透明度/混合模式），再替换内容
      var converted = null;
      if (layer.isBackgroundLayer) {
        // 背景层不能直接转换：复制一份再转
        try {
          var bgd = new ActionDescriptor();
          bgd.putBoolean(charIDToTypeID('Dplc'), true);
          executeAction(charIDToTypeID('Dpl '), bgd, DialogModes.NO);
          converted = doc2.activeLayer;
        } catch (eBg) { converted = layer; }
      } else {
        converted = layer;
      }
      try { converted = converted.convertToSmartObject(); } catch (e1) { converted = null; }
      if (!converted) throw new Error('「' + name + '」无法转换为智能对象，不能替换内容');
      try { converted.name = name; } catch (e2) {}
      try { doc2.activeLayer = converted; } catch (e3) {}
      method = __replaceContents(converted, file, before, P.fit, P.align, name, opacity, blend);
    }
    // 兜底路径（Place 新层）在 helper 里已经对齐过，再 fit 一次会把 cover 缩回去
    var after = method === 'place-and-replace'
      ? __bounds(app.activeDocument.activeLayer)
      : __fitTo(app.activeDocument.activeLayer, before, P.fit, P.align);
    try { app.activeDocument.activeLayer.name = name; } catch (e4) {}
    __result = {
      layer: { id: __layerId(app.activeDocument.activeLayer, ''), name: name, bounds: after, kind: __kind(app.activeDocument.activeLayer) },
      method: method,
      document: __docInfo(doc),
      replacedFrom: before
    };
  `,

  move: `
    var doc = __findDoc(P.document);
    var hit = __resolve(doc, P.layer);
    if (hit.ambiguous > 1) throw new Error('图层名「' + P.layer + '」匹配到多个图层，请改用 id');
    if (!hit.layer) throw new Error('找不到图层：' + P.layer);
    var layer = hit.layer;
    if (__kind(layer) === 'group') throw new Error('图层组不支持拖动定位，请选中组里的图层');
    var b = __bounds(layer);
    var targetX = (P.x === null || P.x === undefined) ? b[0] + (Number(P.dx) || 0) : Number(P.x);
    var targetY = (P.y === null || P.y === undefined) ? b[1] + (Number(P.dy) || 0) : Number(P.y);
    var ddx = Math.round(targetX - b[0]);
    var ddy = Math.round(targetY - b[1]);
    if (ddx !== 0 || ddy !== 0) {
      try { layer.translate(__unit(ddx), __unit(ddy)); }
      catch (e1) {
        try {
          app.activeDocument.activeLayer = layer;
          var md = new ActionDescriptor();
          md.putUnitDouble(charIDToTypeID('Hrzn'), charIDToTypeID('#Pxl'), ddx);
          md.putUnitDouble(charIDToTypeID('Vrtc'), charIDToTypeID('#Pxl'), ddy);
          executeAction(charIDToTypeID('Trnf'), md, DialogModes.NO);
        } catch (e2) { throw new Error('移动图层失败：' + (e2.message || e2)); }
      }
    }
    __result = { layer: { id: __layerId(layer, ''), name: String(layer.name), bounds: __bounds(layer) }, document: __docInfo(doc) };
  `,

  transform: `
    var doc = __findDoc(P.document);
    var hit = __resolve(doc, P.layer);
    if (hit.ambiguous > 1) throw new Error('图层名「' + P.layer + '」匹配到多个图层，请改用 id');
    if (!hit.layer) throw new Error('找不到图层：' + P.layer);
    var layer = hit.layer;
    if (__kind(layer) === 'group') throw new Error('图层组不支持缩放');
    try { doc.activeLayer = layer; } catch (e) {}
    var before = __bounds(layer);
    var w = before[2] - before[0], h = before[3] - before[1];
    var notes = [];
    if (P.width !== null && P.width !== undefined && w > 0) {
      var sxw = (Number(P.width) / w) * 100;
      try { layer.resize(sxw, sxw, __anchor()); } catch (e1) { notes.push('按宽度缩放失败: ' + (e1.message || e1)); }
    } else if (P.height !== null && P.height !== undefined && h > 0) {
      var syh = (Number(P.height) / h) * 100;
      try { layer.resize(syh, syh, __anchor()); } catch (e2) { notes.push('按高度缩放失败: ' + (e2.message || e2)); }
    } else if (P.scale !== null && P.scale !== undefined) {
      var sc = Number(P.scale);
      try { layer.resize(sc, sc, __anchor()); } catch (e3) { notes.push('缩放失败: ' + (e3.message || e3)); }
    }
    if (P.rotation !== null && P.rotation !== undefined) {
      try { layer.rotate(Number(P.rotation), __anchor()); } catch (e4) { notes.push('旋转失败: ' + (e4.message || e4)); }
    }
    if (P.opacity !== null && P.opacity !== undefined) {
      try { layer.opacity = Number(P.opacity); } catch (e5) { notes.push('改不透明度失败: ' + (e5.message || e5)); }
    }
    if (P.visible !== null && P.visible !== undefined) {
      try { layer.visible = !!P.visible; } catch (e6) { notes.push('改可见性失败: ' + (e6.message || e6)); }
    }
    var opacity = 100;
    try { opacity = Math.round(Number(layer.opacity)); } catch (e7) {}
    __result = {
      layer: { id: __layerId(layer, ''), name: String(layer.name), bounds: __bounds(layer), opacity: opacity },
      document: __docInfo(doc),
      notes: notes
    };
  `,

  layerImages: `
    var doc = __findDoc(P.document);
    var items = P.layers || [];
    var images = [];
    var failed = [];
    if (P.documentName && doc.name !== P.documentName) throw new Error('文档已切换，请重新读取图层');
    var original = app.activeDocument;
    var working = null;
    try {
      var sourceLayers = __allLayers(doc);
      var sourceIndices = {};
      for (var j = 0; j < sourceLayers.length; j++) {
        sourceIndices['$' + __layerId(sourceLayers[j], '')] = j;
      }
      working = doc.duplicate('AccountHub layer previews');
      var workingLayers = __allLayers(working);
      for (var i = 0; i < items.length; i++) {
        var want = items[i];
        var layer = workingLayers[sourceIndices['$' + want.id]];
        if (!layer) { failed.push({ id: String(want.id), error: '图层不存在' }); continue; }
        var dup = null;
        try {
          app.activeDocument = working;
          __isolate(layer, workingLayers);
          // 导出的 PNG 必须正好覆盖它在文档里的位置：先按图层可视框裁剪副本，
          // 裁不了（空图层/越界）就退回整张画布，并把 placed 记成 [0,0,画布尺寸]。
          var placed = __bounds(layer);
          dup = working.duplicate('AccountHub layer image', true);
          var cropped = false;
          try {
            if (placed[2] - placed[0] >= 1 && placed[3] - placed[1] >= 1) {
              dup.crop([placed[0], placed[1], placed[2], placed[3]]);
              cropped = true;
            }
          } catch (eCrop) { cropped = false; }
          if (!cropped) {
            placed = [0, 0, Math.round(Number(dup.width.as('px'))), Math.round(Number(dup.height.as('px')))];
          }
          if (want.maxWidth && want.maxWidth > 0) {
            var dw = Number(dup.width.as('px'));
            if (dw > want.maxWidth) {
              try { dup.resizeImage(__unit(want.maxWidth)); } catch (eR) {}
            }
          }
          var f = new File(want.path);
          var saved = false;
          try {
            var pngOpts = new PNGSaveOptions();
            try { pngOpts.interlaced = false; } catch (eP) {}
            try { pngOpts.compression = 1; } catch (eCompression) {}
            dup.saveAs(f, pngOpts, true, Extension.LOWERCASE);
            saved = true;
          } catch (eS1) {
            try {
              var webOpts = new ExportOptionsSaveForWeb();
              webOpts.format = SaveDocumentType.PNG;
              webOpts.PNG8 = false;
              webOpts.transparency = true;
              dup.exportDocument(f, ExportType.SAVEFORWEB, webOpts);
              saved = true;
            } catch (eS2) { saved = false; }
          }
          if (!saved) { failed.push({ id: String(want.id), error: '导出图层 PNG 失败' }); }
          else {
            images.push({ id: String(want.id), name: String(layer.name), path: want.path, bounds: placed, cropped: cropped });
          }
        } catch (eAll) {
          failed.push({ id: String(want.id), error: String(eAll.message || eAll) });
        } finally {
          if (dup) { try { dup.close(SaveOptions.DONOTSAVECHANGES); } catch (eC) {} }
        }
      }
    } finally {
      if (working) { try { working.close(SaveOptions.DONOTSAVECHANGES); } catch (eC2) {} }
      try { app.activeDocument = original; } catch (eAct) {}
    }
    __result = { images: images, failed: failed };
  `,

  export: `
    var doc = __findDoc(P.document);
    var dup = doc.duplicate();
    var ext = 'png';
    if (P.format === 'jpeg' || P.format === 'jpg') ext = 'jpeg';
    if (P.width && Number(P.width) > 0) {
      var dw = Number(dup.width.as('px'));
      if (dw > Number(P.width)) {
        try { dup.resizeImage(__unit(Number(P.width))); } catch (e1) {}
      }
    }
    var file = new File(P.path);
    var ok = false;
    try {
      if (ext === 'jpeg') {
        try { dup.flatten(); } catch (eF) {}
        var jOpts = new JPEGSaveOptions();
        try { jOpts.quality = P.quality ? Number(P.quality) : 10; } catch (eQ) {}
        try { jOpts.embedColorProfile = true; } catch (eQ2) {}
        dup.saveAs(file, jOpts, true, Extension.LOWERCASE);
        ok = true;
      } else {
        var pOpts = new PNGSaveOptions();
        try { pOpts.interlaced = false; } catch (eP) {}
        dup.saveAs(file, pOpts, true, Extension.LOWERCASE);
        ok = true;
      }
    } catch (eSave) {
      try {
        var wOpts = new ExportOptionsSaveForWeb();
        wOpts.format = ext === 'jpeg' ? SaveDocumentType.JPEG : SaveDocumentType.PNG;
        if (ext === 'jpeg') wOpts.quality = P.quality ? Number(P.quality) * 10 : 90;
        else { wOpts.PNG8 = false; wOpts.transparency = true; }
        dup.exportDocument(file, ExportType.SAVEFORWEB, wOpts);
        ok = true;
      } catch (eWeb) { ok = false; }
    }
    var info = { width: 0, height: 0 };
    try { info.width = Math.round(Number(dup.width.as('px'))); info.height = Math.round(Number(dup.height.as('px'))); } catch (eI) {}
    try { dup.close(SaveOptions.DONOTSAVECHANGES); } catch (eC) { try { dup.close(); } catch (eC2) {} }
    if (!ok) throw new Error('导出失败：' + P.path);
    info.path = P.path;
    __result = info;
  `,

  save: `
    var doc = __findDoc(P.document);
    if (P.path) {
      doc.saveAs(new File(P.path), new PhotoshopSaveOptions(), false, Extension.LOWERCASE);
    } else {
      doc.save();
    }
    __result = { document: __docInfo(doc) };
  `,

  activate: `
    var doc = __findDoc(P.document);
    var hit = __resolve(doc, P.layer);
    if (!hit.layer) throw new Error('找不到图层：' + P.layer);
    doc.activeLayer = hit.layer;
    __result = { layer: { id: __layerId(hit.layer, ''), name: String(hit.layer.name), bounds: __bounds(hit.layer) } };
  `,

  // 生成一个演示模板：背景 + 主图（智能对象占位）+ 标题文字
  sample: `
    var width = P.width && P.width > 0 ? Number(P.width) : 1080;
    var height = P.height && P.height > 0 ? Number(P.height) : 1080;
    var doc = app.documents.add(width, height, 72, 'AccountHub 示例模板', NewDocumentMode.RGB, DocumentFill.WHITE);
    try { doc.colorProfileName = 'sRGB IEC61966-2.1'; } catch (e) {}
    var bgColor = P.background || 'F2F4F7';
    var bg = doc.artLayers.add();
    bg.name = '背景';
    doc.activeLayer = bg;
    doc.selection.selectAll();
    var solid = new SolidColor();
    var hex = String(bgColor).replace('#', '');
    try { solid.rgb.hexValue = hex; } catch (e) { solid.rgb.hexValue = 'F2F4F7'; }
    doc.selection.fill(solid);
    doc.selection.deselect();
    var notes = [];
    // 主图占位：有图片就 Place 进来当智能对象，没有就画一个浅灰占位块
    var mainBox = [Math.round(width * 0.12), Math.round(height * 0.1), Math.round(width * 0.88), Math.round(height * 0.66)];
    var mainLayer = null;
    if (P.imagePath) {
      var imgFile = new File(P.imagePath);
      if (imgFile.exists) {
        var pd = new ActionDescriptor();
        pd.putPath(charIDToTypeID('Null'), imgFile);
        try { pd.putEnumerated(charIDToTypeID('FtCs'), charIDToTypeID('QCSt'), charIDToTypeID('Qcsa')); } catch (e1) {}
        executeAction(charIDToTypeID('Plc '), pd, DialogModes.NO);
        mainLayer = doc.activeLayer;
        try { mainLayer.name = '主图'; } catch (e2) {}
        __fitTo(mainLayer, mainBox, 'cover', 'center');
      }
    }
    if (!mainLayer) {
      mainLayer = doc.artLayers.add();
      mainLayer.name = '主图';
      doc.activeLayer = mainLayer;
      doc.selection.select([[mainBox[0], mainBox[1]], [mainBox[0], mainBox[3]], [mainBox[2], mainBox[3]], [mainBox[2], mainBox[1]]]);
      var ph = new SolidColor();
      ph.rgb.hexValue = 'CBD5E1';
      doc.selection.fill(ph);
      doc.selection.deselect();
    }
    // 标题
    var title = P.title || '在这里替换图片并拖动';
    var text = doc.artLayers.add();
    text.kind = LayerKind.TEXT;
    text.name = '标题';
    var ti = text.textItem;
    ti.contents = title;
    try { ti.size = new UnitValue(64, 'pt'); } catch (e3) {}
    try {
      var tc = new SolidColor();
      tc.rgb.hexValue = '0F172A';
      ti.color = tc;
    } catch (e4) {}
    try { ti.position = [__unit(Math.round(width * 0.12)), __unit(Math.round(height * 0.78))]; } catch (e5) {}
    try { ti.justification = Justification.LEFT; } catch (e6) {}
    var out = P.path || '';
    if (out) {
      doc.saveAs(new File(out), new PhotoshopSaveOptions(), false, Extension.LOWERCASE);
    }
    __result = { document: __docInfo(doc), titleLayer: '标题', mainLayer: String(mainLayer.name), notes: notes };
  `,
};

/**
 * 把参数 JSON 化后内联进 JSX。这里必须用 JSON.stringify（不是 __json），
 * 因为参数是 Node 侧的对象；字符串里的引号/反斜杠由 JSON.stringify 处理。
 */
function inlineParams(params) {
  const json = JSON.stringify(params || {});
  // U+2028/U+2029 在老引擎里会被当成换行，转掉
  return json.replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

function build(op, params, outPath) {
  const body = OPS[op];
  if (!body) throw new Error('未知的 Photoshop 操作: ' + op);
  const prelude = PRELUDE.replace('__OUT_PATH__', String(outPath).replace(/\\/g, '\\\\'));
  return [
    '// account-hub photoshop bridge / op=' + op,
    prelude,
    'try {',
    '  var P = ' + inlineParams(params) + ';',
    '  (function () {',
    body,
    '  })();',
    '  __write({ ok: true, result: __result });',
    '} catch (__err) {',
    '  __write({ ok: false,',
    '    error: String(__err && __err.message ? __err.message : __err),',
    '    line: (__err && __err.line) ? __err.line : 0,',
    '    name: String(__err && __err.name ? __err.name : ""),',
    '    stack: String(__err && __err.toString ? __err.toString() : "") });',
    '} finally {',
    '  try { if (__oldUnits !== null) app.preferences.rulerUnits = __oldUnits; } catch (__e9) {}',
    '}',
  ].join('\n');
}

/** 只把生成结果写到文件，方便人工检查 / 单测 */
function writeFile(op, params, outPath) {
  const code = build(op, params, outPath.replace(/\.jsx$/, '.result.json'));
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, code, 'utf8');
  return outPath;
}

module.exports = { build, writeFile, OPS: Object.keys(OPS), PRELUDE };
