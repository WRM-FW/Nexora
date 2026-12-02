// 设置页：供应商（增删改/测试/排序）、语言与模式、快捷键、视频键位、
// 隐藏规则管理、隐私说明。与 background 的消息协议不变。
import { callChatModel } from '../features/translate/providers.js';

const $ = (id) => document.getElementById(id);
const statusEl = $('status');
function setStatus(text, isError = false) {
  statusEl.textContent = text || '';
  statusEl.classList.toggle('error', Boolean(isError && text));
}

async function send(type, payload) {
  const res = await chrome.runtime.sendMessage({ type, payload });
  if (!res || !res.ok) throw new Error((res && res.error) || '请求没成，再试一次');
  return res.data;
}
const getSettings = () => send('nexora/settings/get');
const setSettings = (patch) => send('nexora/settings/set', patch);

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

// ---- 供应商列表：顺序即优先级，故障顶替按顺序走 ----
let providersState = [];

async function persistProviders() {
  // 未保存的草稿（点「添加服务」新建、还没点保存）绝不写进存储：
  // 任何一次持久化都先把草稿过滤掉并剥掉标记字段。
  const clean = providersState.filter((p) => !p._draft).map((p) => { const { _draft, ...rest } = p; return rest; });
  await setSettings({ translate: { providers: clean } });
}

async function testProvider(candidate, out) {
  const t0 = performance.now();
  try {
    const text = await callChatModel(candidate, [{ role: 'user', content: 'Reply with exactly: OK' }]);
    out(`通了（${Math.round(performance.now() - t0)} ms，模型回了：${String(text).trim().slice(0, 40)}）`, false);
  } catch (err) {
    out(`没通：${String((err && err.message) || err)}`, true);
  }
}

function renderProviders(openId) {
  const wrap = $('providers-list');
  wrap.innerHTML = '';
  if (!providersState.length) {
    wrap.appendChild(el('p', 'prov-empty', '还没配服务，点下面「添加服务」加一个。'));
    return;
  }
  providersState.forEach((prov, idx) => {
    const head = el('div', 'prov-head');
    head.appendChild(el('span', 'prov-order', `${idx + 1}`));
    head.appendChild(el('span', 'prov-name', prov.name || '未命名服务'));
    head.appendChild(el('span', 'prov-model', prov.model || prov.baseURL || ''));
    if (idx === 0) head.appendChild(el('span', 'tag first', '首选'));
    head.appendChild(el('span', 'tag', prov.apiKey ? 'Key 已存' : '缺 Key'));
    const mkBtn = (label, fn, disabled) => {
      const b = el('button', 'mini-btn', label);
      b.type = 'button'; b.disabled = Boolean(disabled);
      b.addEventListener('click', fn);
      return b;
    };
    const move = async (delta) => {
      const j = idx + delta;
      [providersState[j], providersState[idx]] = [providersState[idx], providersState[j]];
      try { await persistProviders(); renderProviders(null); setStatus('顺序存好了，排第一的先用'); }
      catch (err) { setStatus(String(err.message || err), true); }
    };
    head.appendChild(mkBtn('上移', () => move(-1), idx === 0));
    head.appendChild(mkBtn('下移', () => move(1), idx >= providersState.length - 1));
    head.appendChild(mkBtn('测试', (ev) => {
      const btn = ev.currentTarget;
      btn.disabled = true;
      // 结果写进本卡片底部的专区（用户指定）：原来写到页面最底部的
      // 全局状态行，点了测试要滚到底才看得见。
      const out = $('test-result');
      out.classList.remove('error');
      out.textContent = `正在测「${prov.name || '未命名服务'}」…`;
      testProvider(prov, (msg, isErr) => {
        out.textContent = `「${prov.name || '未命名服务'}」${msg}`;
        out.classList.toggle('error', Boolean(isErr));
        btn.disabled = false;
      });
    }));
    head.appendChild(mkBtn(openId === prov.id ? '收起' : '编辑', () => renderProviders(openId === prov.id ? null : prov.id)));
    head.appendChild(mkBtn('删除', async () => {
      providersState.splice(idx, 1);
      try { await persistProviders(); renderProviders(null); setStatus('删掉了'); }
      catch (err) { setStatus(String(err.message || err), true); }
    }));
    wrap.appendChild(head);
    if (openId !== prov.id) return;

    const form = el('div', 'prov-form');
    const fields = [
      ['name', '服务名称', 'text', prov.name || '', '随便起个名，方便你认'],
      ['baseURL', '接口地址', 'url', prov.baseURL || '', 'https://api.example.com/v1'],
      ['model', '模型', 'text', prov.model || '', 'gpt-4o-mini'],
      ['apiKey', 'API Key', 'password', '', prov.apiKey ? '已存在本机，留空就不改' : '只存这台设备，不上传'],
    ];
    const inputs = {};
    for (const [key, label, type, val, ph] of fields) {
      const row = el('div', 'fld');
      const lab = el('label', '', label);
      lab.htmlFor = `prov-${prov.id}-${key}`;
      const input = document.createElement('input');
      input.id = `prov-${prov.id}-${key}`;
      input.type = type; input.value = val; input.placeholder = ph; input.autocomplete = 'off';
      inputs[key] = input;
      row.append(lab, input);
      form.appendChild(row);
    }
    const formValues = () => ({
      id: prov.id,
      name: inputs.name.value.trim(),
      baseURL: inputs.baseURL.value.trim(),
      model: inputs.model.value.trim(),
      apiKey: inputs.apiKey.value.trim() || prov.apiKey || '',
    });
    const actions = el('div', 'card-actions');
    const testBtn = el('button', 'btn-ghost', '测试连接');
    testBtn.type = 'button';
    const testOut = el('span', 'test-out', '');
    testBtn.addEventListener('click', () => {
      // 测表单里的当前值（含未保存的修改）；Key 留空则用已存的。
      testOut.textContent = '测试中…';
      testProvider(formValues(), (msg) => { testOut.textContent = msg; });
    });
    const save = el('button', 'btn-primary', '保存服务');
    save.type = 'button';
    save.addEventListener('click', async () => {
      try {
        Object.assign(prov, formValues(), { name: inputs.name.value.trim() || '未命名服务' });
        delete prov._draft; // 保存过就不再是草稿
        await persistProviders();
        renderProviders(null); // 存好即折叠
        setStatus('存好了，已自动折叠。翻译时按列表顺序用，前面的失效自动换下一个');
      } catch (err) { setStatus(String(err.message || err), true); }
    });
    const cancel = el('button', 'btn-ghost', '取消');
    cancel.type = 'button';
    cancel.addEventListener('click', () => {
      // 取消一个从未保存的草稿：直接从列表里拿掉，不然会留下一条
      // 「未命名服务 / 缺 Key」的幽灵条目。
      if (prov._draft) providersState = providersState.filter((p) => p !== prov);
      renderProviders(null);
    });
    actions.append(testBtn, save, cancel, testOut);
    form.appendChild(actions);
    wrap.appendChild(form);
  });
}

