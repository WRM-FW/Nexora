// 页面视频定位高亮 & 点选视频模式（结合「点选隐藏元素」的交互方式）：
// 1. highlightMediaOnPage: 在弹窗列表悬停/点击「定位」时，滚到对应播放器并闪黄框提示；
// 2. startVideoPickMode: 鼠标移到网页任意视频上框选高亮（用 elementsFromPoint 穿透控制层），
//    点击后在页面原地弹出精简下载卡片（支持直链下载与已捕获流匹配）。

const HIGHLIGHT_ID = 'nexora-media-highlight';
const PICK_HOST_ID = 'nexora-video-pick-host';

export function findVideoElement(doc, { url, domId } = {}) {
  if (!doc || typeof doc.querySelectorAll !== 'function') return null;
  const list = [...doc.querySelectorAll('video, audio')];
  if (url) {
    const byUrl = list.find((el) => el.currentSrc === url || el.src === url
      || [...el.querySelectorAll('source')].some((s) => s.src === url));
    if (byUrl) return byUrl;
  }
  if (domId !== undefined && domId !== null) {
    const byIdx = list.find((el) => el.dataset && el.dataset.nexoraMediaIdx === String(domId));
    if (byIdx) return byIdx;
  }
  // 回退：页面上只有一个可见大视频（常见于 m3u8/MSE 播放器，src 是 blob:）
  const visible = list.filter((el) => {
    const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
    return r && r.width >= 120 && r.height >= 80;
  });
  return visible.length === 1 ? visible[0] : null;
}

