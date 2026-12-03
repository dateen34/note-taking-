/* The listening engine: speech detection (Silero VAD), teacher-voice matching
   (CAM++ speaker model) and speech-to-text (Whisper tiny.en), all on-device.
   Works in a Web Worker (with onnxruntime-web) and in Node (for tests). */
(function (root) {
  'use strict';
  const SR = 16000;

  function getDSP() {
    if (typeof module !== 'undefined' && module.exports) return require('./dsp.js');
    return root.DSP;
  }

  // ---------------- Tokenizer (Whisper byte-level BPE, from tokens.txt) ----------------
  function makeTokenizer(text) {
    const vocab = [];
    for (const line of text.split('\n')) {
      const sp = line.lastIndexOf(' ');
      if (sp < 0) continue;
      const id = parseInt(line.slice(sp + 1), 10);
      const b64 = line.slice(0, sp);
      let bytes;
      if (typeof atob === 'function') {
        const s = atob(b64); bytes = new Uint8Array(s.length);
        for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i);
      } else bytes = new Uint8Array(Buffer.from(b64, 'base64'));
      vocab[id] = bytes;
    }
    const dec = new TextDecoder('utf-8');
    return {
      decode(ids) {
        let len = 0;
        for (const id of ids) if (vocab[id]) len += vocab[id].length;
        const buf = new Uint8Array(len); let o = 0;
        for (const id of ids) if (vocab[id]) { buf.set(vocab[id], o); o += vocab[id].length; }
        return dec.decode(buf);
      },
    };
  }

  // ---------------- Engine ----------------
  // opts: { ort, loadBytes(name) -> Promise<Uint8Array>, loadText(name) -> Promise<string>, onProgress(msg) }
  function createEngine(opts) {
    const ort = opts.ort, DSP = getDSP();
    const fbank = DSP.makeFbank();
    const whisperMel = DSP.makeWhisperMel();
    const sessOpts = { executionProviders: opts.executionProviders || ['wasm'], graphOptimizationLevel: 'all' };
    let vad, spk, enc, dec, tok, meta;

    async function session(name) {
      const bytes = await opts.loadBytes(name);
      return ort.InferenceSession.create(bytes, sessOpts);
    }

    async function loadListening() {
      if (!vad) vad = await session('silero_vad.onnx');
      if (!spk) spk = await session('campplus-voice.onnx');
    }
    async function loadWhisper() {
      if (!enc) enc = await session('whisper-tiny-encoder.onnx');
      if (!dec) dec = await session('whisper-tiny-decoder.onnx');
      if (!tok) tok = makeTokenizer(await opts.loadText('whisper-tiny-tokens.txt'));
      if (!meta) meta = {
        sot: 50257, eot: 50256, noTimestamps: 50362, noSpeech: 50361, blank: 220,
        nonSpeech: new Set([1,2,7,8,9,10,14,25,26,27,28,29,31,58,59,60,61,62,63,90,91,92,93,357,366,438,532,685,705,796,930,1058,1220,1267,1279,1303,1343,1377,1391,1635,1782,1875,2162,2361,2488,3467,4008,4211,4600,4808,5299,5855,6329,7203,9609,9959,10563,10786,11420,11709,11907,13163,13697,13700,14808,15306,16410,16791,17992,19203,19510,20724,22305,22935,27007,30109,30420,33409,34949,40283,40493,40549,47282,49146,50257,50357,50358,50359,50360,50361]),
      };
    }

    // ---- Silero VAD: returns per-512-sample-frame speech probabilities (stateful) ----
    function newVadState() {
      return { h: new Float32Array(128), c: new Float32Array(128) };
    }
    async function vadFrame(state, frame) {
      const out = await vad.run({
        x: new ort.Tensor('float32', frame, [1, 512]),
        h: new ort.Tensor('float32', state.h, [2, 1, 64]),
        c: new ort.Tensor('float32', state.c, [2, 1, 64]),
      });
      state.h = out.new_h.data.slice(); state.c = out.new_c.data.slice();
      return out.prob.data[0];
    }

    // ---- Speaker embedding (512-d, L2 normalised) ----
    async function embed(audio, start, end) {
      const f = fbank(audio, start, end);
      if (f.frames < 50) return null;
      const d = f.data, T = f.frames;
      const mean = new Float32Array(80);
      for (let t = 0; t < T; t++) for (let b = 0; b < 80; b++) mean[b] += d[t * 80 + b];
      for (let b = 0; b < 80; b++) mean[b] /= T;
      for (let t = 0; t < T; t++) for (let b = 0; b < 80; b++) d[t * 80 + b] -= mean[b];
      const out = await spk.run({ x: new ort.Tensor('float32', d, [1, T, 80]) });
      return normalize(Float32Array.from(out.embedding.data));
    }

    // ---- Whisper transcription of up to 30 s ----
    async function transcribe(audio) {
      const mel = whisperMel(audio);
      const e = await enc.run({ mel: new ort.Tensor('float32', mel, [1, 80, 3000]) });
      const crossK = e.n_layer_cross_k, crossV = e.n_layer_cross_v;
      const cacheSize = 4 * 448 * 384;
      let selfK = new ort.Tensor('float32', new Float32Array(cacheSize), [4, 1, 448, 384]);
      let selfV = new ort.Tensor('float32', new Float32Array(cacheSize), [4, 1, 448, 384]);
      let tokens = [meta.sot, meta.noTimestamps];
      let offset = 0;
      const outIds = [];
      let sumLogp = 0, noSpeechProb = 0;
      const maxTokens = 160;
      for (let step = 0; step < maxTokens; step++) {
        const r = await dec.run({
          tokens: new ort.Tensor('int64', BigInt64Array.from(tokens.map(BigInt)), [1, tokens.length]),
          in_n_layer_self_k_cache: selfK,
          in_n_layer_self_v_cache: selfV,
          n_layer_cross_k: crossK,
          n_layer_cross_v: crossV,
          offset: new ort.Tensor('int64', BigInt64Array.from([BigInt(offset)]), [1]),
        });
        selfK = r.out_n_layer_self_k_cache; selfV = r.out_n_layer_self_v_cache;
        const V = 51864, L = r.logits.dims[1], all = r.logits.data;
        if (step === 0) {
          // probability that there's no speech, from the position after <|startoftranscript|>
          noSpeechProb = softmaxAt(all, 0, V, meta.noSpeech);
        }
        const base = (L - 1) * V;
        let best = -1, bestV = -Infinity;
        for (let i = 0; i < V; i++) {
          if (i >= 50257 || meta.nonSpeech.has(i)) continue;
          if (step === 0 && (i === meta.eot || i === meta.blank)) continue;
          const v = all[base + i];
          if (v > bestV) { bestV = v; best = i; }
        }
        // log-softmax of chosen token
        let mx = -Infinity;
        for (let i = 0; i < V; i++) if (all[base + i] > mx) mx = all[base + i];
        let s = 0;
        for (let i = 0; i < V; i++) s += Math.exp(all[base + i] - mx);
        sumLogp += bestV - mx - Math.log(s);
        offset += tokens.length;
        if (best === meta.eot) break;
        outIds.push(best);
        tokens = [best];
        if (offset >= 440) break;
        if (looping(outIds)) break;
      }
      const avgLogp = sumLogp / Math.max(1, outIds.length + 1);
      let text = tok.decode(outIds).trim();
      if (noSpeechProb > 0.6 && avgLogp < -1) text = '';
      return { text, noSpeechProb, avgLogp };
    }

    return { loadListening, loadWhisper, newVadState, vadFrame, embed, transcribe, isWhisperLoaded: () => !!dec };
  }

  function softmaxAt(all, row, V, idx) {
    const base = row * V;
    let mx = -Infinity;
    for (let i = 0; i < V; i++) if (all[base + i] > mx) mx = all[base + i];
    let s = 0;
    for (let i = 0; i < V; i++) s += Math.exp(all[base + i] - mx);
    return Math.exp(all[base + idx] - mx) / s;
  }

  function looping(ids) {
    // stop if the last n-gram has repeated 3 times in a row (Whisper sometimes loops)
    for (let n = 1; n <= 8; n++) {
      if (ids.length < n * 4) continue;
      let rep = true;
      for (let k = 1; k < 4 && rep; k++)
        for (let i = 0; i < n; i++) if (ids[ids.length - 1 - i] !== ids[ids.length - 1 - i - k * n]) { rep = false; break; }
      if (rep) return true;
    }
    return false;
  }

  function normalize(v) {
    let s = 0;
    for (let i = 0; i < v.length; i++) s += v[i] * v[i];
    s = Math.sqrt(s) || 1;
    for (let i = 0; i < v.length; i++) v[i] /= s;
    return v;
  }
  function cosine(a, b) {
    let s = 0;
    for (let i = 0; i < a.length; i++) s += a[i] * b[i];
    return s;
  }

  // ---------------- Session: incremental processing of one recording ----------------
  // Feeds audio in, tracks speech + teacher-match per 1 s cell, groups teacher speech
  // into chunks of up to ~28 s and transcribes them.
  const VAD_FRAME = 512;              // 32 ms
  const CELL = SR;                    // 1 s scoring grid
  const WIN = 2 * SR;                 // 2 s speaker window
  const MAX_CHUNK = 27 * SR;

  function createSession(engine, profile, settings) {
    const s = {
      chunks: [], length: 0,          // raw audio storage
      vadState: engine.newVadState(), vadProbs: [], vadPos: 0,
      cellScores: [],                 // per 1 s cell: score (null = no speech)
      threshold: settings.threshold,
      transcripts: new Map(),         // key -> {start, end, text}
      done: false,
    };

    function append(audio) {
      s.chunks.push(audio);
      s.length += audio.length;
    }

    function slice(start, end) {
      start = Math.max(0, start); end = Math.min(s.length, end);
      const out = new Float32Array(Math.max(0, end - start));
      let pos = 0, o = 0;
      for (const c of s.chunks) {
        const cs = pos, ce = pos + c.length;
        if (ce > start && cs < end) {
          const a = Math.max(start, cs) - cs, b = Math.min(end, ce) - cs;
          out.set(c.subarray(a, b), o); o += b - a;
        }
        pos = ce;
        if (pos >= end) break;
      }
      return out;
    }

    function speechFraction(start, end) {
      const a = Math.floor(start / VAD_FRAME), b = Math.min(s.vadProbs.length, Math.ceil(end / VAD_FRAME));
      if (b <= a) return 0;
      let n = 0;
      for (let i = a; i < b; i++) if (s.vadProbs[i] > 0.5) n++;
      return n / (b - a);
    }

    // Run VAD on all complete 512-sample frames we have
    async function stepVad(maxFrames) {
      let n = 0;
      while ((s.vadPos + 1) * VAD_FRAME <= s.length && n < maxFrames) {
        const f = slice(s.vadPos * VAD_FRAME, (s.vadPos + 1) * VAD_FRAME);
        s.vadProbs.push(await engine.vadFrame(s.vadState, f));
        s.vadPos++; n++;
      }
      return n;
    }

    // Score the next 1 s cell whose 2 s window is fully available (and VAD'd)
    async function stepScore() {
      const i = s.cellScores.length;
      const start = i * CELL - CELL / 2, end = start + WIN;   // window centred on cell
      const avail = Math.min(s.length, s.vadPos * VAD_FRAME);
      if (end > avail && !(s.done && i * CELL < s.length)) return false;
      const cellSpeech = speechFraction(i * CELL, (i + 1) * CELL);
      if (cellSpeech < 0.3) { s.cellScores.push(null); return true; }
      const a = Math.max(0, start), b = Math.min(s.length, end);
      const emb = b - a >= SR * 0.8 ? await engine.embed(slice(a, b), 0, b - a) : null;
      s.cellScores.push(emb ? cosine(emb, profile.embedding) : null);
      return true;
    }

    // Teacher cells -> segments (sample ranges), trimmed with VAD, grouped into chunks
    function computeChunks(final) {
      const th = s.threshold, cells = s.cellScores;
      const isT = cells.map((v, i) => {
        if (v === null) return false;
        // light smoothing: average with neighbours that have speech
        let sum = v, n = 1;
        if (cells[i - 1] != null) { sum += cells[i - 1]; n++; }
        if (cells[i + 1] != null) { sum += cells[i + 1]; n++; }
        return (v + sum / n) / 2 >= th;
      });
      const segs = [];
      let i = 0;
      while (i < isT.length) {
        if (!isT[i]) { i++; continue; }
        let j = i;
        while (j + 1 < isT.length && (isT[j + 1] || (j + 2 < isT.length && isT[j + 2] && cells[j + 1] === null))) j++;
        segs.push([i, j]);
        i = j + 1;
      }
      const horizon = final ? Infinity : cells.length - 3;   // cells still subject to change
      const chunks = [];
      let cur = null;
      for (const [a, b] of segs) {
        if (b >= horizon) break;
        let st = a * CELL - 0.25 * SR, en = (b + 1) * CELL + 0.25 * SR;
        st = Math.max(0, st); en = Math.min(s.length, en);
        // split very long teacher runs
        for (let p = st; p < en; p += MAX_CHUNK) {
          const pe = Math.min(en, p + MAX_CHUNK);
          if (cur && cur.dur + (pe - p) <= MAX_CHUNK && p - cur.end < 60 * SR) {
            cur.parts.push([p, pe]); cur.dur += pe - p; cur.end = pe;
          } else {
            if (cur) chunks.push(cur);
            cur = { parts: [[p, pe]], dur: pe - p, start: p, end: pe };
          }
        }
      }
      if (cur) {
        // only release the last open chunk when nothing more can join it
        const closed = final || cur.dur > MAX_CHUNK - 3 * SR || (horizon - cur.end / CELL) > 60;
        if (closed) chunks.push(cur);
      }
      for (const c of chunks) c.key = c.parts.map((p) => p.join('-')).join('|');
      return chunks;
    }

    function chunkAudio(c) {
      const gap = new Float32Array(Math.round(0.3 * SR));
      const pieces = [];
      for (const [a, b] of c.parts) { pieces.push(slice(a, b)); pieces.push(gap); }
      const len = pieces.reduce((n, p) => n + p.length, 0);
      const out = new Float32Array(len); let o = 0;
      for (const p of pieces) { out.set(p, o); o += p.length; }
      return out;
    }

    // One unit of work. Returns a short description of what was done, or null if idle.
    async function step() {
      if (await stepVad(64)) return 'vad';
      if (await stepScore()) return 'score';
      const chunks = computeChunks(s.done);
      for (const c of chunks) {
        if (s.transcripts.has(c.key)) continue;
        if (!engine.isWhisperLoaded()) return 'need-whisper';
        const r = await engine.transcribe(chunkAudio(c));
        s.transcripts.set(c.key, { start: c.start / SR, end: c.end / SR, text: r.text });
        return 'transcribe';
      }
      return null;
    }

    function results() {
      const chunks = computeChunks(s.done);
      const out = [];
      let pending = 0;
      for (const c of chunks) {
        const t = s.transcripts.get(c.key);
        if (t) { if (t.text) out.push(t); } else pending++;
      }
      return { segments: out, pending };
    }

    function stats() {
      const cells = s.cellScores;
      let speech = 0, teacher = 0;
      for (const c of computeChunks(true)) teacher += c.dur;
      for (const v of cells) if (v !== null) speech++;
      return {
        seconds: s.length / SR,
        processedSeconds: cells.length,
        speechSeconds: speech,
        teacherSeconds: teacher / SR,
        lastScores: cells.slice(-30),
      };
    }

    return {
      append, step, results, stats, slice,
      setThreshold(t) { s.threshold = t; },
      finish() { s.done = true; },
      get length() { return s.length; },
      get cellScores() { return s.cellScores; },
      get done() { return s.done; },
    };
  }

  // Build a voice profile from an enrollment recording
  async function buildProfile(engine, audio) {
    const st = engine.newVadState();
    const probs = [];
    for (let p = 0; p + VAD_FRAME <= audio.length; p += VAD_FRAME) probs.push(await engine.vadFrame(st, audio.subarray(p, p + VAD_FRAME)));
    // keep only speech samples, then cut into 2 s windows
    const keep = [];
    probs.forEach((p, i) => { if (p > 0.5) keep.push(audio.subarray(i * VAD_FRAME, (i + 1) * VAD_FRAME)); });
    const speech = new Float32Array(keep.length * VAD_FRAME);
    keep.forEach((k, i) => speech.set(k, i * VAD_FRAME));
    const embs = [];
    for (let p = 0; p + WIN <= speech.length; p += SR) {
      const e = await engine.embed(speech, p, p + WIN);
      if (e) embs.push(e);
    }
    if (embs.length < 3) return { error: 'Not enough clear speech. Record at least 15 seconds of the teacher talking.', speechSeconds: speech.length / SR };
    const mean = new Float32Array(embs[0].length);
    for (const e of embs) for (let i = 0; i < e.length; i++) mean[i] += e[i];
    normalize(mean);
    const self = embs.map((e) => cosine(e, mean)).sort((a, b) => a - b);
    return {
      embedding: Array.from(mean),
      windows: embs.length,
      speechSeconds: speech.length / SR,
      selfScoreLow: self[Math.floor(self.length * 0.1)],
      selfScoreMedian: self[Math.floor(self.length / 2)],
    };
  }

  // Merge extra enrollment into an existing profile (weighted by windows)
  function mergeProfiles(a, b) {
    const n1 = a.windows, n2 = b.windows, out = new Float32Array(a.embedding.length);
    for (let i = 0; i < out.length; i++) out[i] = a.embedding[i] * n1 + b.embedding[i] * n2;
    normalize(out);
    return {
      embedding: Array.from(out), windows: n1 + n2,
      speechSeconds: a.speechSeconds + b.speechSeconds,
      selfScoreLow: Math.min(a.selfScoreLow, b.selfScoreLow),
      selfScoreMedian: (a.selfScoreMedian * n1 + b.selfScoreMedian * n2) / (n1 + n2),
    };
  }

  // Suggested match threshold from how consistent the teacher's own voice was
  function suggestThreshold(profile) {
    const t = Math.min(profile.selfScoreLow - 0.1, 0.45);
    return Math.max(0.25, Math.round(t * 100) / 100);
  }

  const api = { createEngine, createSession, buildProfile, mergeProfiles, suggestThreshold, cosine, SR };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Engine = api;
})(typeof self !== 'undefined' ? self : this);
