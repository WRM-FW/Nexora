// 媒体嗅探分类 + HLS 列表解析/合并编排（v0.1.29 猫抓式列表）。
// 真转封装（mux.js）在浏览器里验，这里用假 muxjs 验编排逻辑。
import test from 'node:test';
import assert from 'node:assert/strict';

const S = await import('../src/features/media/sniffer.js');
const H = await import('../src/features/media/hls.js');

test('media: classify by extension, mime param and content-type', () => {
  assert.equal(S.classifyResource('https://cdn.x.com/v/clip.mp4?t=1').kind, 'video');
  // v0.1.32：mime 分段保留完整 mime 并把 itag 写进名字，分得清音视频。
  const seg = S.classifyResource('https://rr.googlevideo.com/videoplayback?id=x&itag=137&mime=video%2Fmp4');
  assert.equal(seg.kind, 'segment');
  assert.equal(seg.mime, 'video/mp4');
  assert.ok(seg.name.includes('itag 137'));
  const aseg = S.classifyResource('https://rr.googlevideo.com/videoplayback?id=x&itag=140&mime=audio%2Fmp4');
  assert.equal(aseg.mime, 'audio/mp4');
  assert.equal(S.classifyResource('https://cdn.x.com/a/song.m4a').kind, 'audio');
  assert.equal(S.classifyResource('https://video.twimg.com/amplify/123/pl/abc.m3u8?tag=29').format, 'm3u8');
  assert.equal(S.classifyResource('https://x.com/dash/manifest.mpd').format, 'dash');
  assert.equal(S.classifyResource('https://x.com/seg-1.m4s').kind, 'segment');
  assert.equal(S.classifyResource('https://x.com/chunk.ts').kind, 'segment');
  // YouTube 式 mime 参数 = 分段，不再误标 stream
  assert.equal(S.classifyResource('https://r1.googlevideo.com/videoplayback?mime=video%2Fmp4&itag=137').kind, 'segment');
  // 无扩展名靠 Content-Type
  assert.equal(S.classifyResource('https://x.com/media/98765', 'video/mp4').kind, 'video');
  assert.equal(S.classifyResource('https://x.com/media/98765', 'application/x-mpegurl').format, 'm3u8');
  assert.equal(S.classifyResource('https://x.com/media/98765', 'audio/mpeg').kind, 'audio');
  assert.equal(S.classifyResource('https://x.com/page.html', 'text/html'), null);
  assert.equal(S.classifyResource('blob:https://x.com/uuid'), null);
});

test('media: name and size formatting', () => {
  assert.equal(S.nameForUrl('https://cdn.x.com/v/%E6%B5%8B%E8%AF%95%20clip.mp4?x=1'), '测试 clip.mp4');
  assert.equal(S.nameForUrl('https://cdn.x.com/'), 'cdn.x.com');
  assert.equal(S.formatSize(512), '512B');
  assert.equal(S.formatSize(2048), '2.0KB');
  assert.equal(S.formatSize(23.4 * 1024 * 1024), '23.4MB');
  assert.equal(S.formatSize(undefined), '');
  const r = S.classifyResource('https://cdn.x.com/v/clip.mp4');
  assert.equal(r.name, 'clip.mp4');
});

