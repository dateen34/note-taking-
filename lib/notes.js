/* Turns the teacher-only transcript into organized class notes.
   Pure JavaScript, no AI service needed. Works in the browser and in Node. */
(function (root) {
  'use strict';

  const STOP = new Set(('a about above actually after again against all almost also although always am among an and another any anybody anyone anything are ' +
    'around as ask asked at back be became because become been before being below between both but by can cannot could did do does doing done ' +
    'down during each either else enough even ever every everybody everyone everything few find first for from get gets getting give go goes going ' +
    'gonna good got gotta guys had has have having he her here hers herself him himself his how however i if in into is it its itself just know ' +
    'last least less let lets like little look lot lots made make makes many may me might mine more most much must my myself need never new next ' +
    'no nobody none nor not nothing now of off often oh ok okay on once one only or other others our ours ourselves out over own part people ' +
    'please pretty probably put quite rather really right said same say says see seem seems she should show since so some somebody someone ' +
    'something sometimes still such sure take talk talking tell than thank thanks that thats the their theirs them themselves then there ' +
    'these they thing things think this those though through thus time to today together too took toward try trying turn two under until up ' +
    'upon us use used uses using very want wanna was way we well went were what whatever when where whether which while who whole whom whose ' +
    'why will with within without wont would yeah yes yet you your yours yourself yourselves youre dont doesnt didnt isnt arent cant im ive ' +
    'were weve thats theres heres whats lets alright anyway basically kind sort means called mean remember write going three four five gonna ' +
    'stuff whatever maybe kinda everybody somebody minute minutes second seconds class guys question questions happen happens happened').split(/\s+/));

  const FILLERS = /\b(um+|uh+|uhm+|erm+|er|ah+|hmm+|mm+)\b[,.]?\s*/gi;
  const SOFT_FILLERS = /\b(you know|i mean|like,|sort of|kind of)\s*,?\s*/gi;
  const TOPIC_CUE = /^(?:(?:ok(?:ay)?|alright|all right|so|now|and|well)[, ]+)*(?:moving on|next(?:,| up| we| let| is)|now (?:let'?s|we(?:'re| are)? (?:going|gonna))|let'?s (?:talk|move|look|go|start|turn|switch)|today we(?:'re| are)? (?:going to|gonna|will)|the next (?:thing|topic|part|section|chapter)|another (?:thing|topic|important)|(?:chapter|section|unit|lesson|part) \w+)/i;
  const IMPORTANT = /\b(test|tests|quiz|quizzes|exam|exams|midterm|final|important|importantly|remember|don'?t forget|make sure|write (?:this|that|these) down|key (?:point|idea|thing|concept)|pay attention|need to know|you(?:'ll| will) need|will be on|on the test|memori[sz]e)\b/i;
  const HOMEWORK = /\b(homework|assignment|due|turn (?:it |this |that )?in|worksheet|project|essay|lab report|read (?:chapter|pages?|section)|pages? \d+|study guide|by (?:monday|tuesday|wednesday|thursday|friday|tomorrow|next week))\b/i;
  const PRONOUNS = /^(it|this|that|there|here|he|she|they|we|you|i|which|what|who|one|these|those|everything|something|nothing|anything|so|and|but|because|if|when)$/i;

  function clean(text) {
    return text
      .replace(/\[[^\]]*\]|\([^)]*\)|\*[^*]*\*/g, ' ')
      .replace(FILLERS, '')
      .replace(SOFT_FILLERS, '')
      .replace(/\b(\w+)(\s+\1\b)+/gi, '$1')
      .replace(/\s+([,.!?])/g, '$1')
      .replace(/,\s*,/g, ',')
      .replace(/\s{2,}/g, ' ')
      .trim();
  }

  function capFirst(s) { return s ? s.charAt(0).toUpperCase() + s.slice(1) : s; }
  function stripLead(s) { return s.replace(/^(?:(?:ok(?:ay)?|alright|all right|so|and|now|well|but|yeah|right)[,.]?\s+)+/i, ''); }
  function finish(s) {
    s = capFirst(stripLead(s.trim()));
    if (s && !/[.!?]$/.test(s)) s += '.';
    return s;
  }

  function splitSentences(seg) {
    const text = clean(seg.text);
    if (!text) return [];
    const parts = text.match(/[^.!?]+[.!?]+["')\]]*|[^.!?]+$/g) || [text];
    const out = [];
    let pos = 0;
    const dur = Math.max(0.1, seg.end - seg.start);
    for (let p of parts) {
      p = p.trim();
      const at = seg.start + (pos / Math.max(1, text.length)) * dur;
      pos += p.length + 1;
      if (!p) continue;
      // split run-on sentences (no punctuation for a long time)
      const words = p.split(/\s+/);
      if (words.length > 45) {
        for (let i = 0; i < words.length; i += 30) out.push({ text: words.slice(i, i + 30).join(' '), time: at });
      } else out.push({ text: p, time: at });
    }
    return out;
  }

  function words(s) {
    return (s.toLowerCase().replace(/[’']/g, '').match(/[a-z][a-z-]+/g) || []);
  }
  function contentWords(s) { return words(s).filter((w) => w.length > 2 && !STOP.has(w)); }

  function fmtTime(sec) {
    sec = Math.max(0, Math.round(sec));
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s).padStart(2, '0');
  }
  function titleCase(s) {
    return s.split(/\s+/).map((w, i) => (i > 0 && /^(of|and|the|a|an|in|on|to|for|vs)$/i.test(w) ? w.toLowerCase() : capFirst(w))).join(' ');
  }

  function findDefinitions(sents) {
    const defs = [];
    const seen = new Set();
    const add = (term, meaning, time) => {
      term = term.replace(/^(?:the|a|an)\s+/i, '').replace(/[,.;:]+$/, '').trim();
      meaning = meaning.replace(/[.!?]+$/, '').trim();
      const tw = term.split(/\s+/);
      if (!term || tw.length > 5 || PRONOUNS.test(tw[0]) || meaning.split(/\s+/).length < 2) return;
      if (STOP.has(term.toLowerCase())) return;
      const k = term.toLowerCase();
      if (seen.has(k)) return;
      seen.add(k);
      defs.push({ term: titleCase(term), meaning: capFirst(meaning), time });
    };
    sents.forEach((s, i) => {
      const t = stripLead(s.text);
      let m;
      if ((m = t.match(/^(.{3,80}?)\s+(?:is|are)\s+(?:called|known as|referred to as|named)\s+(?:a |an |the )?([\w\s-]{2,40}?)[.!?]?$/i))) add(m[2], m[1], s.time);
      else if ((m = t.match(/^(?:the |a |an )?([\w\s-]{2,40}?)\s+(?:is|are)\s+(?:defined as|basically|just)\s+(.{8,200})$/i))) add(m[1], m[2], s.time);
      else if ((m = t.match(/^(?:the (?:word|term) )?(?:the |a |an )?([\w\s-]{2,40}?)\s+(?:means|refers to|stands for)\s+(.{6,200})$/i))) add(m[1], m[2], s.time);
      else if ((m = t.match(/\bwe call (?:this|that|it|these|those) (?:a |an |the )?([\w\s-]{2,40}?)[.!?]?$/i)) && i > 0) add(m[1], sents[i - 1].text, s.time);
      else if ((m = t.match(/^(?:the |a |an )?([A-Za-z][\w-]*(?:\s[\w-]+){0,2})\s+(?:is|are)\s+((?:a|an|the)\s+(?:process|type|kind|form|way|part|group|set|thing|place|name|word|study|idea|amount|measure|unit|organ|structure|molecule|event|period|system|method|rule|law|theory|branch)\b.{3,200})$/i))) add(m[1], m[2], s.time);
      else if ((m = t.match(/^(.{3,120}?)\s*,?\s+(?:called|known as)\s+([\w-]+(?:\s[\w-]+)?)[.!?]?$/i))) {
        const pieces = m[1].split(/,|\b(?:through|into|in|of|by|with|from|gets|get|is|are|and|gives|makes|has|have|use|uses)\b/i);
        const meaning = pieces[pieces.length - 1].trim();
        if (contentWords(meaning).length) add(m[2], meaning, s.time);
      }
    });
    return defs;
  }

  function organize(segments, opts) {
    opts = opts || {};
    const sents = [];
    const seen = new Set();
    for (const seg of segments) {
      for (const s of splitSentences(seg)) {
        const k = s.text.toLowerCase().replace(/[^a-z0-9]/g, '');
        if (k.length < 3 || seen.has(k)) continue;
        seen.add(k);
        sents.push(s);
      }
    }
    const notes = { title: opts.title || 'Class notes', date: opts.date || '', teacherMinutes: opts.teacherSeconds ? opts.teacherSeconds / 60 : null, sections: [], remember: [], homework: [], definitions: [], terms: [], questions: [], transcript: segments.slice() };
    if (!sents.length) return notes;

    // ---- split into sections ----
    const sections = [];
    let cur = null;
    sents.forEach((s, i) => {
      const prev = sents[i - 1];
      const gap = prev ? s.time - prev.time : 0;
      const cue = TOPIC_CUE.test(s.text);
      if (!cur || gap > 150 || (cue && cur.sents.length >= 3) || cur.sents.length >= 28) {
        cur = { sents: [], start: s.time, cue: cue ? s.text : null };
        sections.push(cur);
      }
      cur.sents.push(s);
    });
    // fold tiny trailing sections into the previous one
    for (let i = sections.length - 1; i > 0; i--) if (sections[i].sents.length < 2) { sections[i - 1].sents.push(...sections[i].sents); sections.splice(i, 1); }

    // ---- keyword weights (tf-idf across sections) ----
    const df = new Map(), tfAll = new Map();
    sections.forEach((sec) => {
      sec.tf = new Map();
      for (const s of sec.sents) for (const w of contentWords(s.text)) { sec.tf.set(w, (sec.tf.get(w) || 0) + 1); tfAll.set(w, (tfAll.get(w) || 0) + 1); }
      for (const w of sec.tf.keys()) df.set(w, (df.get(w) || 0) + 1);
    });
    // bigrams that repeat
    const bigrams = new Map();
    for (const s of sents) {
      const ws = words(s.text);
      for (let i = 0; i + 1 < ws.length; i++) {
        if (STOP.has(ws[i]) || STOP.has(ws[i + 1]) || ws[i].length < 3 || ws[i + 1].length < 3) continue;
        const b = ws[i] + ' ' + ws[i + 1];
        bigrams.set(b, (bigrams.get(b) || 0) + 1);
      }
    }
    const N = sections.length;

    // ---- definitions, reminders, homework, questions ----
    notes.definitions = findDefinitions(sents);
    for (const s of sents) {
      const t = finish(s.text);
      if (HOMEWORK.test(s.text)) notes.homework.push({ text: t, time: s.time });
      else if (IMPORTANT.test(s.text)) notes.remember.push({ text: t, time: s.time });
      if (/\?\s*$/.test(s.text) && contentWords(s.text).length >= 3 && !/\b(questions?|any(one|body)|ready|got it|make sense|understand|okay|right)\?\s*$/i.test(s.text))
        notes.questions.push({ text: capFirst(stripLead(s.text.trim())), time: s.time });
    }
    notes.questions = notes.questions.slice(0, 8);

    // ---- key terms ----
    const termScore = new Map();
    for (const [w, c] of tfAll) if (c >= 2 && w.length >= 4) termScore.set(w, c * (1 + Math.log(1 + N / (df.get(w) || 1))));
    for (const [b, c] of bigrams) if (c >= 2) { termScore.set(b, c * 3); for (const p of b.split(' ')) termScore.delete(p); }
    for (const d of notes.definitions) termScore.set(d.term.toLowerCase(), 1e6);
    notes.terms = [...termScore.entries()].sort((a, b) => b[1] - a[1]).slice(0, 14).map(([w]) => { const d = notes.definitions.find((x) => x.term.toLowerCase() === w); return d ? d.term : titleCase(w); });

    // ---- sections: title + key points ----
    notes.sections = sections.map((sec, idx) => {
      let title = null;
      if (sec.cue) {
        const m = stripLead(sec.cue).match(/(?:about|on to|onto|to|on|at|is|with)\s+(?:the |a |an )?([^,.!?]{3,50})/i);
        if (m) {
          const words6 = m[1].trim().split(/\s+/).filter((w) => !/^(talk|going|gonna|learn|look|start|today|now|move|go)$/i.test(w));
          while (words6.length && /^(about|to|on|onto|the|a|an)$/i.test(words6[0])) words6.shift();
          words6.length = Math.min(words6.length, 5);
          if (words6.length && contentWords(words6.join(' ')).length) title = titleCase(words6.join(' '));
        }
      }
      const scored = [...sec.tf.entries()].map(([w, c]) => [w, c * Math.log(1 + (N + 1) / (df.get(w) || 1))]).sort((a, b) => b[1] - a[1]);
      if (!title) title = scored.slice(0, 3).map(([w]) => titleCase(w)).join(', ') || 'Part ' + (idx + 1);
      const weight = new Map(scored);
      const ranked = sec.sents.map((s, i) => {
        const cw = contentWords(s.text);
        let sc = 0;
        for (const w of cw) sc += (weight.get(w) || 0) + (termScore.has(w) ? 1 : 0);
        sc /= Math.sqrt(Math.max(4, words(s.text).length));
        if (IMPORTANT.test(s.text)) sc *= 1.6;
        if (/\b(1[0-9]{3}|20[0-9]{2})\b|\d+%|\bpercent\b/.test(s.text)) sc *= 1.3;
        if (/\?\s*$/.test(s.text)) sc *= 0.5;
        if (cw.length < 3) sc *= 0.3;
        return { s, i, sc };
      });
      const keep = Math.min(8, Math.max(2, Math.ceil(sec.sents.length * 0.5)));
      const chosen = ranked.slice().sort((a, b) => b.sc - a.sc).slice(0, keep).sort((a, b) => a.i - b.i);
      return { title, start: sec.start, points: chosen.map((c) => finish(c.s.text)) };
    });
    return notes;
  }

  function toMarkdown(n) {
    const L = [];
    L.push('# ' + n.title + (n.date ? ' (' + n.date + ')' : ''));
    if (n.teacherMinutes != null) L.push('_Teacher-only notes from ' + Math.max(1, Math.round(n.teacherMinutes)) + ' min of teacher speech_');
    L.push('');
    if (!n.sections.length) { L.push('No teacher speech was found in this recording.'); return L.join('\n'); }
    if (n.remember.length) { L.push('## Remember'); n.remember.forEach((r) => L.push('- ' + r.text)); L.push(''); }
    if (n.homework.length) { L.push('## Homework and due dates'); n.homework.forEach((r) => L.push('- ' + r.text)); L.push(''); }
    if (n.definitions.length) { L.push('## Definitions'); n.definitions.forEach((d) => L.push('- **' + d.term + '**: ' + d.meaning)); L.push(''); }
    if (n.terms.length) { L.push('## Key terms'); L.push(n.terms.join(' · ')); L.push(''); }
    n.sections.forEach((s, i) => {
      L.push('## ' + (i + 1) + '. ' + s.title + ' [' + fmtTime(s.start) + ']');
      s.points.forEach((p) => L.push('- ' + p));
      L.push('');
    });
    if (n.questions.length) { L.push('## Questions the teacher asked'); n.questions.forEach((q) => L.push('- ' + q.text)); L.push(''); }
    L.push('## Full transcript (teacher only)');
    n.transcript.forEach((t) => L.push('[' + fmtTime(t.start) + '] ' + clean(t.text)));
    return L.join('\n');
  }

  function aiPrompt(n) {
    return 'Here is a transcript of my teacher\'s lesson' + (n.title ? ' for ' + n.title : '') + '. Turn it into clear, organized study notes: ' +
      'headings for each topic, bullet points for key ideas, a list of vocabulary with definitions, anything the teacher said will be on a test, ' +
      'homework and due dates, and 5 practice questions at the end. Only use what the teacher said.\n\nTRANSCRIPT:\n' +
      n.transcript.map((t) => '[' + fmtTime(t.start) + '] ' + clean(t.text)).join('\n');
  }

  const api = { organize, toMarkdown, aiPrompt, fmtTime, clean };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Notes = api;
})(typeof self !== 'undefined' ? self : this);
