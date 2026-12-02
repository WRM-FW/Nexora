// Background service worker（MV3, type: module）：消息路由 +
// 右键菜单 + 快捷键 + webRequest 媒体捕获。每个 handler 独立 try/catch，
// 一个功能失败不拖累其他功能。

import { loadSettings, saveSettings } from './core/settings.js';
import { callChatModel } from './features/translate/providers.js';
import { classifyResource } from './features/media/sniffer.js';

const mediaByTab = new Map();

// 捕获列表的持久层（v0.1.32）：MV3 的 service worker 闲置约 30 秒就被
// 杀，内存 Map 随之清零——用户看完一会儿视频再打开媒体页就是空列表。
// 写一份到 storage.session（浏览器关闭才清，与「关浏览器即清」的产品
// 口径一致），SW 重启后 list 时合并回来。
const MEDIA_KEY_PREFIX = 'nexoraMediaTab:';
function persistMedia(tabId) {
  try {
    chrome.storage.session.set({ [MEDIA_KEY_PREFIX + tabId]: mediaByTab.get(tabId) || [] }).catch(() => {});
  } catch { /* 配额满等情况只丢持久层，内存列表照常 */ }
}
async function persistedMedia(tabId) {
  try {
    const d = await chrome.storage.session.get(MEDIA_KEY_PREFIX + tabId);
    return Array.isArray(d[MEDIA_KEY_PREFIX + tabId]) ? d[MEDIA_KEY_PREFIX + tabId] : [];
  } catch { return []; }
}
function dropPersistedMedia(tabId) {
  try { chrome.storage.session.remove(MEDIA_KEY_PREFIX + tabId).catch(() => {}); } catch { /* ignore */ }
}

// 内容脚本在重型页面上注册监听较晚：右键菜单/快捷键的首发消息可能撞上
// 「接收端不存在」，重试几次再放弃，别静默失效。
async function sendToTab(tabId, action) {
  for (let i = 0; i < 4; i++) {
    try { return await chrome.tabs.sendMessage(tabId, { type: 'nexora/action', action }); }
    catch (e) {
      if (i === 3 || !/Receiving end does not exist|Could not establish connection/.test(String((e && e.message) || e))) throw e;
      await new Promise((r) => setTimeout(r, 700));
    }
  }
}

let capturePaused = false;
// SW 被 webRequest 唤醒时这段异步读取还没回来，capturePaused 用初始 false
// 会在暂停状态下漏捕一段。把初始化 Promise 缓存下来，关键路径先等它。
const capturePausedReady = chrome.storage.local.get('nexoraMediaPaused')
  .then((d) => { capturePaused = Boolean(d && d.nexoraMediaPaused); })
  .catch(() => {});
let capturePausedReadyDone = false;
capturePausedReady.then(() => { capturePausedReadyDone = true; });

function addMedia(tabId, resources) {
  const seen = new Map((mediaByTab.get(tabId) || []).map((r) => [r.url, r]));
  for (const r of resources || []) {
    if (!r || !r.url) continue;
    const old = seen.get(r.url);
    if (!old) { seen.set(r.url, r); continue; }
    // 同一 URL 后到的记录补齐先前缺的字段（大小/MIME/时长来自不同通道）。
    for (const k of ['size', 'mime', 'duration', 'vw', 'vh', 'name', 'poster', 'title', 'domId']) {
      if ((old[k] === undefined || old[k] === '') && r[k] !== undefined && r[k] !== '') old[k] = r[k];
    }
  }
  // 配额按类别：清单与直链视频/音频永不淘汰（它们才是用户要的），
  // 只对分段限量——一刀切 slice(-300) 会把先到的 master.m3u8 和
  // 直链 mp4 被几百个分段挤出列表。
  const all = [...seen.values()];
  const segments = all.filter((r) => r.kind === 'segment');
  let kept = all;
  if (segments.length > 200) {
    const drop = new Set(segments.slice(0, segments.length - 200).map((r) => r.url));
    kept = all.filter((r) => !drop.has(r.url));
  }
  mediaByTab.set(tabId, kept);
  persistMedia(tabId);
  return seen.size;
}

