// Nexora 悬浮窗：本页动作、媒体计数与独立媒体页入口、翻译服务
// （引擎/方向/供应商）。全部功能常开，没有功能开关。
import { callChatModel } from '../features/translate/providers.js';
import { formatSize } from '../features/media/sniffer.js';
import { mergeHlsToMp4, parsePlaylist, variantLabel } from '../features/media/hls.js';

const LANG_LABEL = { 'zh-CN': '简体中文', en: '英文', ja: '日文', ko: '韩文' };
const $ = (id) => document.getElementById(id);
const statusEl = $('status');
function setStatus(text, isError = false) {
  statusEl.textContent = text || '';
  statusEl.classList.toggle('error', Boolean(isError && text));
}

async function getSettings() {
  const res = await chrome.runtime.sendMessage({ type: 'nexora/settings/get' });
  if (!res || !res.ok) throw new Error((res && res.error) || '设置读不到，先去设置页看看');
  return res.data;
}
async function setSettings(payload) {
  const res = await chrome.runtime.sendMessage({ type: 'nexora/settings/set', payload });
  if (!res || !res.ok) throw new Error((res && res.error) || '没存上');
}

// 工具栏弹窗：默认当前窗口活动标签。
async function activeTab() {
  const cur = await chrome.tabs.query({ active: true, currentWindow: true });
  if (cur && cur[0]) return cur[0];
  const tabs = await chrome.tabs.query({ active: true });
  for (const t of tabs) {
    try {
      const w = await chrome.windows.get(t.windowId);
      if (w && w.type === 'normal') return t;
    } catch { /* ignore */ }
  }
  return tabs[0] || null;
}
async function sendAction(action, payload) {
  const tab = await activeTab();
  if (!tab || !tab.id) throw new Error('找不到当前标签页');
  // 重型页面上内容脚本注册监听较晚，首发消息会撞上「接收端不存在」；
  // 这种错误重试几次通常就通了，别让用户觉得按钮没反应。
  let lastErr = null;
  for (let i = 0; i < 4; i++) {
    try {
      const res = await chrome.tabs.sendMessage(tab.id, { type: 'nexora/action', action, payload });
      if (!res || !res.ok) throw new Error((res && res.error) || '这一步没做成');
      return res.data;
    } catch (e) {
      lastErr = e;
      if (!/Receiving end does not exist|Could not establish connection/.test(String((e && e.message) || e))) throw e;
      await new Promise((r) => setTimeout(r, 700));
    }
  }
  throw lastErr;
}

// ---------- 本页 ----------

async function runAction(action) {
  setStatus('处理中…');
  try {
    const data = await sendAction(action);
    if (action === 'translate') {
      if (data && data.toggled === 'off') setStatus('这一页的翻译关了，页面已还原');
      else if (data) setStatus(`翻译开了：先翻 ${data.translated}/${data.total} 段，这页新出现的内容也会跟着翻；关掉或离开这页就停${data.capped ? '（内容很多，靠后的滚动到再翻）' : ''}`);
      refreshTranslateState();
    } else if (action === 'pick-hide') setStatus('在页面上点一下要藏的东西就行，点错了去设置里删规则');
    else setStatus('好了');
  } catch (err) { setStatus(String(err.message || err), true); }
}

// ---------- 媒体（原独立媒体页能力搬入弹窗折叠栏，含内嵌播放器预览） ----------

let popupMedia = [];
let mediaFilter = 'all';
let mediaPaused = false;
let mediaExpanded = null;
const mediaSelected = new Set();
const mediaBusy = new Map();
const mediaCancel = new Map();
let variantChoices = null;
let mediaPageTitle = '';

