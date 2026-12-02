import test from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

import { generateSelector, isSafeSelector, cssEscape, PRESET_SELECTORS } from '../src/features/hider/hider.js';
import { nextRate, toggleRate, clampRate, isEditableTarget, speedKeyAction, shouldHandleSpeedKey } from '../src/features/video/speed.js';
import { classifyResource, dedupeResources } from '../src/features/media/sniffer.js';
import { skeletonKey, stripTokenLiterals, dropStrayTokens, ensureFinalPunctuation, detectUnitLang, unitTargetFor, effectiveEngine, contrastRatio, readableColor, parseColor } from '../src/features/translate/translate.js';
import { parseBatchResponse, parseBatchFull, buildBatchUserMsg, stripLeak, callWithFailover, orderedProviders, languageName } from '../src/features/translate/providers.js';
import { toTraditional, toSimplified, convertScript, S2T_SIZE } from '../src/features/translate/zhconvert.js';
import { parseGtxResponse, googleTranslateUnit } from '../src/features/translate/google.js';
import { DEFAULT_SETTINGS, mergeSettings, migrateSettings } from '../src/core/settings.js';




test('hider: selector generation from descriptor', () => {
  assert.equal(generateSelector({ tagName: 'DIV', id: 'ad-top', classList: [] }), '#ad-top');
  // v0.1.35：数字开头的 id/class 必须转义，否则选择器在浏览器里 SyntaxError；
  // 选择器组与通配一律不安全（能藏空整站）。
  assert.equal(generateSelector({ tagName: 'DIV', id: '123-ad', classList: [] }), '#\\31 23-ad');
  assert.equal(cssEscape('2xl:hidden'), '\\32 xl\\:hidden');
  assert.equal(isSafeSelector('body, div'), false);
  assert.equal(isSafeSelector('html *'), false);
  assert.equal(isSafeSelector('div.foo'), true);
  // v0.1.36：属性选择器里的 *= 不是通配——预置规则四条必须全过安全闸
  //（v0.1.35 的闸误杀了其中三条）。
  assert.equal(isSafeSelector('[class*="ad-banner"]'), true);
  assert.ok(PRESET_SELECTORS.every((x) => isSafeSelector(x)), 'all preset selectors pass the safety gate');
  assert.equal(generateSelector({ tagName: 'SPAN', classList: ['price', 'big'] }), 'span.price.big');
  assert.equal(
    generateSelector({ tagName: 'P', classList: [], nthOfType: 2, parent: { tagName: 'DIV', id: 'main', classList: [] } }),
    '#main > p:nth-of-type(2)',
  );
});

test('hider: unsafe selectors are rejected', () => {
  assert.equal(isSafeSelector('div'), false);
  assert.equal(isSafeSelector('section'), false);
  assert.equal(isSafeSelector('*'), false);
  assert.equal(isSafeSelector(''), false);
  assert.equal(isSafeSelector('div.css-175oi2r'), true);
  assert.equal(isSafeSelector('#ad-top'), true);
  assert.equal(isSafeSelector('#main > p:nth-of-type(2)'), true);
});

