// Voice engines and the reading player.
import { tokAtChar, charWeights } from './speechtext.js';

// ---------------------------------------------------------------- device voices (Web Speech API)
export class SystemEngine {
  constructor() {
    this.kind = 'system';
    this.gen = 0;
    this.boundarySeen = false;
    this.ready = 'speechSynthesis' in window;
  }
  voices() {
    if (!this.ready) return [];
    return speechSynthesis.getVoices();
  }
  onVoicesChanged(fn) { if (this.ready) speechSynthesis.addEventListener('voiceschanged', fn); }

  speak(text, { voiceURI, rate, onWord, onStart, onEnd, onError }) {
    const g = ++this.gen;
    const go = () => {
      if (g !== this.gen) return;
      const u = new SpeechSynthesisUtterance(text);
      const v = this.voices().find((x) => x.voiceURI === voiceURI);
      if (v) { u.voice = v; u.lang = v.lang; } else u.lang = 'en-US';
      u.rate = rate;
      let started = false, ended = false;
      const finish = () => { if (ended || g !== this.gen) return; ended = true; clearTimeout(this.wd); onEnd(); };
      u.onstart = () => { if (g !== this.gen) return; started = true; onStart?.(); };
      u.onboundary = (e) => {
        if (g !== this.gen || (e.name && e.name !== 'word')) return;
        this.boundarySeen = true;
        onWord?.(e.charIndex);
      };
      u.onend = finish;
      u.onerror = (e) => {
        if (g !== this.gen || e.error === 'interrupted' || e.error === 'canceled') return;
        clearTimeout(this.wd); onError?.(e.error || 'speech error');
      };
      this.u = u; // keep a reference: Chrome can garbage-collect utterances mid-speech
      speechSynthesis.resume();
      speechSynthesis.speak(u);
      // Watchdog: some Android builds drop onend; finish when the synthesizer has gone quiet.
      const expect = (text.length / 14) / rate * 1000;
      const check = () => {
        if (g !== this.gen || ended) return;
        if (!speechSynthesis.speaking && !speechSynthesis.pending) { if (started || Date.now() - t0 > 4000) finish(); else this.wd = setTimeout(check, 500); }
        else this.wd = setTimeout(check, 1000);
      };
      const t0 = Date.now();
      clearTimeout(this.wd);
      this.wd = setTimeout(check, Math.max(3000, expect * 1.5));
    };
    if (speechSynthesis.speaking || speechSynthesis.pending) { speechSynthesis.cancel(); setTimeout(go, 80); } else go();
  }
  stop() { this.gen++; clearTimeout(this.wd); if (this.ready) speechSynthesis.cancel(); }
}

// ---------------------------------------------------------------- Kokoro neural voice
// [id, name, description]
export const KOKORO_VOICES = [
  ['bm_daniel', 'Daniel', 'British, male'],
  ['bm_george', 'George', 'British, male'],
  ['bm_lewis', 'Lewis', 'British, male'],
  ['af_heart', 'Heart', 'American, female'],
];
export const DEFAULT_VOICE = 'bm_george';
// Piper voices (rhasspy/piper-voices, medium quality, 63 MB each): [id, name, description]
export const PIPER_VOICES = [
  ['en_GB-alan-medium', 'Alan', 'British, male'],
  ['en_GB-northern_english_male-medium', 'Northern', 'British (northern English), male'],
  ['en_GB-cori-medium', 'Cori', 'British, female'],
  ['en_US-lessac-medium', 'Lessac', 'American, female'],
];
export const DEFAULT_PIPER = 'en_GB-alan-medium';
// Recorded samples on the Piper project's site, to hear a voice before downloading it.
export const piperSample = (id) => { const [region, name, quality] = id.split('-'); return `https://rhasspy.github.io/piper-samples/samples/${region.split('_')[0]}/${region}/${name}/${quality}/speaker_0.mp3`; };