function fmtSec(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

function safeName(name, ext) {
  let n = String(name || 'media').replace(/[\\/:*?"<>|]/g, '_').trim() || 'media';
  if (ext && !/\.[a-z0-9]{2,5}$/i.test(n)) n += '.' + ext;
  return n;
}

function visibleMedia() {
  return mediaFilter === 'all' ? popupMedia : popupMedia.filter((r) => r.kind === mediaFilter);
}

async function downloadInPopup(r, variantUrl) {
  const name = safeName(r.title || r.name || mediaPageTitle || 'media', r.format === 'm3u8' ? 'mp4' : r.ext);
  if (r.format === 'm3u8') {
    if (!variantUrl) {
      try {
        const text = await (await fetch(r.url, { credentials: 'include' })).text();
        const parsed = parsePlaylist(text, r.url);
        if (parsed.type === 'master' && parsed.variants.length > 1) {
          variantChoices = { url: r.url, variants: parsed.variants };
          mediaExpanded = r.url;
          renderPopupMediaList();
          setStatus('这个列表有多档清晰度，在下方选一档再合并');
          return;
        }
      } catch { /* 按默认最高码率合 */ }
    }
    const token = { aborted: false };
    mediaCancel.set(r.url, token);
    mediaBusy.set(r.url, '0%');
    renderPopupMediaList();
    setStatus('正在合并 HLS，请保持弹窗打开…');
    try {
      const out = await mergeHlsToMp4(r.url, {
        variantUrl,
        signal: token,
        onProgress: (done, total) => { mediaBusy.set(r.url, `${Math.round((done / total) * 100)}%`); renderPopupMediaList(); },
      });
      const blobUrl = URL.createObjectURL(out.blob);
      await chrome.downloads.download({ url: blobUrl, filename: name });
      setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
      setStatus(`合并完成，已开始下载：${name}`);
    } catch (err) {
      if (token.aborted) setStatus('已取消合并');
      else setStatus(String((err && err.message) || err), true);
    } finally {
      mediaBusy.delete(r.url);
      mediaCancel.delete(r.url);
      renderPopupMediaList();
    }
    return;
  }
  try {
    await chrome.downloads.download({ url: r.url, filename: name });
    setStatus(`已开始下载：${name}`);
  } catch (err) {
    setStatus(String((err && err.message) || err), true);
  }
}

function makeExtBadge(r) {
  const el = document.createElement('div');
  el.className = 'pm-ext';
  el.textContent = String(r.format || r.ext || r.kind || 'MEDIA').slice(0, 5);
  return el;
}

function buildPreviewDetail(r) {
  const d = document.createElement('div');
  d.className = 'pm-detail';

  if (r.kind === 'video' || r.kind === 'audio' || r.kind === 'segment') {
    const player = document.createElement(r.kind === 'audio' ? 'audio' : 'video');
    player.className = 'pm-player';
    player.controls = true;
    player.playsInline = true;
    player.preload = 'metadata';
    if (r.poster && r.kind !== 'audio') player.poster = r.poster;
    player.src = r.url;
    if (r.kind === 'audio') player.style.height = '36px';
    d.appendChild(player);
  } else if (r.format === 'm3u8') {
    const probe = document.createElement('p');
    probe.className = 'pm-detail-note';
    probe.textContent = '正在读取 HLS 播放列表…';
    d.appendChild(probe);
    (async () => {
      try {
        const text = await (await fetch(r.url, { credentials: 'include' })).text();
        const parsed = parsePlaylist(text, r.url);
        if (!probe.isConnected) return;
        if (parsed.type === 'master') {
          probe.textContent = `主列表：${parsed.variants.length} 档清晰度，点下方清晰度直接合并下载`;
          if (!variantChoices || variantChoices.url !== r.url) {
            variantChoices = { url: r.url, variants: parsed.variants };
            renderPopupMediaList();
          }
        } else {
          probe.textContent = `播放列表：${parsed.segments.length} 个分片${parsed.duration ? ` · 约 ${fmtSec(parsed.duration)}` : ''}${parsed.aesKey ? ' · AES-128' : ''}`;
        }
      } catch { if (probe.isConnected) probe.textContent = '列表读取失败（可能存在防盗链或跨域限制）'; }
    })();
    if (variantChoices && variantChoices.url === r.url) {
      const vBox = document.createElement('div');
      vBox.className = 'pm-variants';
      for (const v of variantChoices.variants) {
        const b = document.createElement('button');
        b.className = 'pm-btn pm-btn-pri';
        b.type = 'button';
        b.textContent = `合并 ${variantLabel(v)}`;
        b.addEventListener('click', () => downloadInPopup(r, v.url));
        vBox.appendChild(b);
      }
      d.appendChild(vBox);
    }
  }

  const urlEl = document.createElement('p');
  urlEl.className = 'pm-url';
  urlEl.textContent = r.url;
  d.appendChild(urlEl);
  return d;
}

function renderPopupMediaList() {
  const box = $('popup-media-list');
  if (!box) return;
  box.textContent = '';
  const rows = visibleMedia();

  const checkAll = $('media-check-all');
  if (checkAll) checkAll.checked = rows.length > 0 && rows.every((r) => mediaSelected.has(r.url));

  if (!rows.length) {
    const empty = document.createElement('p');
    empty.className = 'pm-empty';
    empty.textContent = popupMedia.length ? '这个分类下没有资源' : '还没捕捉到媒体，播放一下网页视频再点「刷新」';
    box.appendChild(empty);
    return;
  }

  for (const r of rows) {
    const wrap = document.createElement('div');
    wrap.className = 'pm-wrap';

    const item = document.createElement('div');
    item.className = 'pm-item';

    // 一行放「勾选框 + 缩略图 + 标题」，按钮单独一行；.pm-item 是纵向 flex，
    // 不包这层 .pm-top 的话四块会各自占一行、条目被拉得很高。
    const top = document.createElement('div');
    top.className = 'pm-top';

    const chk = document.createElement('input');
    chk.className = 'pm-chk';
    chk.type = 'checkbox';
    chk.checked = mediaSelected.has(r.url);
    chk.addEventListener('change', () => {
      if (chk.checked) mediaSelected.add(r.url); else mediaSelected.delete(r.url);
      if (checkAll) checkAll.checked = rows.length > 0 && rows.every((x) => mediaSelected.has(x.url));
    });
    top.appendChild(chk);

    if (r.poster) {
      const img = document.createElement('img');
      img.className = 'pm-thumb';
      img.src = r.poster;
      img.alt = '';
      img.onerror = () => { img.replaceWith(makeExtBadge(r)); };
      top.appendChild(img);
    } else {
      top.appendChild(makeExtBadge(r));
    }

    const main = document.createElement('div');
    main.className = 'pm-main';
    const nm = document.createElement('div');
    nm.className = 'pm-name';
    nm.textContent = r.title || r.name || r.url;
    nm.title = r.url;
    const sub = document.createElement('div');
    sub.className = 'pm-sub';
    sub.textContent = [
      (r.vw && r.vh) ? `${r.vw}×${r.vh}` : '',
      r.duration ? fmtSec(r.duration) : '',
      formatSize(r.size),
      r.kind === 'stream' ? 'HLS' : (r.kind === 'segment' ? '分段' : ''),
    ].filter(Boolean).join(' · ') || (r.format || r.ext || '媒体');
    main.append(nm, sub);
    top.appendChild(main);

    const acts = document.createElement('div');
    acts.className = 'pm-acts';

    const locateBtn = document.createElement('button');
    locateBtn.className = 'pm-btn';
    locateBtn.type = 'button';
    locateBtn.textContent = '定位';
    locateBtn.title = '在网页中滚动并高亮对应视频';
    locateBtn.addEventListener('click', () => {
      sendAction('media-highlight', { url: r.url, domId: r.domId, label: r.title || r.name }).catch(() => {});
    });

    const previewBtn = document.createElement('button');
    previewBtn.className = 'pm-btn';
    previewBtn.type = 'button';
    previewBtn.textContent = mediaExpanded === r.url ? '收起' : '预览';
    previewBtn.addEventListener('click', () => {
      mediaExpanded = mediaExpanded === r.url ? null : r.url;
      renderPopupMediaList();
    });

    const copyBtn = document.createElement('button');
    copyBtn.className = 'pm-btn';
    copyBtn.type = 'button';
    copyBtn.textContent = '复制';
    copyBtn.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(r.url); setStatus('链接已复制'); }
      catch { setStatus('复制失败', true); }
    });

    const dlBtn = document.createElement('button');
    dlBtn.className = 'pm-btn pm-btn-pri';
    dlBtn.type = 'button';
    dlBtn.textContent = mediaBusy.get(r.url) || (r.format === 'm3u8' ? '合并' : '下载');
    dlBtn.disabled = mediaBusy.has(r.url);
    dlBtn.addEventListener('click', () => downloadInPopup(r));

    acts.append(locateBtn, previewBtn, copyBtn, dlBtn);
    if (mediaBusy.has(r.url)) {
      const cancelBtn = document.createElement('button');
      cancelBtn.className = 'pm-btn';
      cancelBtn.type = 'button';
      cancelBtn.textContent = '取消';
      cancelBtn.addEventListener('click', () => { const t = mediaCancel.get(r.url); if (t) t.aborted = true; });
      acts.appendChild(cancelBtn);
    }

    item.append(top, acts);
    wrap.appendChild(item);
    if (mediaExpanded === r.url) wrap.appendChild(buildPreviewDetail(r));
    box.appendChild(wrap);
  }
}

