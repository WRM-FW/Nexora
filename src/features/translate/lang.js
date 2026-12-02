// 语言判定与文本/颜色纯函数：字形统计、方向判定、骨架键、令牌清理、
// 末尾标点修复、可读文字颜色。从 translate.js 拆出，无 DOM 收集/渲染职责。

import { languageName } from './providers.js';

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

/** fg 对 bg 可读就保留，否则换成必可读的近黑/近白——译文永不融进背景。 */
export function readableColor(fgStr, bgStr) {
  if (contrastRatio(fgStr, bgStr) >= 2.6) return fgStr;
  const bg = parseColor(bgStr);
  return bg && relLuminance(bg) < 0.35 ? 'rgb(233, 235, 238)' : 'rgb(17, 20, 24)';
}

/** el 内第一个直接持有可见文本的元素。 */