function wavBlob(pcm, sr) {
  const n = pcm.length, buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt '); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, sr, true); v.setUint32(28, sr * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) { const s = Math.max(-1, Math.min(1, pcm[i])); v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true); }
  return new Blob([buf], { type: 'audio/wav' });
}

// A voice model running in a worker: Kokoro (kokoro-worker.js) or Piper (piper-worker.js).
export class NeuralEngine {
  constructor(workerFile) {
    this.kind = 'neural';
    this.workerFile = workerFile;
    this.worker = null;
    this.ready = false;
    this.loading = null;
    this.pendingLoad = null;
    this.loadedVoice = null;  // Piper loads one voice at a time; Kokoro has all its voices at once ('')
    this.cache = new Map();   // key -> Promise<{url, dur, ms}>
    this.order = [];
    this.pendingGen = new Map();
    this.nextId = 1;
    this.chain = Promise.resolve();
    this.audio = new Audio();
    this.audio.preservesPitch = true;
    this.gen = 0;
    this.rtf = null;          // generation time / audio time (below 1 = faster than real time)
  }

  _onMessage(m) {
    const L = this.pendingLoad;
    if (m.type === 'progress') {
      if (!L) return;
      L.files.set(m.file, [m.loaded, m.total, m.cached]);
      let l = 0, t = 0, cached = true;
      for (const [a, b, c] of L.files.values()) { l += a; t += b; cached &&= c; }
      L.onProgress?.(l, t, null, cached); // cached: read from the device, not downloaded
    } else if (m.type === 'note') L?.onProgress?.(null, null, m.text);
    else if (m.type === 'ready') {
      this.pendingLoad = null; this.loading = null;
      this.ready = true; this.device = m.device; this.info = m; this.loadedVoice = L?.voice ?? '';
      L?.resolve(m);
    } else if (m.type === 'error') {
      this.pendingLoad = null;
      this.unload();
      L?.reject(Object.assign(new Error(m.error), { code: m.code, gpu: m.gpu }));
    } else if (m.type === 'audio' || m.type === 'genError') {
      const p = this.pendingGen.get(m.id);
      this.pendingGen.delete(m.id);
      if (!p) return;
      if (m.type === 'genError') p.reject(new Error(m.error));
      else {
        const dur = m.pcm.length / m.sr;
        const r = (m.ms / 1000) / Math.max(0.3, dur);
        this.rtf = this.rtf == null ? r : this.rtf * 0.7 + r * 0.3;
        p.resolve({ url: URL.createObjectURL(wavBlob(m.pcm, m.sr)), dur, ms: m.ms });
      }
    }
  }

  // Loads the model (and, for Piper, the given voice; another voice replaces it in the same worker).
  // With check, the worker first verifies its output (see voicecheck.js).
  load(onProgress, { check = false, voice = '' } = {}) {
    if (this.ready && this.loadedVoice === voice) return Promise.resolve(this.info);
    if (this.loading) {
      if (this.pendingLoad?.voice === voice) return this.loading;
      return this.loading.catch(() => {}).then(() => this.load(onProgress, { check, voice }));
    }
    if (!this.worker) {
      this.worker = new Worker(new URL(this.workerFile, import.meta.url), { type: 'module' });
      this.worker.onmessage = (e) => this._onMessage(e.data);
    }
    this.ready = false;
    this.loading = new Promise((resolve, reject) => { this.pendingLoad = { resolve, reject, onProgress, voice, files: new Map() }; });
    this.worker.postMessage({ type: 'load', check, voice });
    return this.loading;
  }

  // Frees the model (when it failed its check, or before checking again).
  unload() {
    this.stop();
    this.worker?.terminate();
    this.worker = null;
    this.ready = false;
    this.loading = null;
    this.loadedVoice = null;
    if (this.pendingLoad) { this.pendingLoad.reject(new Error('voice unloaded')); this.pendingLoad = null; }
    for (const p of this.pendingGen.values()) p.reject(new Error('voice unloaded'));
    this.pendingGen.clear();
    for (const op of this.cache.values()) op.then((v) => URL.revokeObjectURL(v.url)).catch(() => {});
    this.cache.clear();
    this.order = [];
    this.chain = Promise.resolve();
  }