async function refreshMediaCount() {
  try {
    const byUrl = new Map();
    const put = (r) => {
      if (!r || !r.url) return;
      const old = byUrl.get(r.url);
      if (!old) { byUrl.set(r.url, { ...r }); return; }
      for (const k of ['size', 'mime', 'duration', 'vw', 'vh', 'name', 'poster', 'title', 'domId', 'kind', 'ext', 'format']) {
        if ((old[k] === undefined || old[k] === '') && r[k] !== undefined && r[k] !== '') old[k] = r[k];
      }
    };
    let pausedKnown = false;
    try {
      const tab = await activeTab();
      if (tab && tab.title) mediaPageTitle = tab.title;
      const res = await chrome.runtime.sendMessage({ type: 'nexora/media/list', tabId: tab && tab.id });
      if (res && res.ok && res.data) {
        if (Array.isArray(res.data.resources)) res.data.resources.forEach(put);
        mediaPaused = Boolean(res.data.paused);
        pausedKnown = true;
      }
    } catch { /* 只用实时扫描 */ }
    if (!(pausedKnown && mediaPaused)) {
      try {
        const data = await sendAction('media-list');
        if (data && Array.isArray(data.resources)) data.resources.forEach(put);
      } catch { /* background 那路可能还有 */ }
    }
    const rankOf = (r) => ({ video: 0, audio: 1, stream: 2, segment: 3 }[r.kind] ?? 9);
    popupMedia = [...byUrl.values()].sort((a, b) => rankOf(a) - rankOf(b));
    for (const u of [...mediaSelected]) if (!byUrl.has(u)) mediaSelected.delete(u);
    $('media-count').textContent = String(popupMedia.length);
    if ($('media-pause')) $('media-pause').textContent = mediaPaused ? '继续' : '暂停';
    renderPopupMediaList();
  } catch { /* 计数尽力而为 */ }
}