test('speed: rate calculation, clamping and S toggle', () => {
  assert.equal(nextRate(1.0, 0.1), 1.1);
  assert.equal(nextRate(1.0, -0.1), 0.9);
  assert.equal(nextRate(4.0, 0.1), 4.0);
  // v0.1.33：倍速键命中判定（命中即吞事件覆盖站点快进/快退，逻辑在 speed.js 的捕获监听）。
  const keys = { decrease: 'a', toggle: 's', increase: 'd' };
  assert.equal(speedKeyAction('a', keys), 'decrease');
  assert.equal(speedKeyAction('D', keys), 'increase');
  assert.equal(speedKeyAction('s', keys), 'toggle');
  assert.equal(speedKeyAction('j', keys), null);
  assert.equal(speedKeyAction('', keys), null);
  // v0.1.35：倍速键适用范围——带 Shift、无 video、输入框里都不得吞键。
  assert.equal(shouldHandleSpeedKey({ key: 'a', shiftKey: true, editable: false, hasVideo: true }, keys), null);
  assert.equal(shouldHandleSpeedKey({ key: 'a', editable: false, hasVideo: false }, keys), null);
  assert.equal(shouldHandleSpeedKey({ key: 'a', editable: true, hasVideo: true }, keys), null);
  assert.equal(shouldHandleSpeedKey({ key: 'a', editable: false, hasVideo: true }, keys), 'decrease');
  // v0.1.34：倍速全局共享——speed.js 监听存储变化跨标签/框架实时同步；
  // 子框架脚本也要初始化倍速，嵌入播放器跟同一倍率。
  const speedSrc = readFileSync(new URL('../src/features/video/speed.js', import.meta.url), 'utf8');
  assert.ok(speedSrc.includes('chrome.storage.onChanged'), 'speed sync listens to storage changes');
  const frameSrc = readFileSync(new URL('../src/content/frame-media.js', import.meta.url), 'utf8');
  assert.ok(frameSrc.includes('initVideoSpeed'), 'subframes init video speed');
  assert.equal(nextRate(0.1, -0.1), 0.1);
  assert.equal(clampRate(1.25), 1.3);
  assert.deepEqual(toggleRate(1.5, 1.0), { rate: 1.0, lastRate: 1.5 });
  assert.deepEqual(toggleRate(1.0, 1.5), { rate: 1.5, lastRate: 1.5 });
  assert.equal(isEditableTarget({ tagName: 'INPUT', isContentEditable: false }), true);
  assert.equal(isEditableTarget({ tagName: 'DIV', isContentEditable: true }), true);
  assert.equal(isEditableTarget({ tagName: 'DIV', isContentEditable: false }), false);
});

test('sniffer: classify and dedupe media resources', () => {
  assert.deepEqual(classifyResource('https://cdn.example.com/v.mp4?x=1').format, 'mp4');
  assert.equal(classifyResource('https://cdn.example.com/list.m3u8').kind, 'stream');
  assert.equal(classifyResource('https://cdn.example.com/manifest.mpd').format, 'dash');
  assert.equal(classifyResource('https://example.com/page.html'), null);
  assert.equal(classifyResource('blob:https://example.com/abc'), null);
  assert.equal(dedupeResources(['https://a.com/v.mp4', 'https://a.com/v.mp4', 'https://a.com/a.mp3']).length, 2);
  const yt = classifyResource('https://rr1.googlevideo.com/videoplayback?expire=1&mime=video%2Fmp4&itag=137');
  assert.equal(yt.kind, 'segment'); // v0.1.29 起 mime 参数资源归分段
  assert.equal(yt.format, 'mp4');
  assert.equal(classifyResource('https://cdn.example.com/play?file=x.m3u8&token=1').kind, 'stream');
});

test('translate: skeleton key and batch parsing', () => {
  assert.equal(skeletonKey('see [[L0]] and @user #tag https://x.com/a'), 'seeand');
  const parsed = parseBatchResponse('@@0 OK\n你好世界\n@@1 OK\n第二段译文', [0, 1]);
  assert.equal(parsed.get(0), '你好世界');
  assert.equal(parsed.get(1), '第二段译文');
});

test('providers: failover follows list order', async () => {
  const settings = { translate: { providers: [
    { id: 'p1', name: 'bad', baseURL: 'https://bad.example/v1', apiKey: 'k1', model: 'm' },
    { id: 'p2', name: 'good', baseURL: 'https://good.example/v1', apiKey: 'k2', model: 'm' },
  ] } };
  assert.deepEqual(orderedProviders(settings).map((x) => x.id), ['p1', 'p2']);
  const fetchImpl = async (url) => {
    if (url.startsWith('https://bad.example')) return { ok: false, status: 500, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'from-good' } }] }) };
  };
  const r = await callWithFailover(settings, [{ role: 'user', content: 'x' }], fetchImpl);
  assert.equal(r.text, 'from-good');
  assert.equal(r.provider.id, 'p2');
});