// ---- 其余设置 ----

async function init() {
  try {
    const s = await getSettings();
    providersState = (s.translate.providers || []).map((x) => ({ ...x }));
    renderProviders(null);
    $('target-lang').value = s.translate.targetLang || 'zh-CN';
    $('floating-btn').checked = Boolean(s.ui && s.ui.floatingButton);
    $('toggle-mod').value = String(s.translate.toggleModifier || 'alt').toLowerCase();
    $('toggle-key').value = String(s.translate.toggleKey || 't').toUpperCase();
    $('key-dec').value = String(s.videoSpeed.keys.decrease || '').toUpperCase();
    $('key-toggle').value = String(s.videoSpeed.keys.toggle || '').toUpperCase();
    $('key-inc').value = String(s.videoSpeed.keys.increase || '').toUpperCase();
    $('preset-rules').checked = Boolean(s.hider.presetRulesEnabled);
    renderRules(s.hider.rulesByDomain || {});
  } catch (err) { setStatus(String(err.message || err), true); }
}

$('p-add').addEventListener('click', () => {
  const prov = { id: `provider-${Date.now()}`, name: '', baseURL: '', model: '', apiKey: '', _draft: true };
  providersState.push(prov);
  renderProviders(prov.id);
});
// Alt+N 是悬浮窗开关（manifest 命令，浏览器层消费）：页面翻译键设成
// 同一组合永远轮不到内容脚本触发，必须拦下并说清。
function toggleComboConflicts(mod, key) {
  return String(mod).toLowerCase() === 'alt' && String(key).toLowerCase() === 'n';
}
$('toggle-key').addEventListener('change', async (e) => {
  const v = e.target.value.trim().toLowerCase();
  e.target.value = (v || 't').toUpperCase();
  if (toggleComboConflicts($('toggle-mod').value, v || 't')) {
    setStatus('Alt+N 是悬浮窗开关，翻译键不能和它用同一个组合', true);
    const s = await getSettings();
    e.target.value = String(s.translate.toggleKey || 't').toUpperCase();
    return;
  }
  try { await setSettings({ translate: { toggleKey: v || 't' } }); setStatus('快捷键存好了，刷新网页后生效'); }
  catch (err) { setStatus(String(err.message || err), true); }
});
$('toggle-mod').addEventListener('change', async (e) => {
  if (toggleComboConflicts(e.target.value, $('toggle-key').value)) {
    setStatus('Alt+N 是悬浮窗开关，翻译键不能和它用同一个组合', true);
    const s = await getSettings();
    e.target.value = String(s.translate.toggleModifier || 'alt').toLowerCase();
    return;
  }
  try { await setSettings({ translate: { toggleModifier: e.target.value } }); setStatus('快捷键存好了，刷新网页后生效'); }
  catch (err) { setStatus(String(err.message || err), true); }
});
$('floating-btn').addEventListener('change', async (e) => {
  try {
    await setSettings({ ui: { floatingButton: e.target.checked } });
    setStatus(e.target.checked ? '页面悬浮按钮已开启，打开的网页右侧会显示按钮' : '页面悬浮按钮已关闭，仅在右上角插件栏使用');
  } catch (err) { setStatus(String(err.message || err), true); }
});
$('target-lang').addEventListener('change', async (e) => {
  try { await setSettings({ translate: { targetLang: e.target.value } }); setStatus('存好了'); }
  catch (err) { setStatus(String(err.message || err), true); }
});
$('keys-save').addEventListener('click', async () => {
  try {
    const keys = {
      decrease: $('key-dec').value.toLowerCase() || 'a',
      toggle: $('key-toggle').value.toLowerCase() || 's',
      increase: $('key-inc').value.toLowerCase() || 'd',
    };
    if (new Set([keys.decrease, keys.toggle, keys.increase]).size !== 3) {
      setStatus('三个键位不能重复：减速、切换、加速要各用一个不同的键', true);
      return;
    }
    await setSettings({ videoSpeed: { keys } });
    setStatus('键位存好了，刷新网页后生效');
  } catch (err) { setStatus(String(err.message || err), true); }
});