async function openMediaPage() {
  try {
    const tab = await activeTab();
    const url = chrome.runtime.getURL('src/ui/media.html') + (tab && tab.id ? `?tab=${tab.id}` : '');
    await chrome.tabs.create({ url });
  } catch (e) { setStatus(String(e.message || e), true); }
}

async function refreshHidden() {
  try {
    const settings = await getSettings();
    const tab = await activeTab();
    const host = tab && tab.url ? new URL(tab.url).hostname : '';
    const rules = (settings.hider && settings.hider.rulesByDomain && settings.hider.rulesByDomain[host]) || [];
    $('hero-sub').textContent = `本站隐藏规则 ${rules.length} 条`;
  } catch { /* best-effort */ }
}

// ---------- 翻译服务 ----------

function segWire(id, current, onPick) {
  const seg = $(id);
  seg.querySelectorAll('button').forEach((b) => {
    b.classList.toggle('active', b.dataset.v === current);
    b.onclick = async () => {
      seg.querySelectorAll('button').forEach((x) => x.classList.toggle('active', x === b));
      try { await onPick(b.dataset.v); } catch (err) { setStatus(String(err.message || err), true); }
    };
  });
}

let trState = { on: false, site: '', skipped: false };

async function renderTranslatePanel() {
  try {
    const settings = await getSettings();
    const t = settings.translate || {};
    const targetLabel = LANG_LABEL[t.targetLang || 'zh-CN'] || t.targetLang;
    const secondaryLabel = (t.targetLang || 'zh-CN') === 'en' ? '中文' : '英文';
    $('dir-to-label').textContent = `外文 → ${targetLabel}`;
    $('dir-from-label').textContent = `${targetLabel} → ${secondaryLabel}`;
    $('dir-to').checked = !t.directions || t.directions.toTarget !== false;
    $('dir-from').checked = Boolean(t.directions && t.directions.fromTarget);
    $('chk-block').checked = Boolean(t.blockAbusive);
    $('sel-target').value = t.targetLang || 'zh-CN';
    const summaryEl = $('tr-summary');
    if (summaryEl) summaryEl.textContent = `${(t.engine || 'google') === 'ai' ? 'AI 服务' : '免费引擎'} · ${targetLabel}`;
    segWire('seg-engine', t.engine || 'google', async (v) => { await setSettings({ translate: { engine: v } }); if (summaryEl) summaryEl.textContent = `${v === 'ai' ? 'AI 服务' : '免费引擎'} · ${targetLabel}`; setStatus(v === 'google' ? '翻译引擎切到免费引擎（Google/微软双通道），刷新网页生效' : '翻译引擎切到 AI 服务，刷新网页生效'); });
    segWire('seg-script', t.chineseScript || 'off', async (v) => { await setSettings({ translate: { chineseScript: v } }); setStatus('简繁设置改了，重新翻译后生效'); });
    segWire('seg-reply', t.replyLang || 'follow', async (v) => { await setSettings({ translate: { replyLang: v } }); setStatus('回复语言改了'); });
    // 只传变更的字段，mergeSettings 会深合并——展开渲染时捕获的旧 directions
    // 会把另一个方向开关刚改的值覆盖还原（连续切换两开关时必现）。
    $('dir-to').onchange = async (e) => { await setSettings({ translate: { directions: { toTarget: e.target.checked } } }); setStatus('方向开关改了，重新翻译后生效'); };
    $('dir-from').onchange = async (e) => { await setSettings({ translate: { directions: { fromTarget: e.target.checked } } }); setStatus('方向开关改了，重新翻译后生效'); };
    $('chk-block').onchange = async (e) => { await setSettings({ translate: { blockAbusive: e.target.checked } }); setStatus(e.target.checked ? '屏蔽谩骂开了（仅 AI 引擎），重新翻译后生效' : '屏蔽谩骂关了'); };
    $('sel-target').onchange = async (e) => { await setSettings({ translate: { targetLang: e.target.value } }); renderTranslatePanel(); setStatus('目标语言改了，重新翻译后生效'); };
    renderProviderList(settings);
    updateSkipButton();
  } catch (err) { setStatus(String(err.message || err), true); }
}

