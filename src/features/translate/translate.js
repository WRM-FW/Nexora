// 网页翻译引擎。架构改编自 flip-for-x（MIT，alchaincyf/flip-for-x；见 docs/LICENSE_AUDIT.md）：
//  - 以块级单元（段落/帖子/标题/列表项/叶子块）为翻译单位，不碰散落的行内文本节点；
//  - 链接/@提及/#话题以 [[L<n>]] 令牌往返，渲染时还原为真实克隆链接；
//  - 单元逐个做语言判定，@@ 协议批量请求，按文本骨架缓存；
//  - 渲染克隆原元素：译文克隆接管原文的位置、原文隐藏（覆盖式，唯一的
//    显示方式）；页面自身布局从不被从内部修改。
// 链接/按钮/导航里的短串是唯一例外（行内单元）：原地替换文本，绝不追加。

import { usableProviders, translateBatchWithFailover, languageName } from './providers.js';
import { convertScript } from './zhconvert.js';
import { isGitHubHost, lookupSiteGlossary } from './glossary.js';
import { googleTranslateUnit } from './google.js';

/** 'google'（免费无 Key，默认）| 'ai'（用户配的供应商链）。 */
export function effectiveEngine(settings) {
  const cfg = (settings && settings.translate) || {};
  if (cfg.engine === 'google' || cfg.engine === 'ai') return cfg.engine;
  return usableProviders(settings).length ? 'ai' : 'google';
}

export const SKIP_TAGS = new Set(['CODE', 'PRE', 'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA', 'INPUT']);
const BLOCK_SELECTOR = [
  'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'td', 'th', 'blockquote', 'figcaption',
  '[data-testid="tweetText"]', '[data-testid="twitter-article-title"]',
].join(',');
const MAX_UNITS = 120;
const BATCH_CHARS = 2500;
const BATCH_UNITS = 10;

const pageState = { active: false, blocked: 0 };
const cache = new Map(); // 骨架键 -> 译文

// 跨页面持久缓存：同一文本在新页面里不用再发请求——侧边栏/导航这类
// 全站不变的界面文本，用户每开一个新页面都要等它们重翻一遍（实报）。
// 键已含引擎/目标语言/简繁/屏蔽位，设置变了不会串味。写入节流合并，
// 容量与内存缓存同一上限（2000 条 FIFO）。
const TX_STORE_KEY = 'nexoraTxCacheV1';
let txPersistTimer = null;
function persistTxCache() {
  if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) return;
  if (txPersistTimer) return;
  txPersistTimer = setTimeout(() => {
    txPersistTimer = null;
    try { chrome.storage.local.set({ [TX_STORE_KEY]: [...cache.entries()] }); } catch { /* 存储失败不影响翻译 */ }
  }, 1500);
}
export async function hydrateTxCache() {
  if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) return 0;
  try {
    const got = await chrome.storage.local.get(TX_STORE_KEY);
    const entries = got && got[TX_STORE_KEY];
    if (Array.isArray(entries)) {
      for (const pair of entries) {
        if (Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string' && !cache.has(pair[0])) cache.set(pair[0], pair[1]);
      }
    }
  } catch { /* 读不到就当空缓存 */ }
  return cache.size;
}
const pieceCache = new Map(); // Google 引擎：同页重复的文本片段
let processedEls = new WeakSet();
let processedText = new WeakMap(); // el -> 已译原文的骨架键（内容变化检测）

// ---------- 语言判定（纯函数） ----------

const HAN = /[\u3400-\u9fff\uf900-\ufaff]/g;
const KANA = /[\u3040-\u30ff]/g;
const HANGUL = /[\uac00-\ud7af]/g;
const WORD = /[A-Za-z]{2,}/g;
const count = (s, re) => (String(s).match(re) || []).length;

export function scriptStats(text) {
  const t = String(text || '').replace(/\[\[L\d+\]\]/g, ' ').replace(/https?:\/\/\S+/g, ' ');
  return { han: count(t, HAN), kana: count(t, KANA), hangul: count(t, HANGUL), words: count(t, WORD) };
}

const LANG_FAMILY = { 'zh-CN': 'zh', zh: 'zh', en: 'en', ja: 'ja', ko: 'ko' };

/** 单元的语言族：'zh' | 'ja' | 'ko' | 'en' | ''（太短/未知）。
 * 文本自身的字形证据优先：lang 属性（含从 <html> 继承的界面语言）只在
 * 证据不足时当裁判。旧实现让属性直接定性——Reddit 界面语言是中文时
 * <html lang="zh-CN">，英文帖子全被判成「已是中文」而跳过，整站翻不了。 */
export function detectUnitLang(text, langAttr = '', opts = {}) {
  const s = scriptStats(text);
  if (s.kana >= 2 && s.kana >= s.han * 0.15) return 'ja';
  if (s.hangul >= 2 && s.han < 2) return 'ko';
  const lang = String(langAttr || '').toLowerCase();
  if (s.han >= 1 && s.han * 2 >= s.words) {
    // 汉字主导（含「用 Java / Python」这类中文里夹少量英文专业词）：
    // 纯汉字串在中文与日文间无法靠字形区分，听 lang 属性的。
    return lang.startsWith('ja') ? 'ja' : 'zh';
  }
  // 拉丁词主导且汉字不成规模：就是西文，属性无权翻案。
  if (s.words >= 2 && s.words > s.han * 2) return 'en';
  // 拆解补位时才启用的宽松档：单个长拉丁词（Congratulations! 这类
  // 短评论）字形已足够定性，不让界面语言的 lang 属性把它判成中文。
  // 只在拆解路径开——整页路径里孤零零一个英文词多半是界面词
  // （Shorts/Home 之类中文界面也保留英文），不许乱翻。
  if (opts && opts.shortLatinWord && s.words === 1 && s.han === 0 && s.kana === 0 && s.hangul === 0) {
    const cleaned = String(text || '').replace(/\[\[L\d+\]\]/g, ' ').replace(/https?:\/\/\S+/g, ' ');
    const longest = Math.max(0, ...(cleaned.match(/[A-Za-z]+/g) || []).map((w) => w.length));
    if (longest >= 8 || (/[!?]$/.test(cleaned.trim()) && longest >= 5)) return 'en';
  }
  // 证据不足（极短或混合）：lang 属性当裁判。
  if (lang.startsWith('zh')) return 'zh';
  if (lang.startsWith('ja')) return 'ja';
  if (lang.startsWith('ko')) return 'ko';
  if (lang.startsWith('en')) return 'en';
  if (s.han >= 2) return 'zh';
  if (s.words >= 2) return 'en';
  return '';
}