// 隐藏规则逐条渲染、逐条可删：点错一条不用清掉全部重来。
function renderRules(byDomain) {
  const box = $('rules-view');
  box.innerHTML = '';
  const domains = Object.keys(byDomain || {}).filter((d) => (byDomain[d] || []).length);
  if (!domains.length) {
    const p = document.createElement('p');
    p.className = 'row-desc';
    p.textContent = '还没有按网站保存的规则。在网页上点「隐藏元素」选中的会记在这里。';
    box.appendChild(p);
    return;
  }
  for (const domain of domains) {
    const head = document.createElement('div');
    head.className = 'row';
    const ht = document.createElement('span');
    ht.className = 'row-title';
    ht.textContent = domain;
    head.appendChild(ht);
    box.appendChild(head);
    (byDomain[domain] || []).forEach((sel, idx) => {
      const row = document.createElement('div');
      row.className = 'row';
      const t = document.createElement('span');
      t.className = 'row-text';
      const code = document.createElement('code');
      code.textContent = sel;
      t.appendChild(code);
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'btn-ghost';
      del.textContent = '删除';
      del.addEventListener('click', async () => {
        try {
          const fresh = await getSettings();
          const map = { ...((fresh.hider && fresh.hider.rulesByDomain) || {}) };
          const list = [...(map[domain] || [])];
          list.splice(idx, 1);
          if (list.length) map[domain] = list; else delete map[domain];
          await setSettings({ hider: { rulesByDomain: map } });
          renderRules(map);
          setStatus('删了这一条，刷新网页后生效');
        } catch (err) { setStatus(String(err.message || err), true); }
      });
      row.appendChild(t);
      row.appendChild(del);
      box.appendChild(row);
    });
  }
}

$('preset-rules').addEventListener('change', async (e) => {
  try { await setSettings({ hider: { presetRulesEnabled: e.target.checked } }); setStatus('存好了'); }
  catch (err) { setStatus(String(err.message || err), true); }
});
$('rules-clear').addEventListener('click', async () => {
  try {
    await setSettings({ hider: { rulesByDomain: {} } });
    renderRules({});
    setStatus('隐藏规则全清了，之前藏的东西刷新后会回来');
  } catch (err) { setStatus(String(err.message || err), true); }
});
init();