// ---------- 消息路由 ----------

const handlers = {
  'nexora/settings/get': async (_payload, sender) => {
    const full = await loadSettings();
    // 内容脚本只拿到脱敏副本：供应商 Key 不下发到页面上下文。AI 请求
    // 走 nexora/translate/chat 中转，background 按 providerId 查全量
    // 设置里的真 Key。扩展页（面板/设置）照常拿全量。判据用 sender.url
    // 的协议——不能用 sender.tab：设置页开在标签里时同样带 tab。
    if (sender && sender.url && !sender.url.startsWith('chrome-extension://')) {
      const t = full.translate || {};
      return { ...full, translate: { ...t, providers: (t.providers || []).map((p) => ({ ...p, apiKey: '' })) } };
    }
    return full;
  },
  'nexora/translate/chat': async (payload) => {
    const full = await loadSettings();
    const providers = (full.translate && full.translate.providers) || [];
    const provider = providers.find((p) => p.id === (payload && payload.providerId));
    if (!provider) throw new Error('找不到这个 AI 服务（可能已被删除），请在设置里检查。');
    const text = await callChatModel(provider, (payload && payload.messages) || [], undefined, (payload && payload.timeoutMs) || undefined);
    return { text };
  },
  'nexora/settings/set': async (payload) => saveSettings(payload || {}),
  'nexora/media/report': async (payload, sender) => {
    const tabId = sender && sender.tab ? sender.tab.id : 0;
    await capturePausedReady;
    if (capturePaused) return { count: (mediaByTab.get(tabId) || []).length };
    return { count: addMedia(tabId, payload.resources || []) };
  },
  'nexora/media/list': async (_payload, sender, message) => {
    await capturePausedReady;
    const tabId = message.tabId ?? (sender && sender.tab ? sender.tab.id : 0);
    // 内存里没有（SW 刚重启）就把 session 持久层合并回来。
    const saved = await persistedMedia(tabId);
    if (saved.length) addMedia(tabId, saved);
    return { resources: mediaByTab.get(tabId) || [], paused: capturePaused };
  },
  'nexora/media/clear': async (payload, sender, message) => {
    const tabId = message.tabId ?? (sender && sender.tab ? sender.tab.id : 0);
    if (payload && payload.all) {
      for (const id of mediaByTab.keys()) dropPersistedMedia(id);
      mediaByTab.clear();
      // SW 重启后内存是空的，只遍历内存会漏掉持久层里的残留（下次打开
      // 媒体页又冒出来）。把 session 里所有捕获键一并清掉。
      try {
        const all = await chrome.storage.session.get(null);
        const keys = Object.keys(all || {}).filter((k) => k.startsWith(MEDIA_KEY_PREFIX));
        if (keys.length) await chrome.storage.session.remove(keys);
      } catch { /* ignore */ }
    } else {
      mediaByTab.delete(tabId);
      dropPersistedMedia(tabId);
    }
    return { cleared: true };
  },
  'nexora/media/set-paused': async (payload) => {
    capturePaused = Boolean(payload && payload.paused);
    try { await chrome.storage.local.set({ nexoraMediaPaused: capturePaused }); } catch { /* ignore */ }
    return { paused: capturePaused };
  },
  'nexora/media/download': async (payload) => {
    const url = payload && payload.url;
    if (!url) throw new Error('缺少下载地址');
    const opts = { url };
    if (payload.filename) opts.filename = String(payload.filename).replace(/[\\/:*?"<>|]/g, '_');
    const id = await chrome.downloads.download(opts);
    return { downloadId: id };
  },
  'nexora/media/open-page': async (_payload, sender) => {
    const tabId = sender && sender.tab ? sender.tab.id : null;
    const url = chrome.runtime.getURL('src/ui/media.html') + (tabId ? `?tab=${tabId}` : '');
    await chrome.tabs.create({ url });
    return { opened: true };
  },
};

export async function routeMessage(message, sender) {
  const handler = handlers[message && message.type];
  if (!handler) return { ok: false, error: `Unknown message type: ${message && message.type}` };
  try {
    return { ok: true, data: await handler(message.payload || {}, sender, message) };
  } catch (err) {
    console.warn('[Nexora] handler failed', message.type, err);
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
}

if (typeof chrome !== 'undefined' && chrome.runtime) {
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    routeMessage(message, sender).then(sendResponse).catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true; // async response
  });

  try {
    chrome.runtime.onInstalled.addListener(() => {
      // onInstalled 在扩展更新时也触发，先清再建，避免同 ID 重复创建报错。
      try {
        chrome.contextMenus.removeAll(() => {
          try {
            chrome.contextMenus.create({ id: 'nexora-translate', title: 'Nexora：翻译此页', contexts: ['page'] });
            chrome.contextMenus.create({ id: 'nexora-hide', title: 'Nexora：隐藏元素', contexts: ['page'] });
            chrome.contextMenus.create({ id: 'nexora-translate-input', title: 'Nexora：翻译这个输入框', contexts: ['editable'] });
          } catch (err) { console.warn('[Nexora] contextMenus setup failed', err); }
        });
      } catch (err) { console.warn('[Nexora] contextMenus setup failed', err); }
    });
    chrome.contextMenus.onClicked.addListener(async (info, tab) => {
      try {
        if (!tab || !tab.id) return;
        const action = { 'nexora-translate': 'translate-hotkey', 'nexora-hide': 'pick-hide', 'nexora-translate-input': 'translate-input' }[info.menuItemId];
        if (action) await sendToTab(tab.id, action);
      } catch (err) { console.warn('[Nexora] context menu action failed', err); }
    });
    chrome.tabs.onRemoved.addListener((tabId) => { mediaByTab.delete(tabId); dropPersistedMedia(tabId); });
    // 网络层媒体捕获：重型 SPA 的 performance 缓冲很快被挤掉（X 上曾扫到 0），
    // webRequest 才是可靠来源，与嗅探器共用分类规则。响应头带大小与
    // Content-Type：无扩展名的媒体 URL 靠它分类，大小直接进列表。
    const captureFromDetails = (details) => {
      if (!details || details.tabId < 0 || !details.url) return;
      let size; let contentType = '';
      for (const h of details.responseHeaders || []) {
        const n = String(h.name || '').toLowerCase();
        if (n === 'content-length') { const v = parseInt(h.value, 10); if (Number.isFinite(v)) size = v; }
        if (n === 'content-type') contentType = String(h.value || '');
      }
      const r = classifyResource(details.url, contentType);
      if (r) addMedia(details.tabId, [{ ...r, size, mime: contentType.split(';')[0] || undefined, ts: Date.now() }]);
    };
    chrome.webRequest.onCompleted.addListener((details) => {
      try {
        if (capturePaused) return;
        // 暂停标志的存储读取还没回来时先等它落地再处理，免得 SW 刚被
        // webRequest 唤醒就在暂停状态下漏捕开头一段。
        if (!capturePausedReadyDone) {
          capturePausedReady.then(() => { if (!capturePaused) captureFromDetails(details); });
          return;
        }
        captureFromDetails(details);
      } catch { /* isolated */ }
    }, { urls: ['http://*/*', 'https://*/*'] }, ['responseHeaders']);
    chrome.commands.onCommand.addListener(async (command) => {
      try {
        if (command !== 'toggle-translate') return;
        const win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
        const [tab] = await chrome.tabs.query({ active: true, windowId: win ? win.id : chrome.windows.WINDOW_ID_CURRENT });
        if (tab && tab.id) await sendToTab(tab.id, 'translate-hotkey');
      } catch (err) { console.warn('[Nexora] command failed', err); }
    });
  } catch (err) {
    console.warn('[Nexora] background setup failed', err);
  }
}