  request(text, voice) {
    const key = voice + '|' + text;
    if (this.cache.has(key)) return this.cache.get(key);
    // Generation waits for a voice being loaded (e.g. after switching Piper voices).
    const p = (this.chain = this.chain.then(() => this.loading?.catch(() => {})).then(() => new Promise((resolve, reject) => {
      if (!this.worker) { reject(new Error('the voice is not loaded')); return; }
      const id = this.nextId++;
      this.pendingGen.set(id, { resolve, reject });
      this.worker.postMessage({ type: 'gen', id, text, voice });
    })).catch(() => {}));
    const out = p.then((v) => { if (!v) throw new Error('generation failed'); return v; });
    this.cache.set(key, out);
    this.order.push(key);
    while (this.order.length > 24) {
      const old = this.order.shift();
      const op = this.cache.get(old);
      this.cache.delete(old);
      op?.then((v) => { if (v && this.audio.src !== v.url) URL.revokeObjectURL(v.url); }).catch(() => {});
    }
    return out;
  }

  async speak(text, { voice, rate, onProgress, onStart, onEnd, onError, onWaiting }) {
    const g = ++this.gen;
    this.audio.pause();
    cancelAnimationFrame(this.raf);
    let clip;
    const t = setTimeout(() => { if (g === this.gen) onWaiting?.(true); }, 250);
    try { clip = await this.request(text, voice); } catch (err) { clearTimeout(t); if (g === this.gen) onError?.(String(err.message || err)); return; }
    clearTimeout(t);
    if (g !== this.gen) return;
    onWaiting?.(false);
    const a = this.audio;
    a.src = clip.url;
    a.playbackRate = rate;
    a.preservesPitch = true;
    a.onended = () => { if (g === this.gen) { cancelAnimationFrame(this.raf); onEnd(); } };
    a.onerror = () => { if (g === this.gen) onError?.('audio playback error'); };
    const tick = () => {
      if (g !== this.gen) return;
      if (a.duration) onProgress?.(a.currentTime / a.duration);
      this.raf = requestAnimationFrame(tick);
    };
    try { await a.play(); } catch (err) { if (g === this.gen) onError?.(String(err.message || err)); return; }
    onStart?.();
    tick();
  }
  pause() { this.audio.pause(); cancelAnimationFrame(this.raf); }
  resume() {
    if (!this.audio.src || this.audio.ended) return false;
    const g = this.gen;
    this.audio.play().catch(() => {});
    const tick = () => { if (g !== this.gen) return; if (this.audio.duration && this._onProgress) this._onProgress(this.audio.currentTime / this.audio.duration); this.raf = requestAnimationFrame(tick); };
    tick();
    return true;
  }
  setRate(r) { this.audio.playbackRate = r; }
  stop() { this.gen++; this.audio.pause(); cancelAnimationFrame(this.raf); }
}

// ---------------------------------------------------------------- player
// The adapter connects the player to the document:
//   units(bi) -> [{a, b, text, map}] | 'wait' (page still being recognised) | null
//   nextReadable(bi, dir) -> block index or -1
//   peek(bi, ui, n) -> next n unit texts (for prefetching audio)
//   onPos(bi, ui, tok), onWord(bi, ui, tok), onState(playing), onWait(bi | null, text), onEnd(), onUnitDone(chars, sec), onError(msg)
export class Player {
  constructor(adapter) {
    this.a = adapter;
    this.playing = false;
    this.bi = 0; this.ui = 0; this.tok = -1;
    this.resumeTok = null;
    this.rate = 1;
    this.engine = null;
    this.voice = null;
    this.seq = 0;
    this.cps = 14;           // spoken characters per second at 1x (calibrated as we go)
  }
  setEngine(engine, voice) {
    if (engine === this.engine) { if (voice !== this.voice) this.setVoice(voice); return; }
    const was = this.playing;
    if (was) this.pause();
    this.engine?.stop();
    this.engine = engine; this.voice = voice;
    this.paused = false; // a paused sentence of the previous engine is not resumed: it starts again
    if (was) this.play();
  }
  setVoice(voice) {
    this.voice = voice;
    if (this.playing) { this._halt(); this.resumeTok = this.tok >= 0 ? this.tok : null; this._speak(this.resumeTok); }
    else this.paused = false; // play starts the sentence again in the new voice
  }