function updateSkipButton() {
  const btn = $('btn-skip-site');
  btn.textContent = trState.skipped ? '移出名单' : '加入名单';
  btn.onclick = async () => {
    try {
      const cur = await getSettings();
      const sites = ((cur.translate || {}).skipSites || []).slice();
      const has = sites.includes(trState.site);
      const next = has ? sites.filter((h) => h !== trState.site) : [...sites, trState.site];
      await setSettings({ translate: { skipSites: next } });
      setStatus(has ? '本站已移出不翻译名单' : '本站已加入不翻译名单，自动翻译不会在这站启动');
      refreshTranslateState();
    } catch (err) { setStatus(String(err.message || err), true); }
  };
}

function renderProviderList(settings) {
  const wrap = $('provider-list');
  wrap.innerHTML = '';
  const providers = (settings.translate && settings.translate.providers) || [];
  if (!providers.length) {
    const p = document.createElement('p');
    p.className = 'hint';
    p.textContent = '还没配 AI 服务。不配也能用免费引擎（Google/微软双通道）翻译；想用 AI 引擎翻译就配一个。';
    wrap.appendChild(p);
    return;
  }
  providers.forEach((p, i) => {
    const row = document.createElement('div');
    row.className = 'row';
    const text = document.createElement('span');
    text.className = 'row-text';
    const title = document.createElement('span');
    title.className = 'row-title';
    title.textContent = `${i + 1}. ${p.name || '未命名'}${i === 0 ? '（首选）' : ''}`;
    const sub = document.createElement('span');
    sub.className = 'row-desc'; sub.textContent = p.model || '';
    text.append(title, sub);
    const btn = document.createElement('button');
    btn.className = 'mini'; btn.type = 'button'; btn.textContent = '测试';
    btn.addEventListener('click', async () => {
      setStatus(`正在测 ${p.name || '这个服务'}…`);
      try {
        const t0 = Date.now();
        await callChatModel(p, [{ role: 'user', content: 'ping' }]);
        setStatus(`${p.name || '服务'} 能用，响应 ${Date.now() - t0}ms`);
      } catch (err) { setStatus(String(err.message || err), true); }
    });
    row.append(text, btn);
    wrap.appendChild(row);
  });
}