test('providers: batch protocol hardening (flip-for-x prompts)', () => {
  // Echoed input headers are accepted instead of dropping the unit.
  const echoed = parseBatchResponse('@@0 into Simplified Chinese\n你好世界\n@@1 OK\n第二段', [0, 1]);
  assert.equal(echoed.get(0), '你好世界');
  assert.equal(echoed.get(1), '第二段');
  // A translated copy of the trailing reminder is stripped from the last unit.
  const leaked = parseBatchResponse('@@0 OK\n正文内容（Header first: "@@0 OK". Then unit 0 in Simplified Chinese.）', [0]);
  assert.equal(leaked.get(0), '正文内容');
  assert.equal(stripLeak('abc\nHeader first: "@@3 OK" then unit 3'), 'abc');
  // The user message carries the per-unit reminder trailer.
  const msg = buildBatchUserMsg([{ id: 0, text: 'Hello', langName: 'Simplified Chinese' }]);
  assert.match(msg, /^@@0 into Simplified Chinese\nHello/);
  assert.match(msg, /Header first: "@@0 OK"\. Then unit 0 in Simplified Chinese\./);
});

test('translate: token literals never survive to the reader', () => {
  assert.equal(stripTokenLiterals('[[L0]][[L1]]已关注 [[L12]] 正文'), '已关注  正文');
  assert.equal(stripTokenLiterals('no tokens here'), 'no tokens here');
  assert.equal(dropStrayTokens('a [[L0]] b [[L2]] c', 1), 'a [[L0]] b  c');
  assert.equal(dropStrayTokens('a [[L0]] b [[L1]] c', 2), 'a [[L0]] b [[L1]] c');
});

test('translate: dropped final punctuation is restored (user-reported)', () => {
  // The reported case: source ends with a period, model drops it.
  assert.equal(ensureFinalPunctuation('The records raise a serious question.', '这些记录提出了一个严肃的问题', 'zh-CN'), '这些记录提出了一个严肃的问题。');
  // Already punctuated -> untouched.
  assert.equal(ensureFinalPunctuation('The records raise a serious question.', '这些记录提出了一个严肃的问题。', 'zh-CN'), '这些记录提出了一个严肃的问题。');
  assert.equal(ensureFinalPunctuation('Is this real?', '这是真的吗', 'zh-CN'), '这是真的吗？');
  assert.equal(ensureFinalPunctuation('Watch out!', '小心', 'zh-CN'), '小心！');
  // Closing quote after the mark still counts as punctuated.
  assert.equal(ensureFinalPunctuation('He said "stop."', '他说"停。"', 'zh-CN'), '他说"停。"');
  // Source without sentence-final punctuation -> translation left alone.
  assert.equal(ensureFinalPunctuation('Post your reply', '发表你的回复', 'zh-CN'), '发表你的回复');
  assert.equal(ensureFinalPunctuation('Breaking news:', '突发新闻', 'zh-CN'), '突发新闻');
  // Into English: CJK marks become Latin marks.
  assert.equal(ensureFinalPunctuation('这条帖子需要翻译。', 'This post needs translating', 'en'), 'This post needs translating.');
  assert.equal(ensureFinalPunctuation('真的吗？', 'Really', 'en'), 'Really?');
  // Ellipsis.
  assert.equal(ensureFinalPunctuation('And then…', '然后', 'zh-CN'), '然后……');
  // End-to-end with the batch parser, exactly as runBatch composes them:
  const parsed = parseBatchResponse('@@0 OK\n这些记录提出了一个严肃的问题\n@@1 OK\n第二段也没有句号', [0, 1]);
  assert.equal(ensureFinalPunctuation('The records raise a serious question.', parsed.get(0), 'zh-CN'), '这些记录提出了一个严肃的问题。');
  assert.equal(ensureFinalPunctuation('Second one ends here.', parsed.get(1), 'zh-CN'), '第二段也没有句号。');
});


