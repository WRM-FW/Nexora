// 媒体嗅探：DOM 标签 + Performance 条目（background 另有 webRequest 一路）。
// 只识别可直接定位的媒体；blob:/data: 与 DRM 内容不处理。
// v0.1.29 起按猫抓的形态做全功能列表：分类含分段（m4s/ts），记录带
// 文件名/大小/MIME，面板可预览、复制、下载（含 m3u8 在线合并）。

const EXT_TYPES = Object.freeze({
  mp4: 'video', webm: 'video', mov: 'video', mkv: 'video', flv: 'video',
  mp3: 'audio', m4a: 'audio', aac: 'audio', ogg: 'audio', wav: 'audio', flac: 'audio',
  m3u8: 'stream', mpd: 'stream',
  m4s: 'segment', ts: 'segment',
});

// 从 Content-Type 判定（无扩展名的媒体 URL 靠它）。
function classifyByMime(contentType) {
  const ct = String(contentType || '').split(';')[0].trim().toLowerCase();
  if (!ct) return null;
  if (ct === 'application/x-mpegurl' || ct === 'application/vnd.apple.mpegurl' || ct === 'audio/x-mpegurl') return { ext: 'm3u8', format: 'm3u8', kind: 'stream' };
  if (ct === 'application/dash+xml') return { ext: 'mpd', format: 'dash', kind: 'stream' };
  if (ct === 'video/mp2t') return { ext: 'ts', format: 'ts', kind: 'segment' };
  if (ct.startsWith('video/')) return { ext: ct.split('/')[1] || 'video', format: ct.split('/')[1] || 'video', kind: 'video' };
  if (ct.startsWith('audio/')) return { ext: ct.split('/')[1] || 'audio', format: ct.split('/')[1] || 'audio', kind: 'audio' };
  return null;
}

