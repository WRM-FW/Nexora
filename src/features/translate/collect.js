// DOM 单元收集：遍历正文（含 open Shadow DOM）、排除不译子树、
// 拆出可翻译单元。从 translate.js 拆出。

import { isGitHubHost } from './glossary.js';
import { parseColor } from './lang.js';

export const SKIP_TAGS = new Set(['CODE', 'PRE', 'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA', 'INPUT']);

const BLOCK_SELECTOR = [
  'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'td', 'th', 'blockquote', 'figcaption',
  '[data-testid="tweetText"]', '[data-testid="twitter-article-title"]',
].join(',');

/** el 内第一个直接持有可见文本的元素。 */
export function textBearingEl(el) {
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
