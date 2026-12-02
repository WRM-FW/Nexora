// Settings: defaults + chrome.storage.local read/write (via background).
// Stored under one key; loadSettings deep-merges stored values over defaults.

export const DEFAULT_SETTINGS = {
  translate: {
    targetLang: 'zh-CN',
    engine: 'google', // 'google' 免费无 Key（默认）| 'ai' 下面的供应商链
    directions: { toTarget: true, fromTarget: false }, // 外文→目标 / 目标→外文
    chineseScript: 'off', // 'off' | 'simp' | 'trad'，本地转换不调模型
    blockAbusive: false, // 谩骂隐藏（仅 AI 引擎）
    replyLang: 'follow', // 输入框右键翻译：'follow' | 'en' | 'target'
    autoSites: [], // 本站自动翻译的域名
    skipSites: [], // 不翻译名单
    toggleModifier: 'alt', // 开关当前页翻译的修饰键：'alt' | 'ctrl' | 'shift'
    toggleKey: 't', // 修饰键 + 此键开关当前页翻译（v0.1.32 起默认 Alt+T）
    providers: [], // [{ id, name, baseURL, apiKey, model }]，顺序即优先级
  },
  videoSpeed: {
    keys: { decrease: 'a', toggle: 's', increase: 'd' },
    step: 0.1,
    lastRate: 1.0,
    currentRate: 1.0,
  },
  hider: {
    rulesByDomain: {}, // { [hostname]: string[] CSS selectors }
    presetRulesEnabled: false,
  },
  ui: {
    floatingButton: false, // 页面右侧悬浮按钮（类似沉浸式翻译），默认关闭仅用工具栏弹窗
    floatingSide: 'right', // 停靠侧：'left' | 'right'
    floatingTop: null, // 悬浮按钮垂直百分比位置（8~88）
  },
};

export function mergeSettings(base, patch) {
  if (!patch || typeof patch !== 'object') return { ...base };
  const out = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object'
      ? mergeSettings(base[k], v)
      : v;
  }
  return out;
}

export function migrateSettings(settings) {
  // v0.1.19 起没有功能开关：旧版本存下的 features 整块丢弃。
  if (settings && typeof settings === 'object') delete settings.features;
  if (settings && settings.translate && typeof settings.translate === 'object') {
    // v0.1.27 起只有覆盖式翻译：旧的显示方式设置一并丢弃。
    delete settings.translate.mode;
    // v0.1.32 起翻译快捷键默认 Alt+T：旧默认组合 Alt+F（多为旧版默认值
    // 被整表存下、并非用户自选）一并迁到 T；改过修饰键的自选组合不动。
    if (settings.translate.toggleKey === 'f' && (settings.translate.toggleModifier || 'alt') === 'alt') {
      settings.translate.toggleKey = 't';
    }
  }
  return settings;
}

function storageArea() {
  try { return typeof chrome !== 'undefined' && chrome.storage ? chrome.storage.local : null; }
  catch { return null; }
}

export async function loadSettings() {
  const area = storageArea();
  if (!area) return structuredClone(DEFAULT_SETTINGS);
  try {
    const data = await area.get('nexoraSettings');
    return migrateSettings(mergeSettings(structuredClone(DEFAULT_SETTINGS), data.nexoraSettings || {}));
  } catch (err) {
    console.warn('[Nexora] loadSettings failed, using defaults', err);
    return structuredClone(DEFAULT_SETTINGS);
  }
}

// 保存串行化：读-合并-写不是原子的，两个并发保存读到同一旧快照会互相
// 覆盖（后写者抹掉先写者的改动）。排队逐个执行。
let saveChain = Promise.resolve();
export function saveSettings(patch) {
  const run = saveChain.then(() => saveSettingsInner(patch));
  saveChain = run.catch(() => {});
  return run;
}

async function saveSettingsInner(patch) {
  const next = mergeSettings(await loadSettings(), patch || {});
  const area = storageArea();
  if (area) {
    // 写失败必须抛：吞掉异常向上层报成功，设置页会显示「存好了」，
    // 刷新后配置却没了（配额满 QUOTA_BYTES 时真实发生）。
    await area.set({ nexoraSettings: next });
  }
  return next;
}
