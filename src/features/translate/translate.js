// 网页翻译引擎。架构改编自 flip-for-x（MIT，alchaincyf/flip-for-x；见 docs/LICENSE_AUDIT.md）：
//  - 以块级单元（段落/帖子/标题/列表项/叶子块）为翻译单位，不碰散落的行内文本节点；
//  - 链接/@提及/#话题以 [[L<n>]] 令牌往返，渲染时还原为真实克隆链接；
//  - 单元逐个做语言判定，@@ 协议批量请求，按文本骨架缓存；
//  - 渲染克隆原元素：译文克隆接管原文的位置、原文隐藏（覆盖式，唯一的
//    显示方式）；页面自身布局从不被从内部修改。
// 链接/按钮/导航里的短串是唯一例外（行内单元）：原地替换文本，绝不追加。


/** 'google'（免费无 Key，默认）| 'ai'（用户配的供应商链）。 */

import { lookupSiteGlossary } from './glossary.js';
import { googleTranslateUnit } from './google.js';
import { translateBatchWithFailover, usableProviders } from './providers.js';
import { convertScript } from './zhconvert.js';
import { allRoots, collectUnits, collectUnitsIn, extractUnit } from './collect.js';
import { dropStrayTokens, ensureFinalPunctuation, scriptStats, skeletonKey, unitTargetFor } from './lang.js';
import { hideBlockUnit, hideLoading, pageState, processedEls, processedText, renderBlockUnit, renderInlineUnit, restorePage, restoreUnitEl, showLoading } from './render.js';
export { contrastRatio, detectUnitLang, dropStrayTokens, ensureFinalPunctuation, isNonLinguistic, parseColor, readableColor, scriptStats, skeletonKey, stripTokenLiterals, unitTargetFor } from './lang.js';
export { SKIP_TAGS, allRoots, collectUnits, collectUnitsIn, effectiveBackground, extractUnit, isVisuallyHidden } from './collect.js';
export { fillWithTokens, getTranslateStats, hideLoading, renderBlockUnit, renderInlineUnit, restorePage, showLoading } from './render.js';

/** 'google'（免费无 Key，默认）| 'ai'（用户配的供应商链）。 */
export function effectiveEngine(settings) {
  const cfg = (settings && settings.translate) || {};
  if (cfg.engine === 'google' || cfg.engine === 'ai') return cfg.engine;
  return usableProviders(settings).length ? 'ai' : 'google';
}

const MAX_UNITS = 120;

const BATCH_CHARS = 2500;

const BATCH_UNITS = 10;

const cache = new Map(); // 骨架键 -> 译文

// 跨页面持久缓存：同一文本在新页面里不用再发请求——侧边栏/导航这类
// 全站不变的界面文本，用户每开一个新页面都要等它们重翻一遍（实报）。
// 键已含引擎/目标语言/简繁/屏蔽位，设置变了不会串味。写入节流合并，
// 容量与内存缓存同一上限（2000 条 FIFO）。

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