test('manifest: toolbar popup with Alt+N (_execute_action), no side panel, version 0.1.45', async () => {
  const { readFile } = await import('node:fs/promises');
  const m = JSON.parse(await readFile(new URL('../manifest.json', import.meta.url), 'utf8'));
  assert.equal(m.version, '0.1.47');
  assert.equal(m.side_panel, undefined);
  assert.ok(!m.permissions.includes('sidePanel'));
  assert.equal(m.action.default_popup, 'src/ui/popup.html');
  assert.equal(m.commands._execute_action.suggested_key.default, 'Alt+N');
  // v0.1.32：翻译快捷键默认 Alt+T；子框架媒体观察脚本注册（all_frames）。
  assert.equal(m.commands['toggle-translate'].suggested_key.default, 'Alt+T');
  const frameScript = m.content_scripts.find((cs) => cs.all_frames);
  assert.ok(frameScript && frameScript.js.includes('src/content/frame-media.js'));
});

test('translate: per-unit direction decisions (flip-style switches)', () => {
  assert.equal(detectUnitLang('Hello world this is a post', ''), 'en');
  assert.equal(detectUnitLang('这是一条中文帖子', ''), 'zh');
  assert.equal(detectUnitLang('これはテストです', ''), 'ja');
  const cfg = { targetLang: 'zh-CN', directions: { toTarget: true, fromTarget: false } };
  assert.deepEqual(unitTargetFor('Hello world this is a post', '', cfg), { code: 'zh-CN', name: 'Simplified Chinese' });
  assert.equal(unitTargetFor('这是一条中文帖子', '', cfg), null); // already Chinese, reverse off
  assert.deepEqual(unitTargetFor('这是一条中文帖子', '', { ...cfg, directions: { toTarget: true, fromTarget: true } }), { code: 'en', name: 'English' });
  assert.equal(unitTargetFor('Hello world this is a post', '', { ...cfg, directions: { toTarget: false, fromTarget: false } }), null);
  // Japanese is foreign content for a Chinese target (script detection separates it).
  assert.deepEqual(unitTargetFor('これはテストです', '', cfg), { code: 'zh-CN', name: 'Simplified Chinese' });
  // Regression (Reddit, user report): the page's interface language leaks in
  // via <html lang="zh-CN"> and must NOT reclassify English posts as Chinese.
  assert.equal(detectUnitLang('Hello world this is a post', 'zh-CN'), 'en');
  assert.deepEqual(unitTargetFor('Hello world this is a post', 'zh-CN', cfg), { code: 'zh-CN', name: 'Simplified Chinese' });
  // The mirror image: Chinese text on an English-lang page is still Chinese.
  assert.equal(detectUnitLang('这是一条中文帖子', 'en'), 'zh');
  assert.equal(unitTargetFor('这是一条中文帖子', 'en', cfg), null);
  // Kanji-only Japanese still defers to the lang attribute.
  assert.equal(detectUnitLang('東京の天気は晴れです', 'ja'), 'ja');
  assert.equal(detectUnitLang('政府発表', 'ja'), 'ja');
  assert.equal(detectUnitLang('政府发布', 'zh-CN'), 'zh');
});

test('translate: abuse verdicts parse from BLOCK headers', () => {
  const full = parseBatchFull('@@0 OK\n正常内容\n@@1 BLOCK\n谩骂内容', [0, 1]);
  assert.equal(full.get(0).abusive, false);
  assert.equal(full.get(0).text, '正常内容');
  assert.equal(full.get(1).abusive, true);
  assert.equal(full.get(1).text, '谩骂内容');
  const msg = buildBatchUserMsg([{ id: 1, text: 'x', langName: 'English' }], { block: true });
  assert.match(msg, /unless unit 1 is a personal attack/);
});

test('zhconvert: simplified <-> traditional common pairs', () => {
  assert.ok(S2T_SIZE > 400);
  assert.equal(toTraditional('这是中国的一个测试'), '這是中國的一個測試');
  assert.equal(toSimplified('這是中國的一個測試'), '这是中国的一个测试');
  assert.equal(convertScript('学习汉语', 'trad'), '學習漢語');
  assert.equal(convertScript('學習漢語', 'simp'), '学习汉语');
  assert.equal(convertScript('学习汉语', 'off'), '学习汉语');
});

