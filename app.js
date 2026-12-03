/* Teacher Notes: page logic. All audio stays on this device. */
/* global Engine, Notes */
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const LS = {
    get(k, d) { try { const v = localStorage.getItem('tn.' + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem('tn.' + k, JSON.stringify(v)); return true; } catch (e) { return false; } },
    del(k) { try { localStorage.removeItem('tn.' + k); } catch (e) { /* ignore */ } },
  };
  const fmt = (s) => Notes.fmtTime(s || 0);
  function toast(msg) {
    const t = $('toast'); t.textContent = msg; t.hidden = false;
    clearTimeout(toast.t); toast.t = setTimeout(() => { t.hidden = true; }, 2600);
  }
  function setMsg(el, text, kind) { el.textContent = text || ''; el.className = 'msg' + (kind ? ' ' + kind : ''); }

  // ---------------- tabs ----------------
  function showTab(name) {
    document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
    document.querySelectorAll('.panel').forEach((p) => { p.hidden = p.id !== 'tab-' + name; });
  }
  document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));

  // ---------------- worker + model status ----------------
  const worker = new Worker('worker.js');
  const downloads = {};
  let listeningReady = false, whisperReady = false, modelError = null;
  function renderModelStatus() {
    const el = $('modelStatus');
    el.className = 'pill';
    if (modelError) { el.textContent = 'Problem loading'; el.classList.add('err'); el.title = modelError; return; }
    const parts = Object.values(downloads);
    const got = parts.reduce((n, p) => n + p.got, 0), total = parts.reduce((n, p) => n + Math.max(p.total, p.got), 0);
    if (listeningReady && whisperReady) { el.textContent = 'Ready (works offline now)'; el.classList.add('ok'); return; }
    if (total && got < total) { el.textContent = 'Downloading ' + Math.round(got / 1e6) + ' / ' + Math.round(total / 1e6) + ' MB'; return; }
    el.textContent = listeningReady ? 'Loading speech-to-text...' : 'Loading voice filter...';
  }
  const handlers = {};
  worker.onmessage = (ev) => {
    const m = ev.data;
    switch (m.type) {
      case 'download': downloads[m.label] = { got: m.got, total: m.total }; renderModelStatus(); break;
      case 'listening-ready': listeningReady = true; renderModelStatus(); updateButtons(); break;
      case 'whisper-ready': whisperReady = true; renderModelStatus(); break;
      case 'error': console.error(m.message); if (!listeningReady || /download/i.test(m.message)) { modelError = m.message; renderModelStatus(); } toast(m.message); break;
      default: if (handlers[m.type]) handlers[m.type](m);
    }
  };
  worker.postMessage({ type: 'init' });

  // ---------------- microphone ----------------
  async function openMic(onChunk) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error('This browser can\'t use the microphone here.');
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
    let ctx, src;
    try { ctx = new AudioContext({ sampleRate: 16000 }); src = ctx.createMediaStreamSource(stream); }
    catch (e) { if (ctx) ctx.close(); ctx = new AudioContext(); src = ctx.createMediaStreamSource(stream); }
    await ctx.audioWorklet.addModule('recorder-worklet.js');
    const node = new AudioWorkletNode(ctx, 'recorder-processor');
    const mute = ctx.createGain(); mute.gain.value = 0;
    src.connect(node); node.connect(mute); mute.connect(ctx.destination);
    node.port.onmessage = (e) => onChunk(e.data);
    if (ctx.state === 'suspended') await ctx.resume();
    return {
      rate: ctx.sampleRate,
      stop() { try { node.port.onmessage = null; src.disconnect(); stream.getTracks().forEach((t) => t.stop()); ctx.close(); } catch (e) { /* ignore */ } },
    };
  }
  function level(chunk) { let s = 0; for (let i = 0; i < chunk.length; i++) s += chunk[i] * chunk[i]; return Math.min(1, Math.sqrt(s / chunk.length) * 6); }
  function concat(chunks) { const n = chunks.reduce((a, c) => a + c.length, 0), out = new Float32Array(n); let o = 0; for (const c of chunks) { out.set(c, o); o += c.length; } return out; }
  function micError(e) {
    if (e && (e.name === 'NotAllowedError' || e.name === 'SecurityError')) return 'The microphone is blocked. Click the lock or camera icon in the address bar and allow the microphone for this site.';
    if (e && e.name === 'NotFoundError') return 'No microphone found.';
    return 'Microphone problem: ' + ((e && e.message) || e);
  }

  // ---------------- voice profile ----------------
  let profile = LS.get('profile', null);
  let threshold = LS.get('threshold', null);
  function currentThreshold() { return threshold != null ? threshold : (profile ? Engine.suggestThreshold(profile) : 0.45); }
  function renderProfile() {
    const st = $('profileState');
    if (profile) {
      st.className = 'state ok';
      st.textContent = 'Voice profile saved (' + Math.round(profile.speechSeconds) + ' seconds of your teacher). You can record more to make it stronger.';
      $('enrollBtn').textContent = enrolling ? 'Stop and save' : 'Record more of the teacher';
    } else {
      st.className = 'state none';
      st.textContent = 'No voice profile yet. Record your teacher reading the lines below.';
      $('enrollBtn').textContent = enrolling ? 'Stop and save' : 'Start recording teacher';
    }
    const t = currentThreshold();
    $('threshold').value = t; $('threshold2').value = t;
    $('thVal').textContent = t.toFixed(2); $('thVal2').textContent = t.toFixed(2);
  }
  function updateButtons() {
    $('enrollBtn').disabled = !listeningReady && !enrolling;
    $('testBtn').disabled = !profile || !listeningReady;
    $('recBtn').disabled = (!profile || !listeningReady) && !recording;
  }

  let enrolling = false, enrollMic = null, enrollChunks = [], enrollStart = 0, enrollTick = null;
  $('enrollBtn').addEventListener('click', async () => {
    if (!enrolling) {
      try {
        enrollChunks = [];
        enrollMic = await openMic((c) => { enrollChunks.push(c); $('enrollLevel').style.width = (level(c) * 100) + '%'; });
      } catch (e) { setMsg($('enrollMsg'), micError(e), 'err'); return; }
      enrolling = true; enrollStart = Date.now();
      enrollTick = setInterval(() => { $('enrollTimer').textContent = fmt((Date.now() - enrollStart) / 1000); }, 250);
      setMsg($('enrollMsg'), 'Recording. Have your teacher read every line, then press stop.');
      renderProfile(); updateButtons();
    } else {
      enrolling = false; clearInterval(enrollTick); enrollMic.stop();
      $('enrollLevel').style.width = '0';
      const audio = concat(enrollChunks);
      setMsg($('enrollMsg'), 'Learning the voice...');
      $('enrollBtn').disabled = true;
      handlers.profile = (m) => {
        $('enrollBtn').disabled = false;
        if (m.profile.error) { setMsg($('enrollMsg'), m.profile.error, 'err'); renderProfile(); return; }
        profile = profile ? Engine.mergeProfiles(profile, m.profile) : m.profile;
        LS.set('profile', profile);
        setMsg($('enrollMsg'), 'Got it. Next, try "Check the filter" with your teacher and a classmate.', 'ok');
        renderProfile(); updateButtons();
      };
      worker.postMessage({ type: 'enroll', audio, rate: enrollMic.rate }, [audio.buffer]);
      renderProfile();
    }
  });

  // live match check
  let testing = false, testMic = null, testBuf = [], testTimer = null, testRate = 16000;
  $('testBtn').addEventListener('click', async () => {
    if (testing) { stopTest(); return; }
    try { testBuf = []; testMic = await openMic((c) => { testBuf.push(c); }); } catch (e) { toast(micError(e)); return; }
    testRate = testMic.rate; testing = true; $('testBtn').textContent = 'Stop check';
    $('matchLabel').textContent = 'Listening...'; $('matchLabel').className = 'badge';
    testTimer = setInterval(() => {
      const need = testRate * 2;
      let all = concat(testBuf);
      if (all.length > need) { all = all.slice(all.length - need); testBuf = [all]; }
      if (all.length < need * 0.75) return;
      const lv = level(all);
      if (lv < 0.03) { $('matchLabel').textContent = 'Quiet'; $('matchLabel').className = 'badge'; $('matchBar').style.width = '0'; return; }
      const copy = all.slice();
      worker.postMessage({ type: 'score', audio: copy, rate: testRate, profile }, [copy.buffer]);
    }, 1000);
  });
  handlers.score = (m) => {
    if (!testing || m.score == null) return;
    const th = currentThreshold(), ok = m.score >= th;
    $('matchBar').style.width = Math.max(4, Math.min(100, ((m.score + 0.1) / 1.0) * 100)) + '%';
    $('matchBar').style.background = ok ? 'var(--good)' : 'var(--bad)';
    $('matchLabel').textContent = (ok ? 'Teacher' : 'Not teacher') + ' (' + m.score.toFixed(2) + ')';
    $('matchLabel').className = 'badge ' + (ok ? 'teacher' : 'other');
  };
  function stopTest() {
    testing = false; clearInterval(testTimer); if (testMic) testMic.stop();
    $('testBtn').textContent = 'Start check'; $('matchLabel').textContent = 'Off'; $('matchLabel').className = 'badge'; $('matchBar').style.width = '0';
  }

  // strictness
  function onThreshold(v) {
    threshold = +v; LS.set('threshold', threshold);
    $('thVal').textContent = threshold.toFixed(2); $('thVal2').textContent = threshold.toFixed(2);
    $('threshold').value = threshold; $('threshold2').value = threshold;
  }
  $('threshold').addEventListener('input', (e) => onThreshold(e.target.value));
  $('threshold2').addEventListener('input', (e) => onThreshold(e.target.value));
  $('threshold2').addEventListener('change', () => {
    if (!sessionActive) return;
    worker.postMessage({ type: 'threshold', value: threshold });
    beginFinishing('Redoing with the new strictness...');
  });

  // backup / restore
  $('exportProfile').addEventListener('click', () => {
    if (!profile) { toast('No voice profile yet.'); return; }
    download('teacher-voice-profile.json', JSON.stringify({ app: 'teacher-notes', version: 1, profile, threshold }), 'application/json');
  });
  $('importProfile').addEventListener('change', async (e) => {
    const f = e.target.files[0]; e.target.value = '';
    if (!f) return;
    try {
      const d = JSON.parse(await f.text());
      if (!d.profile || !Array.isArray(d.profile.embedding) || d.profile.embedding.length !== 512) throw new Error('bad');
      profile = d.profile; LS.set('profile', profile);
      if (typeof d.threshold === 'number') onThreshold(d.threshold);
      renderProfile(); updateButtons(); toast('Voice profile loaded.');
    } catch (err) { toast('That file isn\'t a voice profile from this site.'); }
  });
  $('deleteProfile').addEventListener('click', () => {
    if (!profile || !confirm('Delete the saved teacher voice?')) return;
    profile = null; LS.del('profile'); threshold = null; LS.del('threshold'); renderProfile(); updateButtons();
  });

  // ---------------- recording a class ----------------
  let recording = false, recMic = null, recStart = 0, recTick = null, sendBuf = [], sendTimer = null, wakeLock = null;
  let sessionActive = false, liveSegments = [], currentNote = null, finishing = false;
  $('className').value = LS.get('lastClass', '');

  async function keepAwake() {
    try { if ('wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen'); } catch (e) { /* optional */ }
  }
  document.addEventListener('visibilitychange', () => { if (recording && document.visibilityState === 'visible') keepAwake(); });
  window.addEventListener('beforeunload', (e) => { if (recording || finishing) { e.preventDefault(); e.returnValue = ''; } });

  function startSession(rate) {
    sessionActive = true; liveSegments = []; currentNote = null;
    $('liveText').innerHTML = '<span class="muted">Nothing yet.</span>';
    $('dlAudio').hidden = false;
    worker.postMessage({ type: 'start', profile, threshold: currentThreshold(), rate });
  }

  $('recBtn').addEventListener('click', async () => {
    if (!recording) {
      if (!profile) { toast('Set up the teacher voice first.'); showTab('voice'); return; }
      if (testing) stopTest();
      try {
        sendBuf = [];
        recMic = await openMic((c) => { sendBuf.push(c); });
      } catch (e) { toast(micError(e)); return; }
      LS.set('lastClass', $('className').value.trim());
      recording = true; recStart = Date.now();
      startSession(recMic.rate);
      sendTimer = setInterval(flushAudio, 1000);
      recTick = setInterval(() => { $('recTimer').textContent = fmt((Date.now() - recStart) / 1000); }, 500);
      $('recBtn').classList.add('on'); $('recBtn').setAttribute('aria-label', 'Stop recording');
      $('recState').textContent = 'Recording'; $('recState').className = 'badge rec';
      keepAwake(); updateButtons();
    } else {
      recording = false;
      clearInterval(sendTimer); clearInterval(recTick); flushAudio(); recMic.stop();
      if (wakeLock) { try { wakeLock.release(); } catch (e) { /* ignore */ } wakeLock = null; }
      $('recBtn').classList.remove('on'); $('recBtn').setAttribute('aria-label', 'Start recording');
      $('recState').textContent = 'Stopped'; $('recState').className = 'badge';
      worker.postMessage({ type: 'stop' });
      beginFinishing('Finishing the last part of class...');
      showTab('notes'); updateButtons();
    }
  });
  function flushAudio() {
    if (!sendBuf.length) return;
    const a = concat(sendBuf); sendBuf = [];
    worker.postMessage({ type: 'audio', audio: a }, [a.buffer]);
  }

  handlers.stats = (m) => {
    $('stTeacher').textContent = fmt(m.teacherSeconds);
    const behind = Math.max(0, m.seconds - m.processedSeconds);
    $('stBehind').textContent = fmt(behind + m.pending * 20);
    if (recording) {
      const last = m.lastScores.filter((v) => v !== undefined);
      const v = last.length ? last[last.length - 1] : null;
      const st = $('recState');
      if (v == null) { st.textContent = 'Recording: quiet'; st.className = 'badge rec'; }
      else if (v >= currentThreshold()) { st.textContent = 'Teacher talking'; st.className = 'badge teacher'; }
      else { st.textContent = 'Someone else'; st.className = 'badge other'; }
    }
    if (finishing) {
      const total = Math.max(1, m.seconds + m.pending * 20);
      const done = Math.min(m.processedSeconds, m.seconds);
      const pct = m.done && !m.pending ? 100 : Math.min(99, (done / total) * 100);
      $('finishBar').style.width = pct + '%';
      $('finishMsg').textContent = m.pending ? 'Writing out ' + m.pending + ' part' + (m.pending > 1 ? 's' : '') + ' of what your teacher said...' : 'Checking who was talking...';
    }
  };
  handlers.results = (m) => {
    liveSegments = m.segments;
    const box = $('liveText');
    if (!m.segments.length) return;
    box.innerHTML = '';
    for (const s of m.segments.slice(-12)) {
      const p = document.createElement('p');
      p.textContent = '[' + fmt(s.start) + '] ' + s.text;
      box.appendChild(p);
    }
    box.scrollTop = box.scrollHeight;
  };

  function beginFinishing(msg) {
    finishing = true;
    $('finishing').hidden = false; $('finishBar').style.width = '2%'; $('finishMsg').textContent = msg;
    if (!whisperReady) $('finishMsg').textContent = msg + ' (still downloading speech-to-text, first time only)';
  }
  handlers.finished = (m) => {
    if (recording) return;
    finishing = false; $('finishing').hidden = true;
    const title = ($('className').value.trim() || 'Class notes');
    const date = new Date().toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
    const n = Notes.organize(m.segments, { title, date, teacherSeconds: m.stats.teacherSeconds });
    const md = Notes.toMarkdown(n);
    const entry = { id: currentNote ? currentNote.id : Date.now(), title, date, md, prompt: Notes.aiPrompt(n), created: currentNote ? currentNote.created : Date.now() };
    currentNote = entry;
    saveNote(entry);
    openNote(entry, true);
    toast(m.segments.length ? 'Notes ready.' : 'No teacher speech found. Try a lower strictness.');
  };

  // ---------------- file upload ----------------
  $('fileInput').addEventListener('change', async (e) => {
    const f = e.target.files[0]; e.target.value = '';
    if (!f) return;
    if (!profile) { setMsg($('fileMsg'), 'Set up the teacher voice first.', 'err'); return; }
    if (recording) { setMsg($('fileMsg'), 'Stop the current recording first.', 'err'); return; }
    setMsg($('fileMsg'), 'Opening ' + f.name + '...');
    try {
      const buf = await f.arrayBuffer();
      const ctx = new (window.OfflineAudioContext || window.AudioContext)(1, 16000, 16000);
      const decoded = await ctx.decodeAudioData(buf);
      let audio = decoded.getChannelData(0);
      if (decoded.numberOfChannels > 1) {
        const mix = new Float32Array(decoded.length);
        for (let c = 0; c < decoded.numberOfChannels; c++) { const d = decoded.getChannelData(c); for (let i = 0; i < d.length; i++) mix[i] += d[i] / decoded.numberOfChannels; }
        audio = mix;
      }
      const rate = decoded.sampleRate;
      if (!$('className').value.trim()) $('className').value = f.name.replace(/\.[^.]+$/, '');
      startSession(rate);
      for (let i = 0; i < audio.length; i += rate * 10) {
        const piece = audio.slice(i, Math.min(audio.length, i + rate * 10));
        worker.postMessage({ type: 'audio', audio: piece }, [piece.buffer]);
      }
      worker.postMessage({ type: 'stop' });
      setMsg($('fileMsg'), 'Working on it. This takes a while for a long recording; keep this tab open.', 'ok');
      beginFinishing('Filtering ' + fmt(audio.length / rate) + ' of audio...');
      showTab('notes');
    } catch (err) { setMsg($('fileMsg'), 'Couldn\'t open that file. Try an mp3, m4a, wav or webm.', 'err'); }
  });

  // ---------------- notes view + history ----------------
  function esc(s) { return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
  function inline(s) { return esc(s).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/(^|\s)_(.+?)_(?=\s|$)/g, '$1<em>$2</em>'); }
  function renderMd(md) {
    const out = []; let inList = false, inTx = false;
    for (const line of md.split('\n')) {
      if (/^- /.test(line)) { if (!inList) { out.push('<ul>'); inList = true; } out.push('<li>' + inline(line.slice(2)) + '</li>'); continue; }
      if (inList) { out.push('</ul>'); inList = false; }
      if (/^# /.test(line)) out.push('<h1>' + inline(line.slice(2)) + '</h1>');
      else if (/^## /.test(line)) { inTx = /Full transcript/.test(line); out.push('<h2>' + inline(line.slice(3)) + '</h2>'); }
      else if (line.trim()) out.push('<p' + (inTx ? ' class="tx"' : '') + '>' + inline(line) + '</p>');
    }
    if (inList) out.push('</ul>');
    return out.join('');
  }
  function loadNotes() { return LS.get('notes', []); }
  function saveNote(entry) {
    const all = loadNotes().filter((n) => n.id !== entry.id);
    all.unshift(entry);
    while (all.length && !LS.set('notes', all)) all.pop();
    renderHistory();
  }
  let shown = null;
  function openNote(entry, fromSession) {
    shown = entry;
    $('noteView').hidden = false;
    $('noteBody').innerHTML = renderMd(entry.md);
    $('retune').hidden = !(fromSession && sessionActive);
    $('dlAudio').hidden = !(fromSession && sessionActive);
    showTab('notes');
  }
  function renderHistory() {
    const ul = $('history'); ul.innerHTML = '';
    const all = loadNotes();
    if (!all.length) { const li = document.createElement('li'); li.className = 'muted'; li.textContent = 'No notes yet.'; ul.appendChild(li); return; }
    for (const n of all) {
      const li = document.createElement('li');
      const t = document.createElement('span'); t.className = 'h-title'; t.textContent = n.title; t.onclick = () => openNote(n, currentNote && n.id === currentNote.id);
      const d = document.createElement('span'); d.className = 'h-date'; d.textContent = n.date;
      const x = document.createElement('button'); x.className = 'x'; x.textContent = '×'; x.title = 'Delete';
      x.onclick = () => { if (!confirm('Delete these notes?')) return; LS.set('notes', loadNotes().filter((m) => m.id !== n.id)); if (shown && shown.id === n.id) $('noteView').hidden = true; renderHistory(); };
      li.append(t, d, x); ul.appendChild(li);
    }
  }
  function download(name, text, type) {
    const blob = text instanceof Blob ? text : new Blob([text], { type: type || 'text/plain' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }
  async function copy(text) {
    try { await navigator.clipboard.writeText(text); }
    catch (e) { const ta = document.createElement('textarea'); ta.value = text; document.body.appendChild(ta); ta.select(); document.execCommand('copy'); ta.remove(); }
    toast('Copied.');
  }
  const safeName = (s) => (s || 'notes').replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-').slice(0, 40) || 'notes';
  $('copyNotes').addEventListener('click', () => shown && copy(shown.md));
  $('copyAI').addEventListener('click', () => shown && copy(shown.prompt));
  $('dlNotes').addEventListener('click', () => shown && download(safeName(shown.title) + '.txt', shown.md));
  $('dlAudio').addEventListener('click', () => { if (sessionActive) worker.postMessage({ type: 'wav' }); });
  handlers.wav = (m) => download(safeName(shown ? shown.title : 'class') + '.wav', new Blob([m.buffer], { type: 'audio/wav' }));

  renderProfile(); updateButtons(); renderHistory(); renderModelStatus();
  if (profile) showTab('record');
})();