  play() {
    if (this.playing || !this.engine) return;
    this.playing = true;
    this.a.onState(true);
    if (this.engine.kind === 'neural' && this.paused && this.engine.resume()) { this.paused = false; this._startEstimator(true); return; }
    this.paused = false;
    this._speak(this.resumeTok);
  }
  pause() {
    if (!this.playing) return;
    this.playing = false;
    clearInterval(this.est);
    if (this.engine.kind === 'neural') { this.engine.pause(); this.paused = true; }
    else { this.engine.stop(); this.resumeTok = this.tok >= 0 ? this.tok : null; }
    this.a.onState(false);
  }
  toggle() { this.playing ? this.pause() : this.play(); }

  _halt() { this.seq++; clearInterval(this.est); this.engine?.stop(); this.paused = false; }

  seek(bi, ui = 0, tok = null) {
    this._halt();
    this.bi = bi; this.ui = ui; this.resumeTok = tok; this.tok = tok ?? -1;
    const units = this.a.units(bi);
    if (Array.isArray(units) && units.length) {
      if (tok != null) { const k = units.findIndex((u) => tok >= u.a && tok < u.b); if (k >= 0) this.ui = k; }
      this.ui = Math.min(this.ui, units.length - 1);
    }
    this.a.onPos(this.bi, this.ui, this.tok);
    if (this.playing) this._speak(this.resumeTok);
  }
  nextSentence() {
    const units = this.a.units(this.bi);
    if (Array.isArray(units) && this.ui + 1 < units.length) this.seek(this.bi, this.ui + 1);
    else this.nextPara();
  }
  prevSentence() {
    const units = this.a.units(this.bi);
    const fresh = Date.now() - (this.unitStart || 0) < 1500;
    if (this.tok >= 0 && !fresh && Array.isArray(units) && units[this.ui] && this.tok > units[this.ui].a) return this.seek(this.bi, this.ui);
    if (this.ui > 0) return this.seek(this.bi, this.ui - 1);
    const pb = this.a.nextReadable(this.bi, -1);
    if (pb < 0) return this.seek(this.bi, 0);
    const pu = this.a.units(pb);
    this.seek(pb, Array.isArray(pu) ? Math.max(0, pu.length - 1) : 0);
  }
  nextPara() { const nb = this.a.nextReadable(this.bi, +1); if (nb >= 0) this.seek(nb, 0); }
  prevPara() {
    if (this.ui > 0 || (this.tok >= 0 && Date.now() - (this.unitStart || 0) > 1500)) return this.seek(this.bi, 0);
    const pb = this.a.nextReadable(this.bi, -1);
    if (pb >= 0) this.seek(pb, 0);
  }
  setRate(r) {
    this.rate = r;
    if (!this.playing) return;
    if (this.engine.kind === 'neural') this.engine.setRate(r);
    else { this._halt(); this._speak(this.tok >= 0 ? this.tok : null); }
  }
  // Called when the document is rebuilt (e.g. a page finished OCR) or a waiting page is ready.
  kick() { if (this.playing && this.waiting) { this.waiting = false; this._speak(this.resumeTok); } }