test('google engine: gtx response parsing and token-safe unit translation', async () => {
  assert.equal(parseGtxResponse([[['你好', 'Hello', null, null, 1], ['世界', 'world', null, null, 1]], null, 'en']), '你好世界');
  const fetchImpl = async (url) => {
    const q = new URL(url).searchParams.get('q');
    return { ok: true, status: 200, json: async () => [[[q.trim() === 'Hello' ? '你好 ' : '链接', q]]] };
  };
  const out = await googleTranslateUnit('Hello [[L0]]', 'zh-CN', fetchImpl, new Map());
  assert.equal(out, '你好 [[L0]]');
  assert.equal(effectiveEngine({ translate: { engine: 'google' } }), 'google');
  assert.equal(effectiveEngine({ translate: {} }), 'google'); // no providers -> keyless default
  assert.equal(effectiveEngine({ translate: { providers: [{ id: 'a', baseURL: 'https://x/v1', apiKey: 'k', model: 'm' }] } }), 'ai');
});

test('translate: translation color can never blend into the background', () => {
  assert.deepEqual(parseColor('rgb(15, 20, 25)'), [15, 20, 25, 1]);
  assert.deepEqual(parseColor('rgba(0, 0, 0, 0.5)'), [0, 0, 0, 0.5]);
  assert.ok(contrastRatio('rgb(0, 0, 0)', 'rgb(255, 255, 255)') > 20);
  assert.ok(contrastRatio('rgb(145, 152, 161)', 'rgb(13, 17, 23)') > 4); // GitHub dark muted on canvas
  // The X/GitHub failure: container ink sampled on a dark page.
  assert.equal(readableColor('rgb(15, 20, 25)', 'rgb(0, 0, 0)'), 'rgb(233, 235, 238)');
  // Light text sampled on a light page flips dark.
  assert.equal(readableColor('rgb(240, 240, 240)', 'rgb(255, 255, 255)'), 'rgb(17, 20, 24)');
  // A readable pair passes through untouched.
  assert.equal(readableColor('rgb(145, 152, 161)', 'rgb(13, 17, 23)'), 'rgb(145, 152, 161)');
  assert.equal(readableColor('rgb(31, 35, 40)', 'rgb(255, 255, 255)'), 'rgb(31, 35, 40)');
});

test('settings: defaults and deep merge', () => {
  assert.equal(DEFAULT_SETTINGS.videoSpeed.keys.decrease, 'a');
  assert.equal(DEFAULT_SETTINGS.videoSpeed.keys.increase, 'd');
  // 没有功能开关：一切常开；旧版本存下的 features 整块在迁移时丢弃。
  assert.equal('features' in DEFAULT_SETTINGS, false);
  const migrated = migrateSettings({ features: { ai: false }, translate: { targetLang: 'en', mode: 'bilingual' } });
  assert.equal('features' in migrated, false);
  assert.equal(migrated.translate.targetLang, 'en');
  // v0.1.27 起只有覆盖式翻译：旧的 mode 设置在迁移时丢弃、默认值里也没有。
  assert.equal('mode' in migrated.translate, false);
  assert.equal('mode' in DEFAULT_SETTINGS.translate, false);
  const merged = mergeSettings(structuredClone(DEFAULT_SETTINGS), { translate: { targetLang: 'en' } });
  assert.equal(merged.translate.targetLang, 'en');
  assert.deepEqual(DEFAULT_SETTINGS.translate.autoSites, []);
  assert.equal(DEFAULT_SETTINGS.translate.toggleKey, 't');
  assert.equal(DEFAULT_SETTINGS.translate.toggleModifier, 'alt');
  // v0.1.32 迁移：旧默认组合 Alt+F 迁到 T；自选的 Ctrl+F 不动。
  assert.equal(migrateSettings({ translate: { toggleKey: 'f', toggleModifier: 'alt' } }).translate.toggleKey, 't');
  assert.equal(migrateSettings({ translate: { toggleKey: 'f', toggleModifier: 'ctrl' } }).translate.toggleKey, 'f');
  const withSite = mergeSettings(structuredClone(DEFAULT_SETTINGS), { translate: { autoSites: ['x.com'] } });
  assert.deepEqual(withSite.translate.autoSites, ['x.com']);
});

