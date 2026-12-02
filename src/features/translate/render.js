// 译文渲染与还原：覆盖式替换、加载圈、「译」徽章、原样恢复，
// 以及与编排共享的已处理元素登记。从 translate.js 拆出。

import { allRoots, effectiveBackground, textBearingEl } from './collect.js';
import { readableColor, skeletonKey, stripTokenLiterals } from './lang.js';

export const pageState = { active: false, blocked: 0 };

export let processedEls = new WeakSet();

export let processedText = new WeakMap(); // el -> 已译原文的骨架键（内容变化检测）

// ---------- 语言判定（纯函数） ----------

export function fillWithTokens(container, translated, links) {
  container.textContent = '';
  const used = new Set();
  for (const part of String(translated).split(/(\[\[L\d+\]\])/)) {
    const m = part.match(/^\[\[L(\d+)\]\]$/);
    if (m) {
      const i = Number(m[1]);
      if (links[i] && !used.has(i)) { used.add(i); container.appendChild(links[i].cloneNode(true)); }
      else if (links[i]) container.appendChild(document.createTextNode(links[i].textContent || ''));
    } else if (part) container.appendChild(document.createTextNode(part));
  }
  links.forEach((a, i) => { if (!used.has(i)) container.append(' ', a.cloneNode(true)); });
}

// ---------- 翻译状态提示：加载圈 + 译文标识 ----------
// 等待中的单元在译文将出现的位置末尾挂一个小加载圈，译文落地后换成
// 浅色「译」标识。两者都自带样式（加载圈用 SVG 自带旋转动画），不往页面
// 注入样式表：shadow 树不吃 document 的样式表，注入的 <style> 还会破坏
// 「还原后与原页面逐字节一致」的保证。

// ---------- 翻译状态提示：加载圈 + 译文标识 ----------
// 等待中的单元在译文将出现的位置末尾挂一个小加载圈，译文落地后换成
// 浅色「译」标识。两者都自带样式（加载圈用 SVG 自带旋转动画），不往页面
// 注入样式表：shadow 树不吃 document 的样式表，注入的 <style> 还会破坏
// 「还原后与原页面逐字节一致」的保证。
const SVGNS = 'http://www.w3.org/2000/svg';

function makeSpinner() {
  const wrap = document.createElement('span');
  wrap.setAttribute('data-nexora-loading', '');
  wrap.setAttribute('aria-hidden', 'true');
  wrap.setAttribute('style', 'flex:none;align-self:flex-start'); // 同徽章：防 flex/grid 父级拉伸
  const svg = document.createElementNS(SVGNS, 'svg');
  svg.setAttribute('width', '12');
  svg.setAttribute('height', '12');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('style', 'display:inline-block;margin-left:6px;vertical-align:-1px');
  const g = document.createElementNS(SVGNS, 'g');
  const track = document.createElementNS(SVGNS, 'circle');
  track.setAttribute('cx', '12'); track.setAttribute('cy', '12'); track.setAttribute('r', '9');
  track.setAttribute('fill', 'none');
  track.setAttribute('stroke', 'rgba(127,127,127,.25)');
  track.setAttribute('stroke-width', '3');
  const arc = document.createElementNS(SVGNS, 'path');
  arc.setAttribute('d', 'M21 12a9 9 0 0 0-9-9');
  arc.setAttribute('fill', 'none');
  arc.setAttribute('stroke', 'rgba(127,127,127,.85)');
  arc.setAttribute('stroke-width', '3');
  arc.setAttribute('stroke-linecap', 'round');
  const anim = document.createElementNS(SVGNS, 'animateTransform');
  anim.setAttribute('attributeName', 'transform');
  anim.setAttribute('type', 'rotate');
  anim.setAttribute('from', '0 12 12');
  anim.setAttribute('to', '360 12 12');
  anim.setAttribute('dur', '0.7s');
  anim.setAttribute('repeatCount', 'indefinite');
  g.append(track, arc, anim);
  svg.appendChild(g);
  wrap.appendChild(svg);
  return wrap;
}

export function showLoading(unit) {
  const el = unit.el;
  try {
    if (unit._loading) return;
    const sp = makeSpinner();
    el.appendChild(sp);
    unit._loading = sp;
  } catch { /* ignore */ }
}

export function hideLoading(unit) {
  try { if (unit._loading) unit._loading.remove(); } catch { /* ignore */ }
  unit._loading = null;
}