  _speak(fromTok) {
    const seq = ++this.seq;
    clearInterval(this.est);
    let units = this.a.units(this.bi);
    if (units === 'wait') { this.waiting = true; this.a.onWait(this.bi, 'Recognising text on this page…'); return; }
    this.waiting = false;
    if (!units || !units.length) {
      const nb = this.a.nextReadable(this.bi, +1);
      if (nb < 0) return this._finish();
      this.bi = nb; this.ui = 0;
      return this._speak(null);
    }
    if (this.ui >= units.length) this.ui = units.length - 1;
    const u = units[this.ui];
    let offset = 0, k0 = 0;
    if (fromTok != null) {
      for (let k = 0; k < u.map.length; k += 2) if (u.map[k + 1] >= fromTok) { k0 = k; offset = u.map[k]; break; }
    }
    const text = u.text.slice(offset);
    const firstTok = u.map[k0 + 1] ?? u.a;
    this.tok = firstTok;
    this.resumeTok = null;
    this.a.onPos(this.bi, this.ui, firstTok);
    this.a.onWait(null);
    const subMap = [];
    for (let k = k0; k < u.map.length; k += 2) subMap.push(u.map[k] - offset, u.map[k + 1]);
    const weights = charWeights(text, subMap);
    const setTok = (t) => { if (seq !== this.seq || t == null || t < 0 || t === this.tok) return; this.tok = t; this.a.onWord(this.bi, this.ui, t); };
    const byFrac = (f) => {
      let acc = 0; const target = f * weights.total;
      for (let k = 0; k < weights.w.length; k++) { acc += weights.w[k]; if (acc >= target) return subMap[k * 2 + 1]; }
      return subMap[subMap.length - 1];
    };
    this._byFrac = byFrac; this._setTok = setTok;
    const started = performance.now();
    this.unitStart = Date.now();
    const done = () => {
      if (seq !== this.seq) return;
      clearInterval(this.est);
      const secs = (performance.now() - started) / 1000;
      if (secs > 0.8 && offset === 0) this.a.onUnitDone(text.length, secs * this.rate);
      this._next();
    };
    const err = (msg) => { if (seq !== this.seq) return; this.a.onError(msg); this.pause(); };

    if (this.engine.kind === 'neural') {
      this.engine._onProgress = (f) => setTok(byFrac(f));
      this.engine.speak(text, {
        voice: this.voice, rate: this.rate, onEnd: done, onError: err,
        onProgress: (f) => setTok(byFrac(f)),
        onWaiting: (w) => this.a.onWait(w ? this.bi : null, w ? 'Preparing voice…' : ''),
      });
      for (const t of this.a.peek(this.bi, this.ui, 5)) this.engine.request(t, this.voice).catch(() => {});
    } else {
      const sysStart = { t: 0 };
      this.engine.speak(text, {
        voiceURI: this.voice, rate: this.rate, onEnd: done, onError: err,
        onStart: () => { sysStart.t = performance.now(); this._startEstimator(false, sysStart, text.length); },
        onWord: (ch) => setTok(tokAtChar(subMap, ch)),
      });
    }
  }

  // Fallback tracker when the device voice reports no word positions.
  _startEstimator(neural, sys, len) {
    clearInterval(this.est);
    if (neural || this.engine.boundarySeen) return;
    const t0 = sys?.t || performance.now();
    this.est = setInterval(() => {
      if (this.engine.boundarySeen) { clearInterval(this.est); return; }
      const f = Math.min(1, ((performance.now() - t0) / 1000) * this.cps * this.rate / Math.max(1, len));
      this._setTok?.(this._byFrac(f));
    }, 120);
  }

  _next() {
    const units = this.a.units(this.bi);
    this.ui++;
    if (!Array.isArray(units) || this.ui >= units.length) {
      const nb = this.a.nextReadable(this.bi, +1);
      if (nb < 0) return this._finish();
      this.bi = nb; this.ui = 0;
    }
    if (this.playing) this._speak(null);
    else this.a.onPos(this.bi, this.ui, -1);
  }
  _finish() {
    this.playing = false;
    this.a.onState(false);
    this.a.onEnd();
  }
}