test('detectUnitLang: short Latin word leniency only when opted in', () => {
  // 整页路径：单个英文词证据不足，听界面语言（中文界面判中文，不翻）。
  assert.equal(detectUnitLang('Congratulations!', 'zh-CN'), 'zh');
  assert.equal(detectUnitLang('Shorts', 'zh-CN'), 'zh');
  // 拆解路径：长词或带句末标点的短评论判外文；界面保留词仍受保护。
  assert.equal(detectUnitLang('Congratulations!', 'zh-CN', { shortLatinWord: true }), 'en');
  assert.equal(detectUnitLang('Incredible', 'zh-CN', { shortLatinWord: true }), 'en');
  assert.equal(detectUnitLang('Bravo!', 'zh-CN', { shortLatinWord: true }), 'en');
  assert.equal(detectUnitLang('Shorts', 'zh-CN', { shortLatinWord: true }), 'zh');
  assert.equal(detectUnitLang('News', 'zh-CN', { shortLatinWord: true }), 'zh');
});

test('zhconvert majority readings + google chunking (v0.1.36)', async () => {
  const { toTraditional } = await import('../src/features/translate/zhconvert.js');
  // 多数义项优先：只/制在常用词里不变，饥用飢不用饑。
  assert.equal(toTraditional('只能'), '只能');
  assert.equal(toTraditional('制度'), '制度');
  assert.equal(toTraditional('饥饿'), '飢餓');
  assert.equal(toTraditional('种类'), '種類');
  assert.equal(toTraditional('团队'), '團隊');
  const { splitForGoogle } = await import('../src/features/translate/google.js');
  const long = '这是一个句子。'.repeat(200);
  const parts = splitForGoogle(long);
  assert.ok(parts.length > 1 && parts.every((p) => p.length <= 800));
  assert.equal(parts.join(''), long);
});

test('usernames and timestamps are never sent for translation (v0.1.37)', async () => {
  const tr = await import('../src/features/translate/translate.js');
  const cfg = { targetLang: 'zh-CN', directions: { toTarget: true, fromTarget: false } };
  for (const x of ['alice_dev', '2h', '1h', '3 分钟前', '@alice_dev', '2024', 'hello_world']) {
    assert.equal(tr.unitTargetFor(x, 'en', cfg), null, x);
  }
  assert.ok(tr.unitTargetFor('This is a real comment', 'en', cfg), 'real prose still translates');
});

test('free engine: Google unreachable falls back to Microsoft, sticky afterwards (v0.1.37)', async () => {
  const g = await import('../src/features/translate/google.js');
  const ms = await import('../src/features/translate/microsoft.js');
  assert.equal(ms.msTl('zh-CN'), 'zh-Hans');
  assert.equal(ms.parseMsResponse([{ translations: [{ text: '你好' }] }]), '你好');
  const seen = [];
  const fakeFetch = async (url) => {
    seen.push(url);
    if (url.includes('googleapis')) throw new Error('unreachable');
    if (url.includes('edge.microsoft.com')) return { ok: true, text: async () => 'jwt' };
    return { ok: true, json: async () => [{ translations: [{ text: '微软译文' }] }] };
  };
  assert.equal(await g.freeTranslateText('Hello', 'zh-CN', fakeFetch), '微软译文');
  seen.length = 0;
  assert.equal(await g.freeTranslateText('Hello', 'zh-CN', fakeFetch), '微软译文');
  assert.ok(!seen.some((u) => u.includes('googleapis')), 'sticky: working channel goes first');
});

test('persistent tx cache hydrates from storage (v0.1.38)', async () => {
  const store = new Map([['nexoraTxCacheV1', [['ai\u0001Simplified Chinese\u0001off\u00010\u0001Hello', '你好']]]]);
  globalThis.chrome = { storage: { local: { get: async (k) => ({ [k]: store.get(k) }), set: async () => {} } } };
  try {
    const tr = await import('../src/features/translate/translate.js');
    assert.ok((await tr.hydrateTxCache()) >= 1, 'hydrated entries counted');
  } finally { delete globalThis.chrome; }
});