async function refreshTranslateState() {
  try {
    const data = await sendAction('translate-state');
    trState = { on: Boolean(data && data.on), always: Boolean(data && data.always), site: (data && data.site) || '', skipped: Boolean(data && data.skipped) };
    // 两个开关是「本站始终翻译」（持久）；「翻译此页」按钮只管这一次，
    // 它的文案随本页会话状态走。
    document.querySelectorAll('#site-toggle-2').forEach((el) => { el.checked = trState.always; });
    const tb = document.querySelector('[data-action="translate"]');
    if (tb) tb.textContent = trState.on ? '还原原文' : '翻译此页';
    const rs = $('run-state');
    if (rs) {
      rs.textContent = trState.on ? '已翻译' : '待命';
      rs.classList.toggle('off', !trState.on);
    }
    const bn = $('blocked-note');
    if (bn) bn.textContent = data && data.blocked ? `，已挡下谩骂 ${data.blocked} 条` : '';
    updateSkipButton();
  } catch { /* 本页内容脚本还没就绪 */ }
}

async function runAlwaysTranslate(on) {
  setStatus('处理中…');
  try {
    const data = await sendAction('translate-always', { on });
    if (data && data.always) setStatus('本站始终翻译开了：以后每次打开这个站都会自动翻');
    else setStatus('本站始终翻译关了：以后打开这个站默认不翻，要翻点「翻译此页」或按 Alt+T');
  } catch (err) { setStatus(String(err.message || err), true); }
  refreshTranslateState();
}

// ---------- 接线 ----------

document.querySelectorAll('#site-toggle-2').forEach((box) => {
  box.addEventListener('change', () => runAlwaysTranslate(box.checked));
});
document.querySelectorAll('[data-action]').forEach((btn) => {
  btn.addEventListener('click', () => runAction(btn.dataset.action));
});
$('open-options').addEventListener('click', () => chrome.runtime.openOptionsPage());
$('btn-manage-providers').addEventListener('click', () => chrome.runtime.openOptionsPage());

if ($('media-filter')) {
  $('media-filter').querySelectorAll('button').forEach((b) => {
    b.addEventListener('click', () => {
      mediaFilter = b.dataset.v;
      $('media-filter').querySelectorAll('button').forEach((x) => x.classList.toggle('active', x === b));
      renderPopupMediaList();
    });
  });
}
if ($('btn-open-media-page')) $('btn-open-media-page').addEventListener('click', openMediaPage);
if ($('btn-media-refresh')) $('btn-media-refresh').addEventListener('click', () => refreshMediaCount());
if ($('media-pause')) {
  $('media-pause').addEventListener('click', async () => {
    try {
      const res = await chrome.runtime.sendMessage({ type: 'nexora/media/set-paused', payload: { paused: !mediaPaused } });
      mediaPaused = Boolean(res && res.ok && res.data && res.data.paused);
      $('media-pause').textContent = mediaPaused ? '继续' : '暂停';
      setStatus(mediaPaused ? '捕捉已暂停' : '继续捕捉');
    } catch (e) { setStatus(String(e.message || e), true); }
  });
}
if ($('media-clear')) {
  $('media-clear').addEventListener('click', async () => {
    try {
      const tab = await activeTab();
      try { await sendAction('media-clear'); } catch { /* ignore */ }
      await chrome.runtime.sendMessage({ type: 'nexora/media/clear', tabId: tab && tab.id });
      mediaSelected.clear();
      mediaExpanded = null;
      await refreshMediaCount();
      setStatus('已清空');
    } catch (e) { setStatus(String(e.message || e), true); }
  });
}
if ($('media-check-all')) {
  $('media-check-all').addEventListener('change', (e) => {
    for (const r of visibleMedia()) { if (e.target.checked) mediaSelected.add(r.url); else mediaSelected.delete(r.url); }
    renderPopupMediaList();
  });
}
if ($('media-download-sel')) {
  $('media-download-sel').addEventListener('click', async () => {
    const rows = popupMedia.filter((r) => mediaSelected.has(r.url));
    if (!rows.length) { setStatus('先勾选要下载的资源', true); return; }
    for (const r of rows) await downloadInPopup(r);
  });
}

refreshHidden();
renderTranslatePanel();
refreshMediaCount();
refreshTranslateState();

// 悬浮窗开着时用户继续浏览：活动标签切换/加载完成时刷新本页数据。
if (typeof chrome !== 'undefined' && chrome.tabs && chrome.tabs.onActivated) {
  chrome.tabs.onActivated.addListener(() => { refreshMediaCount(); refreshTranslateState(); refreshHidden(); });
  chrome.tabs.onUpdated.addListener((_tabId, info) => {
    if (info && info.status === 'complete') { refreshMediaCount(); refreshTranslateState(); }
  });
}
