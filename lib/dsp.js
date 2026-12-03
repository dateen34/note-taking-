/* Signal processing helpers: FFT, Kaldi-style fbank (speaker model input),
   Whisper log-mel (speech-to-text input). Plain script: works in a Web Worker
   (importScripts) and in Node (require) for testing. */
(function (root) {
  'use strict';

  // ---------- Mixed-radix complex FFT (any size made of 2, 3, 4, 5) ----------
  function createFFT(n) {
    const factors = [];
    let m = n;
    for (const p of [4, 2, 3, 5]) while (m % p === 0) { factors.push(p); m /= p; }
    if (m > 1) factors.push(m);
    const cosT = new Float64Array(n), sinT = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      cosT[i] = Math.cos((-2 * Math.PI * i) / n);
      sinT[i] = Math.sin((-2 * Math.PI * i) / n);
    }
    const tRe = new Float64Array(8), tIm = new Float64Array(8);
    function rec(inRe, inIm, inOff, stride, len, outRe, outIm, outOff, fi) {
      if (len === 1) { outRe[outOff] = inRe[inOff]; outIm[outOff] = inIm[inOff]; return; }
      const p = factors[fi], sub = len / p, scale = n / len;
      for (let r = 0; r < p; r++) rec(inRe, inIm, inOff + r * stride, stride * p, sub, outRe, outIm, outOff + r * sub, fi + 1);
      const bRe = tRe.length >= p ? tRe : new Float64Array(p), bIm = tIm.length >= p ? tIm : new Float64Array(p);
      for (let k = 0; k < sub; k++) {
        for (let r = 0; r < p; r++) {
          const idx = outOff + r * sub + k;
          bRe[r] = outRe[idx]; bIm[r] = outIm[idx];
        }
        for (let q = 0; q < p; q++) {
          const kk = k + q * sub;
          let sr = 0, si = 0;
          for (let r = 0; r < p; r++) {
            const t = ((r * kk * scale) % n);
            const c = cosT[t], s = sinT[t];
            sr += bRe[r] * c - bIm[r] * s;
            si += bRe[r] * s + bIm[r] * c;
          }
          outRe[outOff + kk] = sr; outIm[outOff + kk] = si;
        }
      }
    }
    const outRe = new Float64Array(n), outIm = new Float64Array(n), zeroIm = new Float64Array(n);
    // Real input -> writes power spectrum (bins 0..n/2) into `power`
    return function powerSpectrum(input, power) {
      rec(input, zeroIm, 0, 1, n, outRe, outIm, 0, 0);
      const half = n >> 1;
      for (let k = 0; k <= half; k++) power[k] = outRe[k] * outRe[k] + outIm[k] * outIm[k];
      return power;
    };
  }

  // ---------- Kaldi fbank (matches torchaudio.compliance.kaldi.fbank defaults) ----------
  // 25ms frames, 10ms shift, povey window, preemph 0.97, remove DC, 80 mel bins, 20Hz..Nyquist, snip_edges=true
  function makeFbank(opts) {
    const sr = 16000, frameLen = 400, shift = 160, nfft = 512, nBins = (opts && opts.bins) || 80;
    const lowFreq = 20, highFreq = sr / 2;
    const fft = createFFT(nfft);
    const win = new Float64Array(frameLen);
    for (let i = 0; i < frameLen; i++) win[i] = Math.pow(0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (frameLen - 1)), 0.85);
    const mel = (f) => 1127 * Math.log(1 + f / 700);
    const mLow = mel(lowFreq), mHigh = mel(highFreq), delta = (mHigh - mLow) / (nBins + 1);
    const nFftBins = nfft / 2;
    const banks = [];
    for (let b = 0; b < nBins; b++) {
      const left = mLow + b * delta, center = left + delta, right = center + delta;
      const w = new Float64Array(nFftBins + 1);
      let first = -1, last = -1;
      for (let i = 0; i < nFftBins; i++) {
        const m = mel((sr * i) / nfft);
        if (m > left && m < right) {
          w[i] = m <= center ? (m - left) / (center - left) : (right - m) / (right - center);
          if (first < 0) first = i; last = i;
        }
      }
      banks.push({ w, first, last });
    }
    const frame = new Float64Array(nfft), power = new Float64Array(nfft / 2 + 1);
    const eps = 1.1920928955078125e-7;
    return function fbank(samples, start, end) {
      start = start || 0; end = end === undefined ? samples.length : end;
      const len = end - start;
      if (len < frameLen) return { data: new Float32Array(0), frames: 0 };
      const nFrames = 1 + Math.floor((len - frameLen) / shift);
      const out = new Float32Array(nFrames * nBins);
      for (let f = 0; f < nFrames; f++) {
        const off = start + f * shift;
        let mean = 0;
        for (let i = 0; i < frameLen; i++) { frame[i] = samples[off + i]; mean += frame[i]; }
        mean /= frameLen;
        for (let i = 0; i < frameLen; i++) frame[i] -= mean;
        for (let i = frameLen - 1; i > 0; i--) frame[i] -= 0.97 * frame[i - 1];
        frame[0] -= 0.97 * frame[0];
        for (let i = 0; i < frameLen; i++) frame[i] *= win[i];
        for (let i = frameLen; i < nfft; i++) frame[i] = 0;
        fft(frame, power);
        for (let b = 0; b < nBins; b++) {
          const { w, first, last } = banks[b];
          let e = 0;
          for (let i = first; i <= last; i++) e += w[i] * power[i];
          out[f * nBins + b] = Math.log(Math.max(e, eps));
        }
      }
      return { data: out, frames: nFrames };
    };
  }

  // ---------- Whisper log-mel spectrogram (80 bins, 30 s = 3000 frames) ----------
  function slaneyMelFilters(sr, nfft, nMels) {
    const fSp = 200 / 3, minLogHz = 1000, minLogMel = minLogHz / fSp, logstep = Math.log(6.4) / 27;
    const hz2mel = (f) => (f >= minLogHz ? minLogMel + Math.log(f / minLogHz) / logstep : f / fSp);
    const mel2hz = (m) => (m >= minLogMel ? minLogHz * Math.exp(logstep * (m - minLogMel)) : fSp * m);
    const nFreqs = nfft / 2 + 1;
    const fftFreqs = new Float64Array(nFreqs);
    for (let i = 0; i < nFreqs; i++) fftFreqs[i] = (i * sr) / nfft;
    const mMin = hz2mel(0), mMax = hz2mel(sr / 2);
    const melF = new Float64Array(nMels + 2);
    for (let i = 0; i < nMels + 2; i++) melF[i] = mel2hz(mMin + ((mMax - mMin) * i) / (nMels + 1));
    const filters = [];
    for (let i = 0; i < nMels; i++) {
      const w = new Float64Array(nFreqs);
      const enorm = 2 / (melF[i + 2] - melF[i]);
      for (let k = 0; k < nFreqs; k++) {
        const lower = (fftFreqs[k] - melF[i]) / (melF[i + 1] - melF[i]);
        const upper = (melF[i + 2] - fftFreqs[k]) / (melF[i + 2] - melF[i + 1]);
        w[k] = Math.max(0, Math.min(lower, upper)) * enorm;
      }
      filters.push(w);
    }
    return filters;
  }

  function makeWhisperMel() {
    const sr = 16000, nfft = 400, hop = 160, nMels = 80, nFrames = 3000, nSamples = 480000;
    const fft = createFFT(nfft);
    const filters = slaneyMelFilters(sr, nfft, nMels);
    const ranges = filters.map((w) => {
      let a = 0, b = w.length - 1;
      while (a < w.length && w[a] === 0) a++;
      while (b > a && w[b] === 0) b--;
      return [a, b];
    });
    const hann = new Float64Array(nfft);
    for (let i = 0; i < nfft; i++) hann[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / nfft);
    const frame = new Float64Array(nfft), power = new Float64Array(nfft / 2 + 1);
    // audio: Float32Array at 16 kHz, up to 30 s. Returns Float32Array [80 * 3000] (mel-major).
    return function logMel(audio) {
      const padded = new Float32Array(nSamples + nfft);
      // reflect pad 200 on both sides (center=True), audio zero-padded to 30 s
      const x = new Float32Array(nSamples);
      x.set(audio.length > nSamples ? audio.subarray(0, nSamples) : audio);
      const P = nfft / 2;
      for (let i = 0; i < P; i++) padded[i] = x[P - i];
      padded.set(x, P);
      for (let i = 0; i < P; i++) padded[P + nSamples + i] = x[nSamples - 2 - i];
      const out = new Float32Array(nMels * nFrames);
      let maxV = -Infinity;
      for (let f = 0; f < nFrames; f++) {
        const off = f * hop;
        for (let i = 0; i < nfft; i++) frame[i] = padded[off + i] * hann[i];
        fft(frame, power);
        for (let m = 0; m < nMels; m++) {
          const w = filters[m], [a, b] = ranges[m];
          let e = 0;
          for (let k = a; k <= b; k++) e += w[k] * power[k];
          const v = Math.log10(Math.max(e, 1e-10));
          out[m * nFrames + f] = v;
          if (v > maxV) maxV = v;
        }
      }
      const floor = maxV - 8;
      for (let i = 0; i < out.length; i++) out[i] = (Math.max(out[i], floor) + 4) / 4;
      return out;
    };
  }

  // Simple windowed-sinc resampler for audio that arrives at another rate
  function resample(input, fromRate, toRate) {
    if (fromRate === toRate) return input;
    const ratio = fromRate / toRate, outLen = Math.floor(input.length / ratio);
    const out = new Float32Array(outLen);
    const cutoff = Math.min(1, 1 / ratio) * 0.95, half = 16;
    for (let i = 0; i < outLen; i++) {
      const center = i * ratio, c0 = Math.floor(center);
      let acc = 0, wsum = 0;
      for (let j = c0 - half + 1; j <= c0 + half; j++) {
        if (j < 0 || j >= input.length) continue;
        const t = j - center;
        const sinc = t === 0 ? cutoff : Math.sin(Math.PI * cutoff * t) / (Math.PI * t);
        const win = 0.5 + 0.5 * Math.cos((Math.PI * t) / half);
        const w = sinc * win;
        acc += input[j] * w; wsum += w;
      }
      out[i] = wsum ? acc / wsum : 0;
    }
    return out;
  }

  const api = { createFFT, makeFbank, makeWhisperMel, slaneyMelFilters, resample };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.DSP = api;
})(typeof self !== 'undefined' ? self : this);