function makeBadge() {
  const b = document.createElement('span');
  b.className = 'nexora-badge';
  b.setAttribute('data-nexora-badge', '');
  b.setAttribute('aria-hidden', 'true');
  // 尺寸写死且拒绝弹性拉伸：译文克隆会复制原文元素的 class，若原文是
  // flex/grid 容器，徽章作为子项会被默认的 stretch 拉成和多行文本一样
  // 高（Reddit 规则列表里忽方忽长即此故）。flex:none + align-self +
  // 固定高，保证任何版式里都是同一个大小。
  b.setAttribute('style', 'display:inline-block;flex:none;align-self:flex-start;height:15px;margin-left:6px;padding:0 4px;border-radius:4px;background:rgba(127,127,127,.13);color:rgba(127,127,127,.95);font-size:10px;line-height:15px;font-style:normal;font-weight:400;vertical-align:baseline;user-select:none;white-space:nowrap');
  b.textContent = '译';
  return b;
}

function scrubTokens(root) {
  // 兜底：无论译文走哪条路进 DOM，裸 [[L<n>]] 令牌绝不能被读者看到。
  try {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    for (const n of nodes) {
      if (n.nodeValue && n.nodeValue.includes('[[L')) n.nodeValue = stripTokenLiterals(n.nodeValue);
    }
  } catch { /* isolated */ }
}

export function renderBlockUnit(unit, translated) {
  const el = unit.el;
  processedEls.add(el);
  if (typeof unit.text === 'string') processedText.set(el, skeletonKey(unit.text));
  // 幂等：同一元素被两遍重复渲染（卡死遍迟到结果与补遍相撞）时，
  // 先摘掉旧克隆再放新的，页面上永远只有一个译文克隆。
  const prev = el.nextElementSibling;
  if (prev && prev.hasAttribute && prev.hasAttribute('data-nexora-tr')) prev.remove();
  // 覆盖：克隆顶替原文的位置、原文隐藏，布局里始终只有一个元素。
  const out = document.createElement(el.tagName);
  out.setAttribute('data-nexora-tr', '');
  // 全量拷原文属性：只拷 class 会丢 colspan/rowspan（表格列跨）、title、
  // aria-*/role 与站点靠属性选择器挂的样式；slot 也在其中（被 slot 分发
  // 的元素克隆不带 slot 就不会被投影显示，译文等于没出现）。跳过自有
  // 标记；style 单独合并（原文 inline + 下面的可读色覆盖）。
  if (el.attributes) {
    for (const attr of [...el.attributes]) {
      if (attr.name.startsWith('data-nexora-')) continue;
      if (attr.name === 'style' || attr.name === 'id') continue; // id 留原文唯一一份
      try { out.setAttribute(attr.name, attr.value); } catch { /* ignore */ }
    }
  }
  // id 不迁移：留在原文上。迁走后页面自己的脚本按 id 更新内容（如展开
  // 长帖）会写进克隆、原文指纹不变，增量遍永远不重翻——比锚点失效更伤。
  const origStyle = el.getAttribute && el.getAttribute('style');
  if (origStyle) out.setAttribute('style', origStyle);
  out.setAttribute('dir', 'auto');
  try {
    out.style.color = readableColor(getComputedStyle(textBearingEl(el)).color, effectiveBackground(el));
  } catch { /* inherit */ }
  fillWithTokens(out, translated, unit.links);
  scrubTokens(out);
  out.appendChild(makeBadge());
  el.after(out);
  el.setAttribute('data-nexora-orig', '');
  hideEl(el);
  return out;
}

const inlineOriginals = new WeakMap(); // el -> 替换前的 innerHTML（供还原）

// 隐藏原文前记下它本来的 inline display，还原时精确恢复；
// 本来没有的就整段摘掉 style 属性，不留 style="" 残迹。

// 隐藏原文前记下它本来的 inline display，还原时精确恢复；
// 本来没有的就整段摘掉 style 属性，不留 style="" 残迹。
const origDisplay = new WeakMap();

function hideEl(el) { if (!origDisplay.has(el)) origDisplay.set(el, el.style.display); el.style.display = 'none'; }

function unhideEl(el) {
  const prev = origDisplay.get(el);
  if (prev) el.style.display = prev; else el.style.removeProperty('display');
  if (el.style.length === 0) el.removeAttribute('style');
  origDisplay.delete(el);
}

/**
 * 行内单元在两种模式下都替换文本。旧版追加后缀产生过「Show more 显示更多」
 * 这种原文译文粘连。子元素（图标/徽标）保留：只改文本节点，译文落在第一个。
 */