const MASTER = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360
low/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2400000,RESOLUTION=1280x720
hi/index.m3u8
`;
const MEDIA = `#EXTM3U
#EXT-X-TARGETDURATION:2
#EXTINF:2.0,
seg0.ts
#EXTINF:2.0,
seg1.ts
#EXT-X-ENDLIST
`;

test('hls: parse master picks variants, media sums duration', () => {
  const m = H.parsePlaylist(MASTER, 'https://cdn.x.com/live/master.m3u8');
  assert.equal(m.type, 'master');
  assert.equal(m.variants[0].url, 'https://cdn.x.com/live/hi/index.m3u8');
  const md = H.parsePlaylist(MEDIA, 'https://cdn.x.com/live/hi/index.m3u8');
  assert.equal(md.type, 'media');
  assert.deepEqual(md.segments, ['https://cdn.x.com/live/hi/seg0.ts', 'https://cdn.x.com/live/hi/seg1.ts']);
  assert.equal(md.duration, 4);
  assert.equal(md.encrypted, false);
  assert.throws(() => H.parsePlaylist('not a playlist', 'https://x/'), /不是有效的/);
});

function fakeFetch(map) {
  return async (url) => {
    const v = map[url];
    if (v === undefined) return { ok: false, status: 404, text: async () => '', arrayBuffer: async () => new ArrayBuffer(0) };
    if (typeof v === 'string') return { ok: true, status: 200, text: async () => v, arrayBuffer: async () => new TextEncoder().encode(v).buffer };
    return { ok: true, status: 200, text: async () => '', arrayBuffer: async () => v };
  };
}

test('hls: merge follows master, fetches in order, reports progress', async () => {
  const tsA = new Uint8Array([0x47, 1, 2]).buffer;
  const tsB = new Uint8Array([0x47, 3, 4]).buffer;
  const fetchImpl = fakeFetch({
    'https://cdn.x.com/live/master.m3u8': MASTER,
    'https://cdn.x.com/live/hi/index.m3u8': MEDIA,
    'https://cdn.x.com/live/hi/seg0.ts': tsA,
    'https://cdn.x.com/live/hi/seg1.ts': tsB,
  });
  const seen = [];
  const fakeMux = { mp4: { Transmuxer: class {
    on(ev, fn) { if (ev === 'data') this._d = fn; if (ev === 'done') this._done = fn; }
    push(u8) { seen.push(u8[1]); this._d && this._d({ initSegment: new Uint8Array([9]), data: u8 }); }
    flush() { this._done && this._done(); }
  } } };
  const progress = [];
  const out = await H.mergeHlsToMp4('https://cdn.x.com/live/master.m3u8', { fetchImpl, muxjs: fakeMux, onProgress: (d, t) => progress.push(`${d}/${t}`) });
  assert.deepEqual(seen, [1, 3], 'segments pushed in playlist order');
  assert.deepEqual(progress, ['1/2', '2/2']);
  assert.equal(out.blob.type, 'video/mp4');
  assert.equal(out.segments, 2);
  // v0.1.35 回归：flush 在循环里逐片调会让 blob 在首片就定格（内容截断），
  // 且每片都压一份 initSegment。合并结果必须是 init 一份 + 全部片段。
  const bytes = [...new Uint8Array(await out.blob.arrayBuffer())];
  assert.deepEqual(bytes, [9, 0x47, 1, 2, 0x47, 3, 4], 'blob = one init segment + all segments in order');
});

test('hls: SAMPLE-AES playlist is rejected, fMP4 passes through with its init segment', async () => {
  const enc = '#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="k.key"\n#EXTINF:2.0,\ns0.ts\n#EXT-X-ENDLIST\n';
  await assert.rejects(
    H.mergeHlsToMp4('https://x.com/e.m3u8', { fetchImpl: fakeFetch({ 'https://x.com/e.m3u8': enc }), muxjs: {} }),
    /加密/,
  );
  const fmp4 = '#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:2.0,\ns0.m4s\n#EXT-X-ENDLIST\n';
  const init = new Uint8Array([0, 0, 0, 8, 0x66, 0x74, 0x79, 0x70]).buffer; // ....ftyp
  const seg = new Uint8Array([0, 0, 0, 8, 0x6d, 0x6f, 0x6f, 0x66]).buffer; // ....moof
  const out = await H.mergeHlsToMp4('https://x.com/f.m3u8', {
    fetchImpl: fakeFetch({ 'https://x.com/f.m3u8': fmp4, 'https://x.com/init.mp4': init, 'https://x.com/s0.m4s': seg }),
    muxjs: {},
  });
  assert.equal(out.passthrough, true);
  assert.equal(out.blob.size, 16, 'init + segment concatenated');
});

const AUDIO_MASTER = ['#EXTM3U', '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="原声",URI="audio.m3u8"', '#EXT-X-STREAM-INF:BANDWIDTH=800000,AUDIO="aud"', 'v.m3u8'].join('\n');
const V_PL = ['#EXTM3U', '#EXTINF:2.0,', 'v0.ts', '#EXT-X-ENDLIST'].join('\n');
const A_PL = ['#EXTM3U', '#EXTINF:2.0,', 'a0.ts', '#EXT-X-ENDLIST'].join('\n');

test('hls: live playlist is flagged and merge rejects it (v0.1.36)', async () => {
  const live = H.parsePlaylist('#EXTM3U\n#EXTINF:2.0,\ns0.ts\n', 'https://x.com/');
  assert.equal(live.live, true);
  const vod = H.parsePlaylist('#EXTM3U\n#EXTINF:2.0,\ns0.ts\n#EXT-X-ENDLIST\n', 'https://x.com/');
  assert.equal(vod.live, false);
  await assert.rejects(
    H.mergeHlsToMp4('https://x.com/live.m3u8', { fetchImpl: fakeFetch({ 'https://x.com/live.m3u8': '#EXTM3U\n#EXTINF:2.0,\ns0.ts\n' }), muxjs: {} }),
    /直播流/,
  );
});

test('hls: external audio track is fetched and merged, not dropped (v0.1.36)', async () => {
  const fetched = [];
  const base = fakeFetch({
    'https://cdn.x.com/master.m3u8': AUDIO_MASTER,
    'https://cdn.x.com/v.m3u8': V_PL,
    'https://cdn.x.com/audio.m3u8': A_PL,
    'https://cdn.x.com/v0.ts': new Uint8Array([0x47, 0x11]).buffer,
    'https://cdn.x.com/a0.ts': new Uint8Array([0x47, 0x22]).buffer,
  });
  const fetchImpl = async (url, opts) => { fetched.push(url); return base(url, opts); };
  const fakeMux = { mp4: { Transmuxer: class {
    constructor() { this.h = {}; }
    on(ev, fn) { this.h[ev] = fn; }
    push(u8) { this.h.data({ initSegment: new Uint8Array([9]), data: u8 }); }
    flush() { this.h.done(); }
  } } };
  const out = await H.mergeHlsToMp4('https://cdn.x.com/master.m3u8', { fetchImpl, muxjs: fakeMux });
  assert.ok(fetched.includes('https://cdn.x.com/audio.m3u8'), 'audio playlist requested');
  assert.ok(fetched.includes('https://cdn.x.com/a0.ts'), 'audio segment requested');
  const bytes = [...new Uint8Array(await out.blob.arrayBuffer())];
  assert.ok(bytes.includes(0x11) && bytes.includes(0x22), 'merged output carries both tracks');
});

test('hls: patchMp4Durations rewrites mvhd/tkhd (v0.1.36)', async () => {
  const buf = new ArrayBuffer(200);
  const b = new Uint8Array(buf);
  const dv = new DataView(buf);
  const put = (off, s) => { for (let i = 0; i < s.length; i++) b[off + i] = s.charCodeAt(i); };
  put(8, 'mvhd'); dv.setUint32(24, 1000); dv.setUint32(28, 0xffffffff); // type@8, content@12: timescale@24, duration@28
  put(108, 'tkhd'); dv.setUint32(132, 0xffffffff); // type@108, content@112: duration@132
  const out = await H.patchMp4Durations(new Blob([buf], { type: 'video/mp4' }), 6);
  const ob = new Uint8Array(await out.arrayBuffer());
  const odv = new DataView(ob.buffer, ob.byteOffset, ob.byteLength);
  assert.equal(odv.getUint32(28), 6000);
  assert.equal(odv.getUint32(132), 6000);
});

test('sniffer traps: codecs ext, query-hidden m3u8, .d.ts, script-loaded .ts (v0.1.36)', () => {
  const seg = S.classifyResource('https://rr.googlevideo.com/videoplayback?mime=video%2Fmp4%3B+codecs%3D%22avc1.64001f%22&itag=137');
  assert.equal(seg.ext, 'mp4');
  assert.ok(!seg.name.includes('codecs'), 'filename not polluted by codecs');
  assert.equal(S.classifyResource('https://example.com/player?url=https%3A%2F%2Fcdn%2Fa.m3u8'), null);
  assert.equal(S.classifyResource('https://unpkg.com/@types/node/index.d.ts'), null);
  assert.equal(S.classifyResource('https://unpkg.com/lodash.ts', undefined, 'script'), null);
  assert.equal(S.classifyResource('https://cdn.x.com/hls/chunk.ts', undefined, 'fetch').kind, 'segment');
});

function muxFake() {
  return { mp4: { Transmuxer: class {
    on(ev, fn) { if (ev === 'data') this._d = fn; if (ev === 'done') this._done = fn; }
    push(u8) { this._d && this._d({ initSegment: new Uint8Array(0), data: u8 }); }
    flush() { this._done && this._done(); }
  } } };
}

test('hls: variants carry resolution, variantUrl picks the requested rendition (v0.1.37)', async () => {
  const master = ['#EXTM3U', '#EXT-X-STREAM-INF:BANDWIDTH=1400000,RESOLUTION=1280x720', 'mid.m3u8', '#EXT-X-STREAM-INF:BANDWIDTH=4200000,RESOLUTION=1920x1080', 'hi.m3u8'].join('\n');
  const parsed = H.parsePlaylist(master, 'https://v.x.com/master.m3u8');
  assert.equal(parsed.variants[0].height, 1080, 'variants sorted by bandwidth desc');
  assert.match(H.variantLabel(parsed.variants[0]), /1080p · 4\.2Mbps/);
  assert.equal(parsed.variants[1].height, 720);
  const media = (tag) => ['#EXTM3U', '#EXT-X-TARGETDURATION:2', '#EXTINF:2,', `${tag}.ts`, '#EXT-X-ENDLIST'].join('\n');
  const map = { 'https://v.x.com/master.m3u8': master, 'https://v.x.com/mid.m3u8': media('mid'), 'https://v.x.com/hi.m3u8': media('hi'), 'https://v.x.com/mid.ts': new Uint8Array([0x47, 1]), 'https://v.x.com/hi.ts': new Uint8Array([0x47, 2]) };
  const ff = async (u) => {
    const v = map[u];
    if (v === undefined) return { ok: false, status: 404, text: async () => '' };
    return { ok: true, text: async () => (typeof v === 'string' ? v : ''), arrayBuffer: async () => v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength) };
  };
  const out = await H.mergeHlsToMp4('https://v.x.com/master.m3u8', { fetchImpl: ff, muxjs: muxFake(), variantUrl: 'https://v.x.com/hi.m3u8' });
  assert.deepEqual([...new Uint8Array(await out.blob.arrayBuffer())], [0x47, 2], 'picked the requested 1080p rendition');
});

test('hls: standard AES-128 segments are decrypted and merged (v0.1.37)', async () => {
  const keyBytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-CBC' }, false, ['encrypt']);
  const plain = new Uint8Array(32).fill(0x47);
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-CBC', iv: new Uint8Array(16) }, key, plain));
  const list = ['#EXTM3U', '#EXT-X-KEY:METHOD=AES-128,URI="k.key"', '#EXTINF:2,', 'e0.ts', '#EXT-X-ENDLIST'].join('\n');
  const map = { 'https://e.x.com/list.m3u8': list, 'https://e.x.com/k.key': keyBytes, 'https://e.x.com/e0.ts': cipher };
  const ff = async (u) => {
    const v = map[u];
    if (v === undefined) return { ok: false, status: 404, text: async () => '' };
    return { ok: true, text: async () => (typeof v === 'string' ? v : ''), arrayBuffer: async () => v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength) };
  };
  const parsed = H.parsePlaylist(list, 'https://e.x.com/list.m3u8');
  assert.equal(parsed.encrypted, false, 'AES-128 with a plain key is supported now');
  assert.equal(parsed.aesKey.uri, 'https://e.x.com/k.key');
  const out = await H.mergeHlsToMp4('https://e.x.com/list.m3u8', { fetchImpl: ff, muxjs: muxFake() });
  assert.deepEqual([...new Uint8Array(await out.blob.arrayBuffer())], [...plain], 'decrypted back to the original TS bytes');
});

test('media picker: collectMedia attaches poster/domId and findVideoElement locates matching video', async () => {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM(`<!doctype html><html><body>
    <video id="v1" src="https://v.x.com/a.mp4" poster="https://v.x.com/a.jpg" title="Sample Clip"></video>
    <video id="v2" src="https://v.x.com/b.mp4"></video>
  </body></html>`);
  const list = S.collectMedia(dom.window.document);
  assert.equal(list.length, 2);
  assert.equal(list[0].poster, 'https://v.x.com/a.jpg');
  assert.equal(list[0].title, 'Sample Clip');
  assert.equal(list[0].domId, 0);

  const { findVideoElement, highlightMediaOnPage } = await import('../src/features/media/picker.js');
  assert.equal(findVideoElement(dom.window.document, { url: 'https://v.x.com/b.mp4' }).id, 'v2');
  assert.equal(findVideoElement(dom.window.document, { domId: 0 }).id, 'v1');
  const hl = highlightMediaOnPage(dom.window.document, { url: 'https://v.x.com/a.mp4', label: '测试定位' });
  assert.equal(hl.found, true);
  assert.ok(dom.window.document.getElementById('nexora-media-highlight'));
});