/**
 * 非语言文本：用户名/句柄、相对时间戳、纯数字符号——它们不是任何语言，
 * 送去翻译纯属浪费额度还会破坏可读性（alice_dev、2h、1h 被列表拆解成
 * 独立单元后，因继承 <html lang> 落入兜底分支被误判语种、整串送译）。
 * 方向判定之前先拦下，与 lang 属性无关。
 */
export function isNonLinguistic(text) {
  const t = String(text || '').replace(/\[\[L\d+\]\]/g, ' ').trim();
  if (!t) return true;
  if (!/[\p{L}]/u.test(t)) return true; // 无字母：纯数字/符号
  if (/^\d+\s*(s|sec|secs|m|min|mins|h|hr|hrs|d|w|秒|分|分钟|小时|小時|天|周|週|月|年)(前|ago)?$/i.test(t)) return true;
  if (/^\d+\s*(days?|weeks?|months?|years?)\s+ago$/i.test(t)) return true;
  if (/^@[\p{L}\p{N}_.-]+$/u.test(t)) return true; // @句柄
  if (!/\s/.test(t) && /^[\p{L}\p{N}.-]*_[\p{L}\p{N}_.-]*$/u.test(t)) return true; // alice_dev 这类下划线标识
  if (!/\s/.test(t) && /^[a-z0-9]+(-[a-z0-9]+)+$/i.test(t)) return true; // sd-net-studio 这类连字符仓库/标识名
  if (!/\s/.test(t) && /^[a-z0-9._-]+\/[a-z0-9._-]+$/i.test(t)) return true; // owner/repo 仓库路径
  return false;
}

/**
 * 逐单元方向判定（flip-for-x 的双向开关）：外文单元在 toTarget 开时翻成
 * 目标语言；已是目标语言的单元在 fromTarget 开时翻成第二语言（英文，
 * 目标是英文时则为中文）。返回 { code, name }，不翻则 null。
 */
export function unitTargetFor(text, langAttr, cfg = {}, opts = {}) {
  if (isNonLinguistic(text)) return null;
  const targetCode = cfg.targetLang || 'zh-CN';
  const targetFam = LANG_FAMILY[targetCode] || 'zh';
  const lang = detectUnitLang(text, langAttr, opts);
  if (!lang) return null;
  const dirs = cfg.directions || {};
  const secondaryCode = targetCode === 'en' ? 'zh-CN' : 'en';
  if (lang === targetFam) {
    return dirs.fromTarget ? { code: secondaryCode, name: languageName(secondaryCode) } : null;
  }
  return dirs.toTarget !== false ? { code: targetCode, name: languageName(targetCode) } : null;
}

