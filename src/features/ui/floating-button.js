// 页面悬浮快捷按钮（类似沉浸式翻译）：
// 仅在设置开启 ui.floatingButton 时挂载；使用 Shadow DOM 彻底隔离样式，
// 支持全屏任意拖动并在松手时自动吸附到左/右边缘，持久化停靠侧与高度。

const HOST_ID = 'nexora-floating-host';

export function initFloatingButton(options = {}) {
  if (typeof document === 'undefined' || !document.documentElement) return null;
  if (window.top !== window.self) return null;
  if (document.getElementById(HOST_ID)) return null;

  const {
    initialSide = 'right',
    initialTop = null,
    isTranslated = () => false,
    onTranslate = async () => {},
    onPickHide = () => {},
    onSavePosition = () => {},
    onDisable = () => {},
  } = options;

  let side = initialSide === 'left' ? 'left' : 'right';
  let topPct = Number.isFinite(Number(initialTop)) ? Math.min(88, Math.max(8, Number(initialTop))) : 56;

  const host = document.createElement('div');
  host.id = HOST_ID;
  host.style.cssText = 'position:fixed;z-index:2147483646;pointer-events:none;';

  const shadow = host.attachShadow({ mode: 'open' });
  const style = document.createElement('style');
  style.textContent = `
    :host { all: initial; }
    .dock {
      pointer-events: auto;
      display: flex;
      align-items: center;
      gap: 4px;
      background: rgba(255, 255, 255, 0.96);
      border: 1px solid #E5E0D5;
      border-right: none;
      border-radius: 999px 0 0 999px;
      box-shadow: 0 4px 14px rgba(26, 26, 24, 0.14);
      padding: 5px 8px 5px 6px;
      transform: translateX(calc(100% - 42px));
      transition: transform 0.2s cubic-bezier(0.2, 0.8, 0.2, 1), box-shadow 0.2s;
      font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif;
      user-select: none;
      touch-action: none;
      backdrop-filter: blur(8px);
    }
    .dock.left {
      flex-direction: row-reverse;
      border-right: 1px solid #E5E0D5;
      border-left: none;
      border-radius: 0 999px 999px 0;
      padding: 5px 6px 5px 8px;
      transform: translateX(calc(-100% + 42px));
    }
    .dock:hover, .dock.busy, .dock.dragging {
      transform: translateX(0);
      box-shadow: 0 6px 20px rgba(26, 26, 24, 0.18);
    }
    .dock.dragging {
      transition: none;
      border-radius: 999px;
      border: 1px solid #E5E0D5;
      padding: 5px 8px;
    }
    .main-btn {
      width: 30px;
      height: 30px;
      border-radius: 50%;
      border: none;
      background: #1A1A18;
      color: #FFD23F;
      font-size: 13px;
      font-weight: 700;
      cursor: grab;
      display: grid;
      place-items: center;
      flex: none;
      transition: background 0.15s, transform 0.12s;
      padding: 0;
    }
    .dock.dragging .main-btn { cursor: grabbing; }
    .main-btn:hover { transform: scale(1.06); }
    .main-btn.active {
      background: #FFD23F;
      color: #1A1A18;
    }
    .main-btn.busy {
      opacity: 0.72;
      cursor: wait;
    }
    .sub-btn {
      border: 1px solid #E5E0D5;
      background: #F5F3EE;
      color: #1A1A18;
      border-radius: 999px;
      padding: 4px 9px;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
      white-space: nowrap;
    }
    .sub-btn:hover { border-color: #1A1A18; background: #fff; }
    .close-btn {
      border: none;
      background: transparent;
      color: #66625A;
      width: 20px;
      height: 20px;
      border-radius: 50%;
      cursor: pointer;
      font-size: 13px;
      line-height: 1;
      display: grid;
      place-items: center;
      padding: 0;
    }
    .close-btn:hover { background: #EEEAE2; color: #1A1A18; }
  `;

  const dock = document.createElement('div');
  dock.className = 'dock';

  const mainBtn = document.createElement('button');
  mainBtn.className = 'main-btn';
  mainBtn.type = 'button';
  mainBtn.textContent = '译';

  const hideBtn = document.createElement('button');
  hideBtn.className = 'sub-btn';
  hideBtn.type = 'button';
  hideBtn.textContent = '隐藏元素';
  hideBtn.title = '点选隐藏网页干扰元素';

  const closeBtn = document.createElement('button');
  closeBtn.className = 'close-btn';
  closeBtn.type = 'button';
  closeBtn.textContent = '×';
  closeBtn.title = '关闭页面悬浮按钮（可在设置重新开启）';

  dock.append(mainBtn, hideBtn, closeBtn);
  shadow.append(style, dock);
  document.documentElement.appendChild(host);

  function applyDockPosition() {
    dock.classList.toggle('left', side === 'left');
    host.style.top = `${topPct}%`;
    if (side === 'left') {
      host.style.left = '0px';
      host.style.right = 'auto';
    } else {
      host.style.right = '0px';
      host.style.left = 'auto';
    }
  }
  applyDockPosition();

  let busy = false;
  function syncState() {
    const active = Boolean(isTranslated());
    mainBtn.classList.toggle('active', active);
    mainBtn.title = active
      ? 'Nexora：当前已翻译，点击还原原文（可拖动到屏幕左/右侧）'
      : 'Nexora：点击翻译此页（可拖动到屏幕左/右侧）';
  }
  syncState();

  // 全屏自由拖动，松手自动吸附到最近的左/右屏幕边缘
  let dragging = false;
  let moved = false;
  let startX = 0;
  let startY = 0;
  let origLeft = 0;
  let origTop = 0;

  mainBtn.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    dragging = true;
    moved = false;
    startX = e.clientX;
    startY = e.clientY;
    const rect = host.getBoundingClientRect();
    origLeft = rect.left;
    origTop = rect.top;
    try { mainBtn.setPointerCapture(e.pointerId); } catch { /* ignore */ }
  });

  mainBtn.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const dx = e.clientX - startX;
    const dy = e.clientY - startY;
    if (!moved && Math.hypot(dx, dy) > 4) {
      moved = true;
      dock.classList.add('dragging');
    }
    if (!moved) return;
    const vw = window.innerWidth || 1200;
    const vh = window.innerHeight || 800;
    const rect = host.getBoundingClientRect();
    const nextLeft = Math.min(vw - Math.min(rect.width, 46), Math.max(0, origLeft + dx));
    const nextTop = Math.min(vh - 44, Math.max(8, origTop + dy));
    host.style.left = `${nextLeft}px`;
    host.style.right = 'auto';
    host.style.top = `${nextTop}px`;
  });

  mainBtn.addEventListener('pointerup', () => {
    if (!dragging) return;
    dragging = false;
    dock.classList.remove('dragging');
    if (moved) {
      const vw = window.innerWidth || 1200;
      const vh = window.innerHeight || 800;
      const rect = host.getBoundingClientRect();
      const centerX = rect.left + rect.width / 2;
      side = centerX < vw / 2 ? 'left' : 'right';
      topPct = Math.round(Math.min(88, Math.max(8, (rect.top / vh) * 100)) * 10) / 10;
      applyDockPosition();
      onSavePosition(side, topPct);
    }
  });

  mainBtn.addEventListener('click', async () => {
    if (moved || busy) return;
    busy = true;
    dock.classList.add('busy');
    mainBtn.classList.add('busy');
    try {
      await onTranslate();
    } catch (err) {
      console.warn('[Nexora] floating translate failed', err);
    } finally {
      busy = false;
      dock.classList.remove('busy');
      mainBtn.classList.remove('busy');
      syncState();
    }
  });

  hideBtn.addEventListener('click', () => {
    try { onPickHide(); } catch (err) { console.warn('[Nexora] floating pick-hide failed', err); }
  });

  closeBtn.addEventListener('click', () => {
    try { onDisable(); } catch { /* ignore */ }
  });

  return {
    syncState,
    destroy: () => { try { host.remove(); } catch { /* ignore */ } },
  };
}