test('snapshot button embeds into xgplayer control bar (v0.1.41)', async () => {
  const snap = readFileSync(new URL('../src/features/video/snapshot.js', import.meta.url), 'utf8');
  assert.ok(snap.includes("closest('.xgplayer, [class*=\"xgplayer\"]')"), 'xgplayer root branch present');
  assert.ok(snap.includes("querySelector('.xgplayer-controls, .xgplayer-control-bar')"), 'embeds into the control bar');
  assert.ok(snap.includes('[class*=\"bpx-player\"], .xgplayer'), 'xgplayer counts as a known player for the button gate');
});

test('settings: ui floating button defaults', async () => {
  const { loadSettings } = await import('../src/core/settings.js');
  const s = await loadSettings();
  assert.equal(s.ui.floatingButton, false);
  assert.equal(s.ui.floatingSide, 'right');
});

test('glossary: GitHub UI labels translate accurately without touching prose or other sites', async () => {
  const { lookupSiteGlossary } = await import('../src/features/translate/glossary.js');
  const { isNonLinguistic } = await import('../src/features/translate/translate.js');
  assert.equal(lookupSiteGlossary('Issues', 'zh-CN', 'github.com'), '议题 (Issues)');
  assert.equal(lookupSiteGlossary('Pull requests', 'zh-CN', 'github.com'), '拉取请求 (PR)');
  assert.equal(lookupSiteGlossary('Actions', 'zh-CN', 'github.com'), '自动化 (Actions)');
  assert.equal(lookupSiteGlossary('Fork', 'zh-CN', 'github.com'), '派生 (Fork)');
  assert.equal(lookupSiteGlossary('Packages', 'zh-CN', 'github.com'), '软件包');
  assert.equal(lookupSiteGlossary('Repositories 10', 'zh-CN', 'github.com'), '仓库 10');
  assert.equal(lookupSiteGlossary('Stars 30', 'zh-CN', 'github.com'), '标星 30');
  assert.equal(lookupSiteGlossary('5 followers', 'zh-CN', 'github.com'), '5 粉丝');
  assert.equal(lookupSiteGlossary('134 contributions in the last year', 'zh-CN', 'github.com'), '过去一年共 134 次贡献');
  assert.equal(lookupSiteGlossary('Customize your pins', 'zh-CN', 'github.com'), '自定义置顶项目');
  assert.equal(lookupSiteGlossary('Mar', 'zh-CN', 'github.com'), '3月');
  assert.equal(lookupSiteGlossary('May', 'zh-CN', 'github.com'), '5月');
  assert.equal(lookupSiteGlossary('HTML', 'zh-CN', 'github.com'), 'HTML');
  assert.equal(lookupSiteGlossary('TypeScript', 'zh-CN', 'github.com'), 'TypeScript');
  assert.equal(lookupSiteGlossary('Blame', 'zh-CN', 'gist.github.com'), '逐行追溯');
  assert.equal(lookupSiteGlossary('[[L0]] Raw', 'zh-CN', 'github.com'), '[[L0]] 源文件');
  assert.equal(lookupSiteGlossary('Issues', 'en', 'github.com'), null);
  assert.equal(lookupSiteGlossary('Issues', 'zh-CN', 'example.com'), null);
  assert.equal(lookupSiteGlossary('Please open an issue for this bug.', 'zh-CN', 'github.com'), null);
  assert.equal(isNonLinguistic('sd-net-studio'), true);
  assert.equal(isNonLinguistic('readest/readest'), true);
  const { detectUnitLang } = await import('../src/features/translate/translate.js');
  assert.equal(detectUnitLang('用 Java 和 Python 开发', 'en'), 'zh');
  assert.equal(lookupSiteGlossary('Java', 'zh-CN', 'github.com'), 'Java');
  assert.equal(lookupSiteGlossary('Python', 'zh-CN', 'github.com'), 'Python');
});