/** 缓存键：文本骨架，对链接/提及/空白不敏感。 */
export function skeletonKey(text) {
  return String(text || '')
    .replace(/\[\[L\d+\]\]/g, '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/[@#$][\w\u4e00-\u9fff]+/g, '')
    .replace(/[\s\u200b\ufe0f]+/g, '');
}

// ---------- 译文后处理（纯函数） ----------

const SENTENCE_END = new Set(['.', '!', '?', '。', '！', '？', '…']);
const TRAILING_CLOSERS = /[\s」』"'“”‘’）)】》>]+$/u;

function finalPunctOf(s) {
  const ch = String(s || '').replace(TRAILING_CLOSERS, '').slice(-1);
  return SENTENCE_END.has(ch) ? ch : '';
}

/**
 * 模型批量模式下常丢单元的句末标点（原文有句号、译文戛然而止）。
 * 确定性补回：原文以句子收尾而译文没有时，补目标语言的对应标点。
 */
export function ensureFinalPunctuation(source, translated, targetLang = 'zh-CN') {
  const srcP = finalPunctOf(source);
  if (!srcP || finalPunctOf(translated)) return translated;
  const latinStyle = targetLang === 'en' || targetLang === 'ko';
  const map = latinStyle
    ? { '。': '.', '！': '!', '？': '?', '…': '...' }
    : { '.': '。', '!': '！', '?': '？', '…': '……' };
  return String(translated).replace(/\s+$/, '') + (map[srcP] || srcP);
}

export function stripTokenLiterals(text) {
  return String(text || '').replace(/\[\[L\d+\]\]/g, '');
}

/** 丢弃指向不存在的链接的令牌（模型臆造或过期）。 */
export function dropStrayTokens(text, linkCount) {
  return String(text || '').replace(/\[\[L(\d+)\]\]/g, (m, i) => (Number(i) < linkCount ? m : ''));
}

// ---------- 译文颜色（纯函数 + DOM 采样） ----------

export function parseColor(str) {
  const m = String(str || '').match(/rgba?\(([^)]+)\)/);
  if (!m) return null;
  const parts = m[1].split(',').map((s) => parseFloat(s));
  if (parts.length < 3 || parts.some((n) => Number.isNaN(n))) return null;
  return [parts[0], parts[1], parts[2], parts.length > 3 ? parts[3] : 1];
}

function relLuminance([r, g, b]) {
  const f = (v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

export function contrastRatio(fgStr, bgStr) {
  const fg = parseColor(fgStr); const bg = parseColor(bgStr);
  if (!fg || !bg) return 21;
  const l1 = relLuminance(fg); const l2 = relLuminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

/** fg 对 bg 可读就保留，否则换成必可读的近黑/近白——译文永不融进背景。 */
export function readableColor(fgStr, bgStr) {
  if (contrastRatio(fgStr, bgStr) >= 2.6) return fgStr;
  const bg = parseColor(bgStr);
  return bg && relLuminance(bg) < 0.35 ? 'rgb(233, 235, 238)' : 'rgb(17, 20, 24)';
}

/** el 内第一个直接持有可见文本的元素。 */
function textBearingEl(el) {
  if (!el) return null;
  for (const c of el.childNodes) if (c.nodeType === 3 && c.nodeValue.trim()) return el;
  for (const c of el.children) {
    const hit = textBearingEl(c);
    if (hit) return hit;
  }
  return el;
}

/** el 的有效背景：从 el 起逐层向上做 alpha 合成，直到不透明为止。
 * 旧实现把「第一个 alpha>0 的背景」当底色：深色页面上常有半透明白色
 * 悬浮层（rgba(255,255,255,.03) 之类），被误判成白底 → 译文被改成深色
 * → 在真正的黑底上融进背景（X 深色模式实报，此前修过又复发即此故）。
 * 现在半透明层只按其 alpha 与下层合成，合不透就压到白色画布上。 */
export function effectiveBackground(el) {
  let acc = null; // 已合成的上层 [r,g,b,a]
  for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
    let parsed = null;
    try { parsed = parseColor(getComputedStyle(n).backgroundColor); } catch { /* 继续向上 */ }
    if (!parsed || parsed[3] <= 0) continue;
    if (!acc) acc = parsed;
    else {
      const topA = acc[3];
      const botA = parsed[3] * (1 - topA);
      const a = topA + botA;
      if (a <= 0) continue;
      acc = [0, 1, 2].map((i) => (acc[i] * topA + parsed[i] * botA) / a).concat([a]);
    }
    if (acc[3] >= 0.98) break;
  }
  if (!acc) return 'rgb(255, 255, 255)';
  if (acc[3] < 1) {
    const a = acc[3];
    acc = [0, 1, 2].map((i) => acc[i] * a + 255 * (1 - a)).concat([1]);
  }
  return `rgb(${Math.round(acc[0])}, ${Math.round(acc[1])}, ${Math.round(acc[2])})`;
}

// ---------- 单元收集 ----------

/**
 * 屏幕阅读器专用/不可见元素（display:none、visibility:hidden、经典 1px
 * clip 模式——X 用它藏无障碍标签副本）：文本与可见内容镜像，进翻译管线
 * 必然产生重复乱码，绝不收集、抽取或渲染。
 */
export function isVisuallyHidden(el) {
  try {
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') return true;
    if (cs.position === 'absolute'
      && (String(cs.clip || '').replace(/\s/g, '').includes('rect(1px,1px,1px,1px)')
        || String(cs.clipPath || '').replace(/\s/g, '').includes('inset(50%)'))) return true;
  } catch { /* ignore */ }
  return false;
}

function isExcluded(el) {
  if (!el || !el.tagName) return true;
  if (SKIP_TAGS.has(el.tagName)) return true;
  // 被我们自己隐藏的原文（覆盖克隆/谩骂隐藏）不算不可见：增量遍要能
  // 重新收集它、比对内容指纹，内容变了（帖子展开）才重翻。
  if (isVisuallyHidden(el) && !el.hasAttribute('data-nexora-orig') && !el.hasAttribute('data-nexora-blocked-orig')) return true;
  if (el.closest('[data-nexora-tr], [data-nexora-inline], [data-nexora-repl], [data-nexora-loading], [contenteditable="true"], script, style, noscript')) return true;
  // 后代里已有译文克隆/行内替换的元素本身也不再作单元：增量遍把外层 <a>
  // 当新单元时，它快照到的已是译文，还原时会把译文当原文写回（残留）。
  if (el.querySelector && el.querySelector('[data-nexora-repl], [data-nexora-tr]')) return true;
  // 无障碍专用子树镜像可见文本，翻译它们只会重复内容。
  if (el.closest('[aria-hidden="true"], [hidden]')) return true;
  const host = (typeof location !== 'undefined' && location.hostname) || '';
  if (isGitHubHost(host)) {
    // GitHub 用户名、组织名、仓库名默认不翻译（如 JOSNIPER、Oneread、sd-net-studio）
    if (el.closest('.vcard-names, .p-name, .p-nickname, [itemprop="name"], [itemprop="additionalName"], [data-hovercard-type="user"], [data-hovercard-type="organization"], [data-hovercard-type="repository"], .repo, .author, [data-testid="listitem-title-link"]')) {
      return true;
    }
  }
  const cls = typeof el.className === 'string' ? el.className : '';
  return /\b(sr-only|visually-?hidden|a11y-hidden|screen-reader)\b/i.test(cls);
}

function hasBlockChild(el) {
  for (const c of el.children) {
    try {
      const d = getComputedStyle(c).display;
      if (d === 'block' || d === 'flex' || d === 'grid' || d === 'list-item' || d === 'table' || d === 'table-row') return true;
    } catch { /* ignore */ }
  }
  return false;
}

/** document + 每个 open shadow root（递归）。Reddit 等 Web Components
 * 站点的正文住在 shadow 树里，只查 document 永远翻不到（用户实报）；
 * closed shadowRoot 为 null，是平台硬限制，沉浸式翻译同样不支持。 */
export function allRoots(doc = document) {
  const roots = [doc];
  const walk = (root) => {
    root.querySelectorAll('*').forEach((el) => {
      if (el.shadowRoot) { roots.push(el.shadowRoot); walk(el.shadowRoot); }
    });
  };
  walk(doc);
  return roots;
}

/**
 * 收集单元：tier 'block' 块元素与叶子块；tier 'inline' 链接/按钮/标签内的短串。
 * 单元绝不嵌套——嵌套意味着同一文本被翻两遍、渲染两遍（X 侧边栏乱码的根源），最小单元胜出。
 */
function collectFromRoot(root, units, seen) {
  const nested = (el) => {
    for (let p = el.parentElement; p; p = p.parentElement) if (seen.has(p)) return true;
    for (const s of seen) if (s !== el && el.contains(s)) return true;
    return false;
  };
  const push = (el, tier) => {
    if (seen.has(el) || isExcluded(el) || nested(el)) return;
    seen.add(el);
    units.push({ el, tier });
  };
  // 标题式链接：链接只裹着一个标题、别无其他文字（Reddit/HN/新闻卡的
  // 标题都是这种形态）。这种标题是正文不是导航，块通道照常收；
  // 链接里还混着别的文字时维持跳过，避免把导航/按钮当正文。
  const isWrappedTitle = (el, host) => {
    if (!/^H[1-6]$/.test(el.tagName)) return false;
    if (host.tagName !== 'A' && host.getAttribute('role') !== 'link') return false;
    const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
    return norm(host.textContent) === norm(el.textContent);
  };
  // 标题本体在链接里的放宽判定（BBC 卡片实测结构：h3 > a > span >
  // p.PromoHeadline——标题 p 被交互宿主守卫误杀、h3 又因「外层让内层」
  // 把位置让给它，结果整排头条全漏）。满足其一即按标题收：
  // ①链接身处标题元素（h1–h6）之内——导航链接不会长在标题里；
  // ②块文本占链接全部文本八成以上——链接只裹着它加图标/徽章/时长。
  const isHeadlineInLink = (el, host) => {
    if (host.closest('h1, h2, h3, h4, h5, h6')) return true;
    const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
    const hostText = norm(host.textContent);
    if (!hostText) return false;
    return norm(el.textContent).length / hostText.length >= 0.8;
  };
  // 卡片链接：链接里住着标题（h1–h6）时，整条链接是内容卡片而非导航
  // （bbc.com 实测：a 包住整个文本区，h2 标题与摘要 p 都在链接里——
  // 标题占链接文本不到八成、链接也不在标题内，前两条判定都救不了）。
  // 标题本体、以及同卡片里的块元素（摘要）都按正文收。
  const isCardLink = (el, host) => {
    if (host.tagName !== 'A' && host.getAttribute('role') !== 'link') return false;
    if (/^H[1-6]$/.test(el.tagName)) {
      // 标题本体被收的前提是链接里还有块级正文（摘要 p 等）——真是
      // 内容卡片；只有标题+行内计数（如「标题 + 12 comments」）的
      // 混合链接按导航处理，不收（既有回归用例的口径）。
      return Boolean(host.querySelector('p, li, ul, ol, blockquote, figure, figcaption, table'));
    }
    return Boolean(host.querySelector('h1, h2, h3, h4, h5, h6'));
  };
  root.querySelectorAll(BLOCK_SELECTOR).forEach((el) => {
    const host = el.closest('a, button, [role="button"], [role="link"]');
    // 带显式正文标记的元素（X 的 tweetText）即使嵌在可点击的引用卡
    // （div[role=link]）里也是正文，不能被交互宿主守卫误杀——引用推文
    // 整段不译就是这么来的。语义标签仍受守卫（标题走 isWrappedTitle）。
    const explicitContent = el.matches('[data-testid="tweetText"], [data-testid="twitter-article-title"]');
    if (host && !explicitContent && !isWrappedTitle(el, host) && !isHeadlineInLink(el, host) && !isCardLink(el, host)) return;
    if (el.querySelector(BLOCK_SELECTOR)) return; // 外层胜出
    push(el, 'block');
  });
  // 叶子块：只有行内内容的 div/span（X 趋势行、卡片、无语义段落的站点），
  // 以及自带文本的自定义元素——YouTube 评论正文就是
  // <yt-formatted-string> 里的直属文本，它外面的 div 没有直属文本节点，
  // 只查 div/span 会把整片评论区漏掉（用户实报 1.9 万条评论全不译）。
  // 带 shadowRoot 的宿主跳过：其内容在 shadow 树里单独收集。
  const leafCandidates = new Set(root.querySelectorAll('div, span'));
  root.querySelectorAll('*').forEach((el) => { if (el.tagName.includes('-')) leafCandidates.add(el); });
  leafCandidates.forEach((el) => {
    if (seen.has(el) || isExcluded(el)) return;
    if (el.shadowRoot) return;
    // 自定义元素是某个 <a> 的全部内容时让路给链接通道：标题链接要以
    // 链接本体为行内单元（保住链接语义），不能让内层元素抢走。
    if (el.tagName.includes('-')) {
      const host = el.closest('a');
      const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
      if (host && norm(host.textContent) === norm(el.textContent)) return;
    }
    // 块祖先在本作用域内才让路：整页收集时块里的 span 是块的一部分；
    // 但作用域本身就是那个被拒的块时（见 collectUnitsIn），它内部的
    // span 正是来补位的，不能再让路给它。例外：块祖先是 <li> 且叶子
    // 身处链接/按钮里时（BBC「最热榜」li > button > span 标题）——这种
    // li 含块子元素、永远成不了单元也不会被拆解，叶子再让路就整条漏掉；
    // 放行后走下面的交互容器行内层，不克隆、不动布局。
    const blockAnc = el.closest(BLOCK_SELECTOR);
    if (blockAnc && blockAnc !== root && root.contains(blockAnc)) {
      const inInteractive = el.closest('a, button, [role="button"], [role="link"]');
      if (!(blockAnc.tagName === 'LI' && inInteractive)) return;
    }
    if (el.children.length && hasBlockChild(el)) return;
    const text = (el.textContent || '').trim();
    if (text.length < 2 || text.length > 500) return;
    if (![...el.childNodes].some((n) => n.nodeType === 3 && n.nodeValue.trim())) return;
    // 交互容器（X 到处用 div[role=button]）走行内层：替换文本，绝不克隆到下方。
    if (el.closest('a, button, [role="button"], [role="link"]')) { push(el, 'inline'); return; }
    // 短小的行内盒（徽章、标签、计数丸）：克隆顶替会把丸撑大、看着
    // 像粘连；按行内层就地替换，和按钮标签一致。长文本不走这条。
    if (text.length <= 40) {
      try {
        const d = getComputedStyle(el).display;
        if (d === 'inline' || d === 'inline-block' || d === 'inline-flex') { push(el, 'inline'); return; }
      } catch { /* ignore */ }
    }
    push(el, 'block');
  });
  // 纯文本标题链接：<a> 里只有文字（或行内格式元素）、没有标题子元素时，
  // 链接本体走行内层就地换字（Reddit 信息流第二种标题形态）。已落在
  // 块单元里的链接是令牌、不在此列（nested 拦截）；含块子元素的链接
  // 已由块通道处理，这里跳过避免重复。
  root.querySelectorAll('a').forEach((el) => {
    if (seen.has(el) || isExcluded(el) || nested(el)) return;
    if (el.querySelector(BLOCK_SELECTOR)) return;
    // 子元素只能是行内性质的：行内格式元素与站点自定义文本元素（如
    // YouTube 的 yt-formatted-string）放行，块级子元素一律拒绝。
    if ([...el.children].some((c) => /^(DIV|P|UL|OL|LI|TABLE|SECTION|ARTICLE|FIGURE|HEADER|FOOTER|NAV|FORM)$/.test(c.tagName))) return;
    const text = (el.textContent || '').trim();
    if (text.length < 4 || text.length > 300) return;
    push(el, 'inline');
  });
}

export function collectUnits(doc = document) {
  const units = [];
  const seen = new Set();
  for (const root of allRoots(doc)) collectFromRoot(root, units, seen);
  return units;
}

/**
 * 只收集某个元素内部的单元（不含它自己）。容器单元被语言门整体拒绝时
 * 用它拆解补位：Instagram 评论是 <li>，整条抽取后混着中文界面字
 * （赞/回复/周），语言判定判成「已是中文」整条跳过，里面的英文评论
 * 也跟着遭殃——拆到叶子各自判定，外文的翻、中文的留。
 */
export function collectUnitsIn(el) {
  const units = [];
  if (el && el.querySelectorAll) collectFromRoot(el, units, new Set());
  return units;
}

/** 抽取单元文本，链接与行内 code 以 [[L<n>]] 令牌表示。 */
export function extractUnit(el) {
  const links = [];
  let s = '';
  const walk = (n) => {
    for (const c of n.childNodes) {
      if (c.nodeType === 3) s += c.nodeValue;
      else if (c.nodeType === 1) {
        if (c.hasAttribute && (c.hasAttribute('data-nexora-tr') || c.hasAttribute('data-nexora-inline'))) continue;
        if (c.getAttribute && c.getAttribute('aria-hidden') === 'true') continue;
        if (isVisuallyHidden(c)) continue;
        if (c.tagName === 'A' || c.tagName === 'CODE') { s += `[[L${links.length}]]`; links.push(c); }
        else if (c.tagName === 'IMG') s += c.alt || '';
        else if (c.tagName === 'BR') s += '\n';
        else walk(c);
      }
    }
  };
  walk(el);
  return { text: s.replace(/\s+\n/g, '\n').trim(), links };
}

// ---------- 渲染 ----------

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

function hideBlockUnit(unit) {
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
function restoreUnitEl(el) {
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
let runChain = Promise.resolve();
export function translatePage(settings, doc = (typeof document !== 'undefined' ? document : null), opts = {}) {
  const run = runChain.then(() => translatePageInner(settings, doc, opts));
  runChain = run.catch(() => {});
  return run;
}

async function translatePageInner(settings, doc = (typeof document !== 'undefined' ? document : null), opts = {}) {
  const engine = effectiveEngine(settings);
  // 自动翻译的遍在排队/执行期间被关掉：整遍作废。关晚于开的竞态里，
  // 这一遍若照常跑完，用户点完关、页面刚还原，译文又会被刷回来。
  const epochAtStart = autoEpoch;
  if (opts && opts.autoPass && !autoState.on) {
    return { translated: 0, total: 0, engine, blocked: pageState.blocked, capped: false };
  }
  if (engine === 'ai' && !usableProviders(settings).length) {
    throw new Error('还没配 AI 翻译服务：先去设置页添加，或者在面板的「翻译服务」里切到 Google 免费引擎。');
  }
  if (!doc) throw new Error('translatePage requires a browser document');
  const incremental = Boolean(opts && opts.incremental);
  if (!incremental && pageState.active) restorePage(doc); // 绝不叠加翻译
  const cfg = settings.translate || {};

  const rawUnits = collectUnits(doc);
  const work = [];
  const readmeCache = new WeakMap();
  const isChineseReadme = (el) => {
    const box = el && el.closest ? el.closest('.markdown-body, article') : null;
    if (!box) return false;
    if (readmeCache.has(box)) return readmeCache.get(box);
    const st = scriptStats(box.textContent || '');
    const res = st.han >= 40 && st.han > st.words * 2;
    readmeCache.set(box, res);
    return res;
  };
  const consider = (rawUnit, allowDecompose) => {
    if (work.length >= MAX_UNITS) return;
    // 列表项先拆：评论条/规则条这类 <li> 是「用户名＋正文＋元数据」的
    // 拼盘，整体翻会把元数据（赞/回复/时间）卷进译文、版式也被压平；
    // 拆到内部单元各自翻，版式与界面字都保得住。内部没有任何可收集
    // 单元时（纯文本 li）照旧走整体路径。
    if (allowDecompose && rawUnit.tier === 'block' && rawUnit.el.tagName === 'LI') {
      const subs = collectUnitsIn(rawUnit.el);
      if (subs.length) { for (const sub of subs) consider(sub, false); return; }
    }
    const extracted = extractUnit(rawUnit.el);
    let u = rawUnit;
    let text = dropStrayTokens(extracted.text, extracted.links.length);
    let unitLinks = extracted.links;
    // 独占链接的单元（YouTube 标题是 h3 里只裹一个 <a>、新闻卡片标题
    // 同理）：抽取后正文只剩一个 [[L0]] 令牌，语言判定无字可判、必然
    // 被跳过——这类标题在任何语言界面下都翻不了。改法：把链接本体
    // 降为行内单元、直接翻它的标签文字，链接与点击都原样保留。
    if (unitLinks.length === 1 && unitLinks[0].tagName === 'A' && !skeletonKey(text)) {
      const label = (unitLinks[0].textContent || '').replace(/\s+/g, ' ').trim();
      if (label.length >= 4) {
        u = { el: unitLinks[0], tier: 'inline' };
        text = label;
        unitLinks = [];
      }
    }
    if (incremental && processedEls.has(u.el)) {
      // 行内单元的内容就是译文自身，不做变化检测。
      if (u.tier === 'inline') return;
      // 块单元内容变了（帖子展开、就地编辑）：摘掉旧译文，按新内容重翻。
      if (!text || processedText.get(u.el) === skeletonKey(text)) return;
      restoreUnitEl(u.el);
      processedEls.delete(u.el);
    }
    if (!text || text.length < 2) return;
    if (String((cfg && cfg.targetLang) || 'zh-CN').startsWith('zh') && isChineseReadme(u.el)) {
      const st = scriptStats(text);
      // 大片中文 README 里偶尔出现的纯英文短词（如 Java / Python / Spring Boot）直接跳过不翻
      if (st.han === 0 && st.words <= 3) return;
    }
    const langAttr = (u.el.getAttribute('lang') || (u.el.closest('[lang]') || {}).lang || '');
    // 拆解出来的叶子开短词宽松档（单个长拉丁词也判外文），整页路径不开；
    // 链接本体不开——用户名就是单个长拉丁词，会被误判成外文评论。
    const tgt = unitTargetFor(text, langAttr, cfg, !allowDecompose && u.el.tagName !== 'A' ? { shortLatinWord: true } : undefined);
    if (!tgt) {
      // 容器被整体拒绝，多半是多语言混排（评论条里混着界面语言）：
      // 拆到内部叶子各自再判一次，只翻外文的部分，界面字原样留着。
      if (allowDecompose && u.tier === 'block') {
        for (const sub of collectUnitsIn(u.el)) consider(sub, false);
      }
      return;
    }
    // 缓存键必须包含所有会影响译文的设置：引擎、简繁、谩骂屏蔽——漏了任何
    // 一个，用户切换设置后重译都会命中旧缓存，新设置看起来不生效。
    const scriptMode = cfg.chineseScript || 'off';
    const blockBit = Boolean(cfg.blockAbusive) && engine === 'ai' ? '1' : '0';
    work.push({ ...u, text, links: unitLinks, langName: tgt.name, targetCode: tgt.code, key: `${engine}\u0001${tgt.name}\u0001${scriptMode}\u0001${blockBit}\u0001${skeletonKey(text)}` });
  };
  for (const rawUnit of rawUnits) {
    consider(rawUnit, true);
    if (work.length >= MAX_UNITS) break;
  }
  const total = work.length;
  let done = 0;

  const pending = [];
  const host = (typeof location !== 'undefined' && location.hostname) || '';
  for (const u of work) {
    const glossaryHit = lookupSiteGlossary(u.text, u.targetCode, host);
    if (glossaryHit === u.text) {
      // 技术专有名词（HTML/TypeScript 等）原样保留，不改 DOM 也不加「译」标识
      done += 1;
      continue;
    }
    const hit = glossaryHit || cache.get(u.key);
    if (hit) {
      const rendered = String(u.targetCode).startsWith('zh') ? convertScript(hit, cfg.chineseScript || 'off') : hit;
      try {
        if (u.tier === 'inline') renderInlineUnit(u, rendered); else renderBlockUnit(u, rendered);
        done += 1;
      } catch { /* element churn */ }
    } else pending.push(u);
  }

  for (const u of pending) showLoading(u);

  const blockOn = Boolean(cfg.blockAbusive) && engine === 'ai';
  const applied = new Set(); // 已拿到结果的单元（重试轮按它算缺口）
  function applyResult(u, r) {
    hideLoading(u);
    // 本遍开始后自动翻译被关过：结果一律不落地（页面已还原，别刷回来）。
    if (opts && opts.autoPass && autoEpoch !== epochAtStart) return;
    if (!r || !r.text) return;
    applied.add(u);
    if (blockOn && r.abusive) {
      // 判为人身攻击：隐藏原文而非展示译文（仅块单元；行内 UI 串不动）。
      if (u.tier === 'block') { try { hideBlockUnit(u); } catch { /* churn */ } }
      return;
    }
    let fixed = ensureFinalPunctuation(u.text, r.text, u.targetCode);
    if (String(u.targetCode).startsWith('zh')) fixed = convertScript(fixed, cfg.chineseScript || 'off');
    cache.set(u.key, fixed);
    if (cache.size > 2000) cache.delete(cache.keys().next().value);
    persistTxCache();
    try {
      if (u.tier === 'inline') renderInlineUnit(u, fixed); else renderBlockUnit(u, fixed);
      done += 1;
    } catch { /* element churn */ }
  }

  try {
  if (engine === 'google') {
    // 免费引擎逐片请求、三路并发：没有协议可漂移，结果逐单元落地。
    let gi = 0;
    let lastGoogleError = null;
    const gWorker = async () => {
      while (gi < pending.length) {
        const u = pending[gi]; gi += 1;
        try {
          const text = await googleTranslateUnit(u.text, u.targetCode, undefined, pieceCache);
          applyResult(u, { text, abusive: false });
        } catch (e) { lastGoogleError = e; console.warn('[Nexora] google translate failed for a unit', e); }
      }
    };
    await Promise.all([gWorker(), gWorker(), gWorker()]);
    // 全部落空必须抛给调用方：否则面板按成功路径显示「已开启」，用户
    // 以为在翻、其实引擎全挂了（与 AI 分支同纪律）。
    if (!applied.size && pending.length && lastGoogleError) throw lastGoogleError;
  } else {
    let seq = 0;
    let lastBatchError = null;
    const runBatch = async (batch) => {
      const byId = new Map();
      const items = batch.map((u) => { const id = seq++; byId.set(id, u); return { id, text: u.text, langName: u.langName }; });
      try {
        const results = await translateBatchWithFailover(settings, items, undefined, { block: blockOn });
        for (const [id, r] of results) applyResult(byId.get(id), r);
      } catch (e) { lastBatchError = e; console.warn('[Nexora] translate batch failed', e); }
    };
    const runBatches = async (units) => {
      const bs = [];
      let cur = [];
      let len = 0;
      for (const u of units) {
        if (cur.length && (len + u.text.length > BATCH_CHARS || cur.length >= BATCH_UNITS)) { bs.push(cur); cur = []; len = 0; }
        cur.push(u); len += u.text.length;
      }
      if (cur.length) bs.push(cur);
      let i = 0;
      const w = async () => { while (i < bs.length) { const b = bs[i]; i += 1; await runBatch(b); } };
      await Promise.all([w(), w()]);
    };
    await runBatches(pending);
    // 没落地的单元（某批瞬时失败、模型漏回）整页再补一轮。手动翻译没有
    // 观察器兜底，一次抖动就会在页面上留一排原文空洞——搜索结果页
    // 「只译了几条」就是这么来的。全部落空才把错误抛给调用方。
    const missed = pending.filter((u) => !applied.has(u));
    if (missed.length) await runBatches(missed);
    if (!applied.size && pending.length && lastBatchError) throw lastBatchError;
  }
  } finally {
    // 失败的单元不留加载圈（成功的已在 applyResult 里摘掉，重复摘无副作用）。
    for (const u of pending) hideLoading(u);
  }

  if (done > 0) pageState.active = true;
  return { translated: done, total, engine, blocked: pageState.blocked, capped: rawUnits.length > total && total >= MAX_UNITS };
}

// ---------- 本站自动翻译 ----------
// 用户为某站开启后，该域名保持开启（settings.translate.autoSites）：首遍翻
// 当前屏幕，MutationObserver 把后续变化（无限滚动、SPA 换页、懒加载评论）
// 走增量路径，只碰没翻过的元素。

const autoState = { on: false, observer: null, timer: null, running: false, runningSince: 0 };
// 开关代次：每次关掉自动翻译 +1。在途/排队的自动遍靠它认出自己已作废。
let autoEpoch = 0;

export function isAutoActive() { return autoState.on; }

let observedRoots = new WeakSet();

function observeAllRoots(doc) {
  if (!autoState.observer) return;
  for (const r of allRoots(doc)) {
    if (observedRoots.has(r)) continue;
    observedRoots.add(r);
    try { autoState.observer.observe(r === doc ? doc.documentElement : r, { childList: true, subtree: true }); } catch { /* ignore */ }
  }
}

// ---------- X 长帖自动展开 ----------
// 被截断的长帖带一个「Show more」：只在自动翻译开启时点开它，先展开、
// 再翻全文。展开是站方自己的就地渲染，点过的元素记下来不重复点；
// 展开后内容变化由增量遍的内容指纹检测兜底重翻。
const EXPAND_TEXTS = new Set(['Show more', '显示更多', '顯示更多']);
const clickedExpanders = new WeakSet();

export function expandTruncatedPosts(doc = document) {
  let clicked = 0;
  try {
    const host = (doc && doc.location && doc.location.hostname) || '';
    if (!/(^|\.)(x\.com|twitter\.com)$/.test(host)) return 0;
    const candidates = new Set();
    doc.querySelectorAll('[data-testid="tweet-text-show-more-link"]').forEach((el) => candidates.add(el));
    doc.querySelectorAll('article a, article button, article [role="button"], article [role="link"]').forEach((el) => {
      if (EXPAND_TEXTS.has((el.textContent || '').trim())) candidates.add(el);
    });
    for (const el of candidates) {
      if (clickedExpanders.has(el) || !el.isConnected) continue;
      if (el.closest('[data-nexora-tr]')) continue;
      clickedExpanders.add(el);
      try { el.click(); clicked += 1; } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return clicked;
}

function scheduleAutoPass(settings, doc) {
  if (!autoState.on) return;
  // 看门狗：某一遍卡死超过 45 秒（请求层超时 20 秒＋重试一轮的上限，这里是最后防线），
  // 强制清掉运行标志让后续遍能进来——否则标志永远占着，整页再也不翻，
  // 且不留任何报错。卡死遍迟到的结果由 epoch 与渲染幂等兜底。
  if (autoState.running && autoState.runningSince && Date.now() - autoState.runningSince > 45000) {
    console.warn('[Nexora] auto translate pass watchdog: forcing reset of a stuck pass');
    autoState.running = false;
    autoState.runningSince = 0;
  }
  if (autoState.running || autoState.timer) return;
  autoState.timer = setTimeout(async () => {
    autoState.timer = null;
    if (!autoState.on || autoState.running) return;
    observeAllRoots(doc); // 新挂载的组件可能带来新的 shadow 树
    expandTruncatedPosts(doc); // 先展开新出现的截断帖，再翻
    autoState.running = true;
    autoState.runningSince = Date.now();
    try { await translatePage(settings, doc, { incremental: true, autoPass: true }); }
    catch (e) { console.warn('[Nexora] auto translate pass failed', e); }
    autoState.running = false;
    autoState.runningSince = 0;
    scheduleAutoPass(settings, doc); // 本遍期间来的变化再补一遍
  }, 800);
}

/** 用户主动催翻（快捷键/右键）：已开启时立刻补一遍增量，而不是开关。 */
export async function forceAutoPass(settings, doc = (typeof document !== 'undefined' ? document : null)) {
  if (!doc) throw new Error('forceAutoPass requires a browser document');
  if (!autoState.on) return { translated: 0, total: 0, notOn: true };
  if (autoState.running && autoState.runningSince && Date.now() - autoState.runningSince > 45000) {
    autoState.running = false;
    autoState.runningSince = 0;
  }
  if (autoState.running) { scheduleAutoPass(settings, doc); return { translated: 0, total: 0, queued: true }; }
  autoState.running = true;
  autoState.runningSince = Date.now();
  try {
    observeAllRoots(doc);
    expandTruncatedPosts(doc);
    return await translatePage(settings, doc, { incremental: true, autoPass: true });
  } finally {
    autoState.running = false;
    autoState.runningSince = 0;
    scheduleAutoPass(settings, doc);
  }
}

export async function startAutoTranslate(settings, doc = (typeof document !== 'undefined' ? document : null)) {
  if (!doc) throw new Error('startAutoTranslate requires a browser document');
  if (autoState.on) return { translated: 0, total: 0, alreadyOn: true };
  // 先置 on 再跑首遍：旧顺序是首遍跑完才置 on，首遍耗时几秒，期间用户
  // 点「关」会被误判成「现在是关的」再开一遍——开关看起来失灵。
  autoState.on = true;
  expandTruncatedPosts(doc); // 先展开截断帖，再翻全文
  let first;
  try {
    first = await translatePage(settings, doc, { incremental: true, autoPass: true });
  } catch (e) {
    autoState.on = false;
    autoEpoch += 1;
    throw e;
  }
  // 首遍期间用户已关掉：别再把观察器挂回去（挂回去就复活了）。
  if (!autoState.on) return first;
  try {
    autoState.observer = new MutationObserver(() => scheduleAutoPass(settings, doc));
    observeAllRoots(doc);
    scheduleAutoPass(settings, doc); // 展开的渲染可能晚于首遍，补一遍兜底
  } catch (e) { console.warn('[Nexora] auto translate observer failed', e); }
  // 长静态页（维基/文档/长博客）滚动不产生 DOM 变化，MutationObserver 永远
  // 不触发，超过单遍上限的段落就翻不到。滚动时也排一遍增量（scheduleAutoPass
  // 自带 800ms 防抖，滚动再密也不会狂翻）。
  try {
    const view = doc.defaultView;
    if (view && view.addEventListener) {
      autoState.scrollView = view;
      autoState.onScroll = () => scheduleAutoPass(settings, doc);
      view.addEventListener('scroll', autoState.onScroll, { capture: true, passive: true });
    }
  } catch (e) { console.warn('[Nexora] auto translate scroll listener failed', e); }
  return first;
}

export function stopAutoTranslate(doc = (typeof document !== 'undefined' ? document : null)) {
  autoState.on = false;
  autoEpoch += 1; // 在途/排队的自动遍就此作废，结果不再落地
  // 运行标志一并清掉：在途遍的迟到回调只会把它再置一次 false，无副作用；
  // 不清的话，重启自动翻译后新会话的增量遍会被旧标志堵住。
  autoState.running = false;
  autoState.runningSince = 0;
  if (autoState.observer) { try { autoState.observer.disconnect(); } catch { /* ignore */ } autoState.observer = null; }
  if (autoState.scrollView && autoState.onScroll) {
    try { autoState.scrollView.removeEventListener('scroll', autoState.onScroll, { capture: true }); } catch { /* ignore */ }
    autoState.scrollView = null; autoState.onScroll = null;
  }
  observedRoots = new WeakSet();
  if (autoState.timer) { clearTimeout(autoState.timer); autoState.timer = null; }
  return restorePage(doc);
}