let highlightTimer = null;
export function highlightMediaOnPage(doc = document, target = {}) {
  const el = findVideoElement(doc, target);
  if (!el) return { found: false };
  try { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch { /* ignore */ }
  const old = doc.getElementById(HIGHLIGHT_ID);
  if (old) old.remove();
  if (highlightTimer) clearTimeout(highlightTimer);

  const r = el.getBoundingClientRect();
  const box = doc.createElement('div');
  box.id = HIGHLIGHT_ID;
  box.style.cssText = [
    'position:fixed',
    `left:${Math.max(0, r.left)}px`,
    `top:${Math.max(0, r.top)}px`,
    `width:${Math.max(40, r.width)}px`,
    `height:${Math.max(30, r.height)}px`,
    'border:3px solid #FFD23F',
    'border-radius:8px',
    'box-shadow:0 0 0 4px rgba(255,210,63,0.32)',
    'background:rgba(255,210,63,0.08)',
    'pointer-events:none',
    'z-index:2147483646',
    'transition:opacity 0.25s',
  ].join(';');

  const tag = doc.createElement('div');
  tag.textContent = target.label || 'Nexora · 对应视频';
  tag.style.cssText = [
    'position:absolute',
    'left:8px',
    'top:8px',
    'background:#1A1A18',
    'color:#FFD23F',
    'font:600 12px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif',
    'padding:3px 9px',
    'border-radius:999px',
    'box-shadow:0 2px 8px rgba(0,0,0,0.24)',
  ].join(';');
  box.appendChild(tag);
  doc.documentElement.appendChild(box);

  highlightTimer = setTimeout(() => {
    box.style.opacity = '0';
    setTimeout(() => { try { box.remove(); } catch { /* ignore */ } }, 260);
  }, 2000);
  return { found: true };
}

export function findVideoAtPoint(doc, x, y) {
  if (!doc || typeof doc.elementsFromPoint !== 'function') return null;
  const els = doc.elementsFromPoint(x, y);
  for (const el of els) {
    if (el.tagName === 'VIDEO') return el;
  }
  for (const el of els) {
    if (el.querySelector) {
      const inner = el.querySelector('video');
      if (inner) {
        const r = inner.getBoundingClientRect();
        if (x >= r.left - 8 && x <= r.right + 8 && y >= r.top - 8 && y <= r.bottom + 8) return inner;
      }
    }
  }
  return null;
}

function fmtSec(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

export function startVideoPickMode({ getCaptured = async () => [], onDownload = async () => {}, onOpenMediaPage = () => {} } = {}) {
  if (typeof document === 'undefined' || !document.documentElement) return () => {};
  const old = document.getElementById(PICK_HOST_ID);
  if (old) old.remove();

  const overlay = document.createElement('div');
  overlay.id = PICK_HOST_ID;
  overlay.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483646;';
  const shadow = overlay.attachShadow({ mode: 'open' });
  const style = document.createElement('style');
  style.textContent = `
    :host { all: initial; }
    .frame {
      position: fixed; display: none; pointer-events: none;
      border: 3px solid #FFD23F; border-radius: 8px;
      background: rgba(255, 210, 63, 0.1);
      box-shadow: 0 0 0 9999px rgba(0, 0, 0, 0.18);
    }
    .badge {
      position: absolute; left: 8px; top: 8px;
      background: #1A1A18; color: #FFD23F;
      font: 600 12px/1.4 -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif;
      padding: 4px 10px; border-radius: 999px;
    }
    .tip {
      position: fixed; top: 14px; left: 50%; transform: translateX(-50%);
      background: #1A1A18; color: #fff;
      font: 600 13px/1.4 -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif;
      padding: 7px 16px; border-radius: 999px;
      box-shadow: 0 4px 16px rgba(0,0,0,0.28);
      pointer-events: auto;
    }
    .card {
      position: fixed; right: 20px; bottom: 20px; width: 320px; max-width: calc(100vw - 32px);
      background: #fff; color: #1A1A18; border: 1px solid #E5E0D5; border-radius: 16px;
      box-shadow: 0 10px 30px rgba(26,26,24,0.22); padding: 14px;
      font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif;
      pointer-events: auto;
    }
    .card-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px; }
    .card-title { font-size: 14px; font-weight: 700; }
    .card-close { border: none; background: #F5F3EE; width: 24px; height: 24px; border-radius: 50%; cursor: pointer; font-size: 14px; }
    .card-sub { font-size: 12px; color: #66625A; margin-bottom: 10px; word-break: break-all; }
    .item { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 0; border-top: 1px solid #EEEAE2; }
    .item-name { font-size: 12.5px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .item-meta { font-size: 11px; color: #66625A; }
    .btn { border: 1px solid #E5E0D5; background: #fff; color: #1A1A18; border-radius: 999px; padding: 5px 11px; font-size: 12px; font-weight: 600; cursor: pointer; flex: none; }
    .btn-pri { background: #1A1A18; color: #FFD23F; border-color: #1A1A18; }
    .actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 10px; }
  `;

  const frame = document.createElement('div');
  frame.className = 'frame';
  const badge = document.createElement('div');
  badge.className = 'badge';
  frame.appendChild(badge);

  const tip = document.createElement('div');
  tip.className = 'tip';
  tip.textContent = '移动鼠标到想下载的视频上点击（按 Esc 取消）';

  shadow.append(style, frame, tip);
  document.documentElement.appendChild(overlay);

  let currentVideo = null;
  const cleanupPick = () => {
    document.removeEventListener('mousemove', onMove, true);
    document.removeEventListener('click', onClick, true);
    document.removeEventListener('keydown', onKey, true);
    frame.style.display = 'none';
    tip.remove();
  };

  const onMove = (e) => {
    const v = findVideoAtPoint(document, e.clientX, e.clientY);
    currentVideo = v;
    if (!v) { frame.style.display = 'none'; return; }
    const r = v.getBoundingClientRect();
    frame.style.display = 'block';
    frame.style.left = `${Math.max(0, r.left)}px`;
    frame.style.top = `${Math.max(0, r.top)}px`;
    frame.style.width = `${Math.max(40, r.width)}px`;
    frame.style.height = `${Math.max(30, r.height)}px`;
    const parts = ['点击定位此视频'];
    if (v.videoWidth > 0 && v.videoHeight > 0) parts.push(`${v.videoWidth}x${v.videoHeight}`);
    if (Number.isFinite(v.duration) && v.duration > 0) parts.push(fmtSec(v.duration));
    badge.textContent = parts.join(' · ');
  };

  const showResultCard = (video, candidates) => {
    const card = document.createElement('div');
    card.className = 'card';
    const head = document.createElement('div');
    head.className = 'card-head';
    const title = document.createElement('div');
    title.className = 'card-title';
    title.textContent = '已选中页面视频';
    const close = document.createElement('button');
    close.className = 'card-close';
    close.type = 'button';
    close.textContent = '×';
    close.onclick = () => overlay.remove();
    head.append(title, close);

    const sub = document.createElement('div');
    sub.className = 'card-sub';
    const metaParts = [];
    if (video.videoWidth > 0 && video.videoHeight > 0) metaParts.push(`分辨率 ${video.videoWidth}x${video.videoHeight}`);
    if (Number.isFinite(video.duration) && video.duration > 0) metaParts.push(`时长 ${fmtSec(video.duration)}`);
    sub.textContent = metaParts.length ? metaParts.join(' · ') : '已匹配当前页捕捉到的可用流';
    card.append(head, sub);

    if (!candidates.length) {
      const p = document.createElement('div');
      p.className = 'card-sub';
      p.textContent = '暂未捕获到可直下的地址，请先播放一下视频或打开独立媒体页查看。';
      card.appendChild(p);
    } else {
      for (const c of candidates.slice(0, 4)) {
        const item = document.createElement('div');
        item.className = 'item';
        const left = document.createElement('div');
        left.style.minWidth = '0';
        const nm = document.createElement('div');
        nm.className = 'item-name';
        nm.textContent = c.name || c.url;
        const mt = document.createElement('div');
        mt.className = 'item-meta';
        mt.textContent = [c.format || c.ext || '', c.kind === 'stream' ? 'HLS 播放列表（需在媒体页合并）' : '直链视频'].filter(Boolean).join(' · ');
        left.append(nm, mt);
        const dl = document.createElement('button');
        dl.className = 'btn btn-pri';
        dl.type = 'button';
        dl.textContent = c.kind === 'stream' ? '去合并' : '下载';
        dl.onclick = async () => {
          if (c.kind === 'stream') { onOpenMediaPage(); overlay.remove(); return; }
          dl.textContent = '下载中…';
          dl.disabled = true;
          try { await onDownload(c.url, c.name); dl.textContent = '已开始'; }
          catch { dl.textContent = '失败'; dl.disabled = false; }
        };
        item.append(left, dl);
        card.appendChild(item);
      }
    }

    const actions = document.createElement('div');
    actions.className = 'actions';
    const openBtn = document.createElement('button');
    openBtn.className = 'btn';
    openBtn.type = 'button';
    openBtn.textContent = '打开完整媒体页';
    openBtn.onclick = () => { onOpenMediaPage(); overlay.remove(); };
    actions.appendChild(openBtn);
    card.appendChild(actions);
    shadow.appendChild(card);
  };

  const onClick = async (e) => {
    e.preventDefault();
    e.stopPropagation();
    const v = currentVideo || findVideoAtPoint(document, e.clientX, e.clientY);
    cleanupPick();
    if (!v) { overlay.remove(); return; }
    const directUrl = [v.currentSrc, v.src, ...[...v.querySelectorAll('source')].map((s) => s.src)]
      .find((u) => u && !u.startsWith('blob:') && !u.startsWith('data:'));
    const captured = await getCaptured();
    const candidates = [];
    if (directUrl) candidates.push({ url: directUrl, name: '选中的视频.mp4', kind: 'video', format: 'mp4' });
    for (const r of captured || []) {
      if (!r || !r.url || r.url === directUrl) continue;
      if (r.kind === 'video' || r.kind === 'stream') candidates.push(r);
    }
    showResultCard(v, candidates);
  };

  const onKey = (e) => {
    if (e.key === 'Escape') { cleanupPick(); overlay.remove(); }
  };

  document.addEventListener('mousemove', onMove, true);
  document.addEventListener('click', onClick, true);
  document.addEventListener('keydown', onKey, true);
  return () => { cleanupPick(); overlay.remove(); };
}