/**
 * 行内单元在两种模式下都替换文本。旧版追加后缀产生过「Show more 显示更多」
 * 这种原文译文粘连。子元素（图标/徽标）保留：只改文本节点，译文落在第一个。
 */
export function renderInlineUnit(unit, translated) {
  const el = unit.el;
  processedEls.add(el);
  if (typeof unit.text === 'string') processedText.set(el, skeletonKey(unit.text));
  if (!inlineOriginals.has(el)) inlineOriginals.set(el, el.innerHTML);
  const plain = stripTokenLiterals(String(translated).replace(/\[\[L\d+\]\]/g, (tok) => {
    const link = unit.links[Number(tok.match(/\d+/)[0])];
    return link ? (link.textContent || '') : '';
  }));
  const texts = [];
  const walk = (n) => {
    for (const c of n.childNodes) {
      if (c.nodeType === 3) texts.push(c);
      else if (c.nodeType === 1 && String(c.tagName).toLowerCase() !== 'svg') walk(c);
    }
  };
  walk(el);
  if (texts.length) {
    texts[0].nodeValue = plain;
    for (let i = 1; i < texts.length; i += 1) texts[i].nodeValue = '';
  } else el.appendChild(document.createTextNode(plain));
  el.setAttribute('data-nexora-repl', '');
  return el;
}

export function hideBlockUnit(unit) {
  const el = unit.el;
  processedEls.add(el);
  if (typeof unit.text === 'string') processedText.set(el, skeletonKey(unit.text));
  el.setAttribute('data-nexora-blocked-orig', '');
  hideEl(el);
  const ph = document.createElement('div');
  ph.setAttribute('data-nexora-blocked', '');
  ph.style.cssText = 'opacity:.55;font-size:.85em;padding:2px 0;cursor:pointer';
  ph.textContent = '已按你的设置隐藏一条谩骂内容，点这里显示';
  ph.addEventListener('click', () => {
    unhideEl(el);
    el.removeAttribute('data-nexora-blocked-orig');
    ph.remove();
  });
  el.after(ph);
  pageState.blocked += 1;
}

export function getTranslateStats() { return { blocked: pageState.blocked, active: pageState.active }; }

/** 摘掉单个元素的译文（内容变化重翻时用）：覆盖克隆、行内替换各还原一遍。 */

/** 摘掉单个元素的译文（内容变化重翻时用）：覆盖克隆、行内替换各还原一遍。 */
export function restoreUnitEl(el) {
  try {
    const nx = el.nextElementSibling;
    if (nx && nx.hasAttribute && nx.hasAttribute('data-nexora-tr')) nx.remove();
    if (el.hasAttribute('data-nexora-orig')) { unhideEl(el); el.removeAttribute('data-nexora-orig'); }
    if (el.hasAttribute('data-nexora-repl')) {
      const orig = inlineOriginals.get(el);
      if (orig !== undefined) el.innerHTML = orig;
      el.removeAttribute('data-nexora-repl');
    }
  } catch { /* ignore */ }
}

export function restorePage(doc = (typeof document !== 'undefined' ? document : null)) {
  if (!doc) return { restored: 0 };
  let n = 0;
  for (const root of allRoots(doc)) {
    root.querySelectorAll('[data-nexora-tr]').forEach((el) => { el.remove(); n += 1; });
    root.querySelectorAll('[data-nexora-repl]').forEach((el) => {
      const orig = inlineOriginals.get(el);
      if (orig !== undefined) { el.innerHTML = orig; n += 1; }
      el.removeAttribute('data-nexora-repl');
    });
    root.querySelectorAll('[data-nexora-orig], [data-nexora-blocked-orig]').forEach((el) => {
      unhideEl(el);
      el.removeAttribute('data-nexora-orig');
      el.removeAttribute('data-nexora-blocked-orig');
    });
    root.querySelectorAll('[data-nexora-blocked]').forEach((el) => { el.remove(); n += 1; });
    root.querySelectorAll('[data-nexora-loading]').forEach((el) => { el.remove(); });
  }
  processedEls = new WeakSet();
  processedText = new WeakMap();
  pageState.active = false;
  pageState.blocked = 0;
  return { restored: n };
}

// ---------- 主流程 ----------

// 翻译运行串行化：本站自动翻译的首遍与手动开关、观察器的增量遍可能
// 在同一页上重叠发起；并发的两遍会在彼此渲染前收集到同一批单元，
// 各自渲染一份，译文成双。排队执行，后到的一遍只补没翻过的元素。
