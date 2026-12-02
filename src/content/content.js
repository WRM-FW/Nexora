/*
 * Nexora 内容脚本入口。MV3 的 content_scripts 不能用静态 ESM import，
 * 所以本文件是普通脚本（无 import/export），经 chrome.runtime.getURL()
 * 动态 import() 扩展模块（路径已在 web_accessible_resources 声明）。
 * 每个功能独立 try/catch 初始化，互不影响。
 */
(function () {
  'use strict';

  var load = function (path) {
    return import(chrome.runtime.getURL(path)).catch(function () {
      // 个别站点（如 YouTube）页面启动瞬间加载扩展模块会被浏览器
      // 以 WAR 不匹配为由拒掉一次（控制台 Unsafe attempt），主框架
      // 随后重试通常即成功；别让一次瞬时失败废掉整页功能。
      return new Promise(function (resolve) { setTimeout(resolve, 600); }).then(function () { return import(chrome.runtime.getURL(path)); });
    });
  };
  var send = function (type, payload) { return chrome.runtime.sendMessage({ type: type, payload: payload || {} }); };
  var getSettings = async function () {
    var res = await send('nexora/settings/get');
    return res && res.ok ? res.data : null;
  };

  var state = { hider: null, media: null, lastEditable: null, floating: null };

  // 翻译开关机制（v0.1.32 起）：
  // - 手动翻译（面板「翻译此页」、快捷键、右键菜单）：只管当前这次打开
  //   的页面——开就翻、关就还原，不记站点；下次打开默认不译。
  // - 本站始终翻译（面板里的开关）：把域名记进 autoSites，之后每次打开
  //   这个站都自动翻译；关掉时连当前页一并还原。
  // sessionOn 是本页会话的目标状态，同步翻转：快速连点时不靠异步的
  // 会话状态判定开关（首遍要跑几秒，靠它判定会把「关」误判成「开」）。
  var sessionOn = null;

  function guardSkipSite(tc) {
    if ((tc.skipSites || []).indexOf(location.hostname) >= 0) {
      throw new Error('这个站在你的「不翻译名单」里，先在面板的翻译服务里把它移出来');
    }
  }

  async function toggleManualTranslate() {
    var settings = (await getSettings()) || {};
    var tt = await load('src/features/translate/translate.js');
    guardSkipSite(settings.translate || {});
    var wantOn = sessionOn === null ? !tt.isAutoActive() : !sessionOn;
    sessionOn = wantOn;
    if (!wantOn) {
      var offRes = tt.stopAutoTranslate();
      if (state.floating) state.floating.syncState();
      return { toggled: 'off', site: location.hostname, restored: offRes.restored };
    }
    try {
      var onRes = await tt.startAutoTranslate(settings);
      if (state.floating) state.floating.syncState();
      return { toggled: 'on', site: location.hostname, translated: onRes.translated, total: onRes.total, capped: onRes.capped };
    } catch (e) { sessionOn = false; if (state.floating) state.floating.syncState(); throw e; }
  }

  async function setAlwaysTranslate(on) {
    var settings = (await getSettings()) || {};
    var tt = await load('src/features/translate/translate.js');
    var host = location.hostname;
    var tc = settings.translate || {};
    guardSkipSite(tc);
    var sites = (tc.autoSites || []).slice();
    var has = sites.indexOf(host) >= 0;
    if (typeof on !== 'boolean') on = !has;
    if (on) {
      if (!has) {
        sites.push(host);
        await send('nexora/settings/set', { translate: { autoSites: sites } });
      }
      sessionOn = true;
      if (!tt.isAutoActive()) {
        try {
          var r = await tt.startAutoTranslate(settings);
          return { always: true, toggled: 'on', site: host, translated: r.translated, total: r.total, capped: r.capped };
        } catch (e) { sessionOn = false; throw e; }
      }
      return { always: true, toggled: 'on', site: host, alreadyOn: true };
    }
    if (has) {
      await send('nexora/settings/set', { translate: { autoSites: sites.filter(function (h) { return h !== host; }) } });
    }
    sessionOn = false;
    if (tt.isAutoActive()) {
      var off = tt.stopAutoTranslate();
      return { always: false, toggled: 'off', site: host, restored: off.restored };
    }
    return { always: false, toggled: 'off', site: host };
  }

  async function init() {
    var settings = await getSettings();
    if (!settings) return;

    // AI 请求经 background 中转（见 providers.js 的传输层说明）：内容
    // 脚本直连会受网页 CORS 约束、还会把站点 Origin 发给供应商。
    try {
      var pvBoot = await load('src/features/translate/providers.js');
      pvBoot.setChatTransport(async function (provider, messages, timeoutMs) {
        var res = await send('nexora/translate/chat', { providerId: provider.id, messages: messages, timeoutMs: timeoutMs });
        if (res && res.ok && res.data && typeof res.data.text === 'string') return res.data.text;
        throw new Error((res && res.error) || 'AI 请求经后台转发失败');
      });
    } catch (e) { /* 中转装不上则退回 providers 的直连路径 */ }

    try {
      var tt = await load('src/features/translate/translate.js');
      await tt.hydrateTxCache();
      var tc = settings.translate || {};
      // 只有「本站始终翻译」名单里的站才在打开时自动翻译，其余站点
      // 一律默认不译，等用户点「翻译此页」或按快捷键。
      sessionOn = (tc.autoSites || []).indexOf(location.hostname) >= 0 && (tc.skipSites || []).indexOf(location.hostname) < 0;
      if (sessionOn) {
        tt.startAutoTranslate(settings).catch(function (e) { sessionOn = false; console.warn('[Nexora] auto translate start failed', e); });
      }
      // 自定义快捷键（修饰键 Alt/Ctrl/Shift + 键，默认 Alt+T；
      // manifest 命令覆盖默认值）。在输入框里打字时不触发。
      document.addEventListener('keydown', function (e) {
        try {
          var tcNow = settings.translate || {}; // 每次按键读当前设置，改键位不用刷新页面
          var mod = String(tcNow.toggleModifier || 'alt').toLowerCase();
          var modDown = mod === 'ctrl' ? e.ctrlKey : mod === 'shift' ? e.shiftKey : e.altKey;
          if (!modDown || e.metaKey) return;
          if (mod !== 'alt' && e.altKey) return;
          if (mod !== 'ctrl' && e.ctrlKey) return;
          if (mod !== 'shift' && e.shiftKey) return;
          var want = String(tcNow.toggleKey || 't').toLowerCase();
          // macOS 上 Option+字母的 e.key 是特殊字符（†/å…），永远对不上；
          // 对不上时用物理键位 e.code（KeyT/KeyA…）兜底。
          var keyHit = want && String(e.key || '').toLowerCase() === want;
          if (!keyHit && want && /^[a-z]$/.test(want)) keyHit = e.code === 'Key' + want.toUpperCase();
          if (!keyHit) return;
          var t = e.target;
          var tag = t && t.tagName ? String(t.tagName).toUpperCase() : '';
          if (tag === 'INPUT' || tag === 'TEXTAREA' || (t && t.isContentEditable)) return;
          e.preventDefault();
          toggleManualTranslate().catch(function (err) { console.warn('[Nexora] shortcut toggle failed', err); });
        } catch (err) { /* isolated */ }
      });
      // 记住最后右键点过的可编辑区：右键菜单「翻译这个输入框」对它下手。
      document.addEventListener('contextmenu', function (e) {
        var t = e.target;
        state.lastEditable = (t && t.closest)
          ? t.closest('textarea, input, [contenteditable="true"], [contenteditable=""]')
          : null;
      }, true);
    } catch (e) { console.warn('[Nexora] translate init failed', e); }

    try {
      var snap = await load('src/features/video/snapshot.js');
      snap.initPlayerButtons();
    } catch (e) { console.warn('[Nexora] snapshot buttons init failed', e); }

    try {
      var sp = await load('src/features/video/speed.js');
      sp.initVideoSpeed(settings, function (patch) {
        send('nexora/settings/set', { videoSpeed: patch }).catch(function () {});
      });
    } catch (e) { console.warn('[Nexora] videoSpeed init failed', e); }

    try {
      var h = await load('src/features/hider/hider.js');
      h.initHider(settings, location.hostname);
      state.hider = h;
    } catch (e) { console.warn('[Nexora] hider init failed', e); }

    try {
      var sn = await load('src/features/media/sniffer.js');
      state.media = sn.observeMedia(function (_fresh, all) {
        send('nexora/media/report', { resources: all }).catch(function () {});
      });
    } catch (e) { console.warn('[Nexora] mediaSniffer init failed', e); }

    async function syncFloatingButton(curSettings) {
      try {
        var enabled = Boolean(curSettings && curSettings.ui && curSettings.ui.floatingButton);
        if (!enabled) {
          if (state.floating) { state.floating.destroy(); state.floating = null; }
          return;
        }
        if (state.floating) { state.floating.syncState(); return; }
        var fb = await load('src/features/ui/floating-button.js');
        var ttRef = await load('src/features/translate/translate.js').catch(function () { return null; });
        state.floating = fb.initFloatingButton({
          initialSide: curSettings.ui && curSettings.ui.floatingSide,
          initialTop: curSettings.ui && curSettings.ui.floatingTop,
          isTranslated: function () { return Boolean(ttRef && ttRef.isAutoActive()); },
          onTranslate: function () { return toggleManualTranslate(); },
          onPickHide: async function () {
            var hd = await load('src/features/hider/hider.js');
            hd.startPickMode(function (selector) {
              var byDomain = Object.assign({}, (settings.hider || {}).rulesByDomain || {});
              var rules = (byDomain[location.hostname] || []).concat([selector]);
              byDomain[location.hostname] = Array.from(new Set(rules));
              send('nexora/settings/set', { hider: { rulesByDomain: byDomain } }).catch(function () {});
            });
          },
          onSavePosition: function (side, topPct) {
            send('nexora/settings/set', { ui: { floatingSide: side, floatingTop: topPct } }).catch(function () {});
          },
          onDisable: function () {
            send('nexora/settings/set', { ui: { floatingButton: false } }).catch(function () {});
          },
        });
      } catch (e) { console.warn('[Nexora] floatingButton init failed', e); }
    }
    await syncFloatingButton(settings);

    // 页面变化时重应用隐藏规则（SPA 换页、懒加载）。
    try {
      var pending = false;
      var mo = new MutationObserver(function () {
        if (pending) return;
        pending = true;
        setTimeout(function () {
          pending = false;
          try { if (state.hider) state.hider.initHider(settings, location.hostname); } catch (e) { /* isolated */ }
        }, 500);
      });
      mo.observe(document.documentElement, { childList: true, subtree: true });
    } catch (e) { console.warn('[Nexora] MutationObserver failed', e); }

    // 设置在别处改了（设置页清隐藏规则、改快捷键）时刷新本地引用，不用
    // 刷新页面：隐藏规则先全量还原再按新规则重应用，删掉的规则立刻失效；
    // 不刷新的话，上面的 MutationObserver 会一直拿旧规则把删掉的又藏回去。
    try {
      chrome.storage.onChanged.addListener(function (changes, area) {
        if (area !== 'local' || !changes.nexoraSettings) return;
        getSettings().then(function (fresh) {
          if (!fresh) return;
          const prevHider = JSON.stringify((settings && settings.hider) || null);
          const prevUi = Boolean(settings && settings.ui && settings.ui.floatingButton);
          settings = fresh;
          const nextUi = Boolean(fresh.ui && fresh.ui.floatingButton);
          if (prevUi !== nextUi) syncFloatingButton(fresh);
          // 只有隐藏设置真的变了才重做（倍速键每次按键都写存储，不筛会让
          // 全站被藏元素反复还原→重藏、闪烁且空耗）。
          if (JSON.stringify((settings && settings.hider) || null) === prevHider) return;
          try {
            if (state.hider) { state.hider.restoreAll(); state.hider.initHider(settings, location.hostname); }
          } catch (e) { /* isolated */ }
        }).catch(function () {});
      });
    } catch (e) { /* isolated */ }
  }

  // 输入框翻译：replyLang 决定目标语言（follow = 与对方语言互译）。
  async function translateInput(settings) {
    var el = state.lastEditable;
    if (!el || !document.contains(el)) throw new Error('没找到输入框：先在输入框里点一下再用右键菜单');
    var isArea = 'value' in el;
    var raw = isArea ? String(el.value || '') : String(el.innerText || el.textContent || '');
    if (!raw.trim()) throw new Error('输入框是空的');
    var tc = settings.translate || {};
    var tgtCode = tc.targetLang || 'zh-CN';
    var outCode;
    if (tc.replyLang === 'en') outCode = 'en';
    else if (tc.replyLang === 'target') outCode = tgtCode;
    else {
      var tt = await load('src/features/translate/translate.js');
      var fam = tt.detectUnitLang(raw, '');
      var tgtFam = tgtCode === 'en' ? 'en' : 'zh';
      outCode = fam === tgtFam ? (tgtCode === 'en' ? 'zh-CN' : 'en') : tgtCode;
    }
    var translated;
    var pv = await load('src/features/translate/providers.js');
    var eng = await load('src/features/translate/translate.js');
    if (eng.effectiveEngine(settings) === 'google') {
      var gg = await load('src/features/translate/google.js');
      translated = await gg.freeTranslateText(raw, outCode);
    } else {
      var call = await pv.callWithFailover(settings, [
        { role: 'system', content: 'You are a translation engine. Translate the user text into ' + pv.languageName(outCode) + '. Output only the translation.' },
        { role: 'user', content: raw },
      ]);
      translated = call.text;
    }
    if (isArea) el.value = translated; else el.textContent = translated;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return { translated: true, chars: translated.length, lang: pv.languageName(outCode) };
  }

  chrome.runtime.onMessage.addListener(function (message, _sender, sendResponse) {
    (async function () {
      try {
        if (!message || message.type !== 'nexora/action') return { ok: false, error: 'ignored' };
        var settings = (await getSettings()) || {};
        switch (message.action) {
          case 'translate':
          case 'translate-toggle':
            return { ok: true, data: await toggleManualTranslate() };
          case 'translate-hotkey': {
            // 快捷键/右键的「翻译此页」：已开着时是催翻（立刻补一遍），
            // 不是关掉——用户看到新内容没翻、按快捷键想让它翻，却把
            // 翻译关了是最反直觉的结果（实报「没有任何动静」）。
            var settings2 = (await getSettings()) || {};
            var tt2 = await load('src/features/translate/translate.js');
            if (tt2.isAutoActive()) return { ok: true, data: await tt2.forceAutoPass(settings2) };
            return { ok: true, data: await toggleManualTranslate() };
          }
          case 'translate-always':
            return { ok: true, data: await setAlwaysTranslate(message.payload && message.payload.on) };
          case 'translate-input':
            return { ok: true, data: await translateInput(settings) };
          case 'translate-state': {
            var ts = await load('src/features/translate/translate.js');
            var tc2 = settings.translate || {};
            var st = ts.getTranslateStats();
            return {
              ok: true,
              data: {
                on: Boolean(ts.isAutoActive()),
                always: (tc2.autoSites || []).indexOf(location.hostname) >= 0,
                site: location.hostname,
                skipped: (tc2.skipSites || []).indexOf(location.hostname) >= 0,
                blocked: st.blocked || 0,
              },
            };
          }
          case 'snapshot': {
            var s = await load('src/features/video/snapshot.js');
            return { ok: true, data: await s.snapshotAndDownload() };
          }
          case 'pick-hide': {
            var hd = await load('src/features/hider/hider.js');
            hd.startPickMode(function (selector) {
              var byDomain = Object.assign({}, (settings.hider || {}).rulesByDomain || {});
              var rules = (byDomain[location.hostname] || []).concat([selector]);
              byDomain[location.hostname] = Array.from(new Set(rules));
              send('nexora/settings/set', { hider: { rulesByDomain: byDomain } }).catch(function () {});
            });
            return { ok: true, data: { picking: true } };
          }
          case 'media-list': {
            var snf = await load('src/features/media/sniffer.js');
            var acc = state.media && state.media.list ? state.media.list() : [];
            return { ok: true, data: { resources: snf.dedupeResources([].concat(acc, snf.collectMedia(document))) } };
          }
          case 'media-highlight': {
            var pk = await load('src/features/media/picker.js');
            return { ok: true, data: pk.highlightMediaOnPage(document, message.payload || {}) };
          }
          case 'pick-video': {
            var pk2 = await load('src/features/media/picker.js');
            pk2.startVideoPickMode({
              getCaptured: async function () {
                var snf2 = await load('src/features/media/sniffer.js');
                var local = snf2.dedupeResources([].concat(state.media && state.media.list ? state.media.list() : [], snf2.collectMedia(document)));
                try {
                  var res = await send('nexora/media/list');
                  var bg = (res && res.ok && res.data && res.data.resources) || [];
                  return snf2.dedupeResources([].concat(local, bg));
                } catch (e) { return local; }
              },
              onDownload: function (url, name) {
                return send('nexora/media/download', { url: url, filename: name });
              },
              onOpenMediaPage: function () {
                send('nexora/media/open-page').catch(function () {});
              },
            });
            return { ok: true, data: { picking: true } };
          }
          case 'media-clear': {
            // 清空捕捉：停掉观察器再重建（当页仍在的媒体会被重新扫到，
            // 网络历史在 background 那边清）。
            try {
              if (state.media && state.media.stop) state.media.stop();
              var sn2 = await load('src/features/media/sniffer.js');
              state.media = sn2.observeMedia(function (_fresh, all) {
                send('nexora/media/report', { resources: all }).catch(function () {});
              });
            } catch (e) { /* 重建失败不阻塞清空 */ }
            return { ok: true, data: { cleared: true } };
          }
          default:
            return { ok: false, error: 'Unknown action: ' + message.action };
        }
      } catch (e) {
        return { ok: false, error: e && e.message ? e.message : String(e) };
      }
    })().then(sendResponse);
    return true;
  });

  init().catch(function (e) { console.warn('[Nexora] content init failed', e); });
})();