export function nameForUrl(url) {
  try {
    const u = new URL(url);
    const seg = (u.pathname.split('/').filter(Boolean).pop() || '').split(/[?#]/)[0];
    if (seg) { try { return decodeURIComponent(seg); } catch { return seg; } }
    return u.hostname;
  } catch { return String(url || '').slice(0, 60); }
}

export function formatSize(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return '';
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)}MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)}GB`;
}

export function classifyResource(url, contentType, hint) {
  if (!url || typeof url !== 'string') return null;
  if (url.startsWith('blob:') || url.startsWith('data:')) return null;
  let pathname = url;
  let params = null;
  try { const u = new URL(url); pathname = u.pathname; params = u.searchParams; } catch { /* keep raw */ }
  const base = { url, name: nameForUrl(url) };
  const pathLower = pathname.toLowerCase();
  // TypeScript 声明文件（.d.ts）不是 TS 视频分段。
  if (pathLower.endsWith('.d.ts')) return null;
  // 清单只认路径结尾：?url= 里藏着别人 m3u8 的普通页面不是流。
  if (pathLower.endsWith('.m3u8')) return { ...base, ext: 'm3u8', format: 'm3u8', kind: 'stream' };
  if (pathLower.endsWith('.mpd')) return { ...base, ext: 'mpd', format: 'dash', kind: 'stream' };
  // 播放端点把清单名放在参数里（play?file=x.m3u8）也算流；但参数值是
  // 完整 URL 的（player?url=https://…/a.m3u8）是嵌入播放页，不是流本身。
  if (params) {
    for (const v of params.values()) {
      if (v.includes('://')) continue;
      if (/\.m3u8$/i.test(v)) return { ...base, ext: 'm3u8', format: 'm3u8', kind: 'stream' };
      if (/\.mpd$/i.test(v)) return { ...base, ext: 'mpd', format: 'dash', kind: 'stream' };
    }
  }
  // 分段播放器（如 YouTube）用 mime 参数而非扩展名暴露媒体，那些是流分段。
  // 保留完整 mime（列表里要分清视频分段/音频分段），itag 也进名字——
  // 否则一列条目全叫 videoplayback，根本分不清谁是谁。
  const mime = params ? String(params.get('mime') || '').toLowerCase() : '';
  if (mime.startsWith('video/') || mime.startsWith('audio/')) {
    // subtype 带参数（video/mp4; codecs="..."）时只取类型本体，否则
    // 扩展名和文件名会被 codecs 串污染。
    const subtype = (mime.split('/')[1] || 'stream').split(';')[0].trim();
    const itag = params.get('itag');
    return { ...base, name: itag ? `${base.name} (itag ${itag})` : base.name, ext: subtype, format: subtype, kind: 'segment', mime };
  }
  const ext = (pathname.split('.').pop() || '').toLowerCase().split(/[?#]/)[0];
  let kind = EXT_TYPES[ext];
  if (ext === 'ts' && kind) {
    // .ts 也是普通源码文件（lodash.ts 之类）：只有真媒体才收——响应类型
    // 是 video/mp2t，或文件名带数字（seg01/chunk-2/时间戳，真实分片常态）。
    const stem = (pathname.split('/').pop() || '').replace(/\.ts$/i, '');
    // 线索三选一：响应类型 mp2t / 加载方是媒体或网络请求（performance
    // initiatorType）/ 文件名带数字。script 标签加载的 .ts 一定是源码。
    let isMediaTs = true;
    if (hint !== undefined && hint !== null) {
      // 有加载方线索（performance initiatorType）时以它为准：
      // script/link 加载的 .ts 是源码；fetch/媒体加载的才是分片。
      isMediaTs = ['media', 'video', 'audio', 'fetch', 'xmlhttprequest'].includes(String(hint))
        || (/\d/.test(stem) && String(hint) === 'other');
    }
    if (contentType && String(contentType).toLowerCase().includes('mp2t')) isMediaTs = true;
    if (!isMediaTs) kind = undefined;
  }
  if (kind) return { ...base, ext, format: ext === 'mpd' ? 'dash' : ext, kind };
  const byMime = classifyByMime(contentType);
  if (byMime) return { ...base, ...byMime };
  return null;
}

export function dedupeResources(list) {
  const seen = new Map();
  for (const item of list || []) {
    const r = typeof item === 'string' ? classifyResource(item) : item;
    if (r && r.url && !seen.has(r.url)) seen.set(r.url, r);
  }
  return [...seen.values()];
}

export function collectMedia(doc) {
  const urls = [];
  const elMeta = new Map(); // 元素直出的 URL 带时长/分辨率，列表展开时展示
  if (doc && typeof doc.querySelectorAll === 'function') {
    let domIdx = 0;
    doc.querySelectorAll('video, audio').forEach((el) => {
      const idx = domIdx++;
      try { if (el.dataset) el.dataset.nexoraMediaIdx = String(idx); } catch { /* ignore */ }
      // <source> 先扫：preload="none" 的 video 还没有 currentSrc，主地址
      // 为空时以前直接 return，子标签里的真实地址就漏了。
      el.querySelectorAll('source').forEach((s) => { if (s.src) urls.push(s.src); });
      const u = el.currentSrc || el.src;
      if (!u) return;
      urls.push(u);
      const meta = { domId: idx };
      if (Number.isFinite(el.duration) && el.duration > 0) meta.duration = el.duration;
      if (el.videoWidth > 0 && el.videoHeight > 0) { meta.vw = el.videoWidth; meta.vh = el.videoHeight; }
      if (el.poster) meta.poster = el.poster;
      const label = (el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('title'))) || '';
      if (label.trim()) meta.title = label.trim().slice(0, 60);
      elMeta.set(u, meta);
    });
  }
  const hinted = [];
  try {
    if (typeof performance !== 'undefined' && performance.getEntriesByType) {
      for (const e of performance.getEntriesByType('resource')) {
        if (!e.name) continue;
        const r = classifyResource(e.name, undefined, e.initiatorType);
        if (r) hinted.push(r);
      }
    }
  } catch { /* ignore */ }
  const byUrl = new Map();
  for (const r of [...dedupeResources(urls), ...hinted]) if (!byUrl.has(r.url)) byUrl.set(r.url, r);
  return [...byUrl.values()].map((r) => (elMeta.has(r.url) ? { ...r, ...elMeta.get(r.url) } : r));
}

export function observeMedia(onFound) {
  const found = new Map();
  const push = (items) => {
    const fresh = [];
    for (const r of items || []) if (!found.has(r.url)) { found.set(r.url, r); fresh.push(r); }
    if (fresh.length && typeof onFound === 'function') onFound(fresh, [...found.values()]);
  };
  try {
    if (typeof performance !== 'undefined' && performance.setResourceTimingBufferSize) {
      performance.setResourceTimingBufferSize(1000);
    }
  } catch { /* ignore */ }
  push(collectMedia(typeof document !== 'undefined' ? document : null));
  let po = null;
  try {
    if (typeof PerformanceObserver !== 'undefined') {
      po = new PerformanceObserver((list) => push(dedupeResources(list.getEntries().map((e) => e.name))));
      // buffered：补发观察者建立之前的资源条目（页面媒体常在内容脚本前加载）。
      po.observe({ type: 'resource', buffered: true });
    }
  } catch { /* 不支持 PerformanceObserver 时仅 DOM 扫描 */ }
  return { list: () => [...found.values()], stop: () => { try { po && po.disconnect(); } catch { /* ignore */ } } };
}
