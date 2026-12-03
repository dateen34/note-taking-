/* Background worker: loads the models once, then does all the listening work
   so the page stays smooth. */
/* global ort, Engine, DSP */
const BASE = self.location.href.replace(/[^/]*$/, '');
importScripts(BASE + 'vendor/ort/ort.wasm.min.js', BASE + 'lib/dsp.js', BASE + 'lib/engine.js');

ort.env.wasm.wasmPaths = BASE + 'vendor/ort/';
ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 1) : 1;

const CACHE = 'class-notes-models-v1';
let manifest = null;

function post(type, data, transfer) { self.postMessage(Object.assign({ type }, data || {}), transfer || []); }

async function getManifest() {
  if (!manifest) manifest = await (await fetch(BASE + 'models/manifest.json', { cache: 'no-cache' })).json();
  return manifest;
}

async function fetchCached(url, label, sizeHint) {
  let cache = null;
  try { cache = await caches.open(CACHE); } catch (e) { /* Cache API unavailable */ }
  if (cache) {
    const hit = await cache.match(url);
    if (hit) return new Uint8Array(await hit.arrayBuffer());
  }
  const res = await fetch(url);
  if (!res.ok) throw new Error('Could not download ' + label + ' (' + res.status + ')');
  const total = +res.headers.get('content-length') || sizeHint || 0;
  const reader = res.body.getReader();
  const parts = []; let got = 0, lastPost = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value); got += value.length;
    const now = Date.now();
    if (now - lastPost > 300) { lastPost = now; post('download', { label, got, total }); }
  }
  const buf = new Uint8Array(got); let o = 0;
  for (const p of parts) { buf.set(p, o); o += p.length; }
  if (cache) { try { await cache.put(url, new Response(buf)); } catch (e) { /* storage full: fine, just not cached */ } }
  return buf;
}

async function loadBytes(name) {
  const m = await getManifest();
  const entry = m.files[name];
  if (!entry) throw new Error('Missing model ' + name);
  const pieces = [];
  for (let i = 0; i < entry.parts.length; i++) {
    pieces.push(await fetchCached(BASE + 'models/' + entry.parts[i] + '?v=' + m.version, entry.label + (entry.parts.length > 1 ? ' (' + (i + 1) + '/' + entry.parts.length + ')' : ''), entry.partSize));
  }
  if (pieces.length === 1) return pieces[0];
  const total = pieces.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total); let o = 0;
  for (const p of pieces) { out.set(p, o); o += p.length; }
  return out;
}
async function loadText(name) { return new TextDecoder().decode(await loadBytes(name)); }

const engine = Engine.createEngine({ ort, loadBytes, loadText });
let listeningReady = null, whisperReady = null;
let session = null, sessionId = 0, lastResultsKey = '', lastStats = 0, finishedPosted = false;

function ensureListening() {
  if (!listeningReady) listeningReady = engine.loadListening().then(() => post('listening-ready'));
  return listeningReady;
}
function ensureWhisper() {
  if (!whisperReady) whisperReady = ensureListening().then(() => engine.loadWhisper()).then(() => post('whisper-ready'));
  return whisperReady;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function pump() {
  for (;;) {
    if (!session) { await sleep(150); continue; }
    const s = session, id = sessionId;
    let r = null;
    try {
      r = await s.step();
      if (r === 'need-whisper') { await ensureWhisper(); r = 'waited'; }
    } catch (e) {
      post('error', { message: 'Processing problem: ' + (e && e.message ? e.message : e) });
      await sleep(1000);
    }
    if (id !== sessionId) continue;
    const now = Date.now();
    if (now - lastStats > 700 || !r) {
      lastStats = now;
      const st = s.stats();
      const res = s.results();
      post('stats', Object.assign(st, { pending: res.pending, done: s.done }));
      const key = res.segments.map((x) => x.start + ':' + x.text.length).join(',');
      if (key !== lastResultsKey) { lastResultsKey = key; post('results', { segments: res.segments, pending: res.pending }); }
      if (!r && s.done && !finishedPosted) {
        finishedPosted = true;
        post('finished', { segments: res.segments, stats: st });
      }
    }
    await sleep(r ? 0 : 200);
  }
}
pump();

function makeWav(s) {
  const n = s.length, buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
  const w = (o, str) => { for (let i = 0; i < str.length; i++) v.setUint8(o + i, str.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, 16000, true); v.setUint32(28, 32000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  w(36, 'data'); v.setUint32(40, n * 2, true);
  const step = 16000 * 30;
  for (let p = 0; p < n; p += step) {
    const a = s.slice(p, Math.min(n, p + step));
    for (let i = 0; i < a.length; i++) v.setInt16(44 + (p + i) * 2, Math.max(-1, Math.min(1, a[i])) * 32767, true);
  }
  return buf;
}

self.onmessage = async (ev) => {
  const m = ev.data;
  try {
    switch (m.type) {
      case 'init':
        await ensureListening();
        if (m.whisper !== false) ensureWhisper().catch((e) => post('error', { message: e.message }));
        break;
      case 'enroll': {
        await ensureListening();
        post('busy', { message: 'Learning the teacher\'s voice...' });
        const audio = m.rate === 16000 ? m.audio : DSP.resample(m.audio, m.rate, 16000);
        const p = await Engine.buildProfile(engine, audio);
        post('profile', { profile: p, suggested: p.error ? null : Engine.suggestThreshold(p) });
        break;
      }
      case 'score': {
        await ensureListening();
        const audio = m.rate === 16000 ? m.audio : DSP.resample(m.audio, m.rate, 16000);
        const e = await engine.embed(audio, 0, audio.length);
        post('score', { score: e ? Engine.cosine(e, m.profile.embedding) : null, req: m.req });
        break;
      }
      case 'start':
        await ensureListening();
        ensureWhisper().catch((e) => post('error', { message: e.message }));
        sessionId++; finishedPosted = false; lastResultsKey = '';
        session = Engine.createSession(engine, { embedding: Float32Array.from(m.profile.embedding) }, { threshold: m.threshold });
        session.rate = m.rate;
        post('started', { id: sessionId });
        break;
      case 'audio':
        if (session) session.append(session.rate === 16000 ? m.audio : DSP.resample(m.audio, session.rate, 16000));
        break;
      case 'stop':
        if (session) { session.finish(); finishedPosted = false; }
        break;
      case 'threshold':
        if (session) { session.setThreshold(m.value); finishedPosted = false; lastResultsKey = ''; }
        break;
      case 'wav':
        if (session) { const b = makeWav(session); post('wav', { buffer: b }, [b]); }
        break;
      case 'clear':
        session = null; sessionId++;
        break;
    }
  } catch (e) {
    post('error', { message: (e && e.message) || String(e) });
  }
};
