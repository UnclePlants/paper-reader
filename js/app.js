import * as store from './store.js';
import { openPdf, renderPage, getOutline, getPageLabels, getInfo } from './pdf.js';
import { extractTextPage } from './extract.js';
import { analyze, lineText } from './layout.js';
import { blockReadable, tokSkipped, splitUnits, unitText, blockChars } from './speechtext.js';
import { SystemEngine, NeuralEngine, KOKORO_VOICES, DEFAULT_VOICE, PIPER_VOICES, DEFAULT_PIPER, piperSample, Player } from './speech.js';
import * as cite from './cite.js';
import { ocrPages } from './ocr.js';
import { deleteFiles, isModelFile, storedNames } from './modelstore.js';

const LAYOUT_VERSION = 2; // bump when extract.js or ocr.js change what is stored per page
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));

// ------------------------------------------------------------------ settings
const DEFAULTS = {
  voiceFamily: 'kokoro', neuralVoice: DEFAULT_VOICE, piperVoice: DEFAULT_PIPER, sysVoice: '', rate: 1,
  voiceChecks: {}, notices: {},
  skipNotes: true, skipMarkers: true, skipCites: true, skipBack: true, skipCaptions: true,
  fontSize: 19, activeScale: 1.3, theme: 'light', lightTheme: 'light', wake: true, autosave: true, citeStyle: 'apa', lookup: true, view: 'text',
  cps: { system: 14, neural: 14 },
};
const S = { ...DEFAULTS, ...JSON.parse(localStorage.getItem('pr-settings') || '{}') };
S.cps = { ...DEFAULTS.cps, ...(S.cps || {}) };
if (!S.voiceListV2 || !KOKORO_VOICES.some(([id]) => id === S.neuralVoice)) { S.neuralVoice = DEFAULT_VOICE; S.voiceListV2 = true; }
S.voiceChecks = S.voiceChecks || {}; S.voiceChecks.piper = S.voiceChecks.piper || {}; S.notices = S.notices || {};
if (!PIPER_VOICES.some(([id]) => id === S.piperVoice)) S.piperVoice = DEFAULT_PIPER;
const UA = navigator.userAgent;
// Three kinds of voice, most natural first:
//  - Kokoro: needs the graphics chip (WebGPU), and some graphics chips compute it wrongly (static, whistles);
//  - Piper: runs on the processor, on any device;
//  - the device's own voice.
// The kind chosen in Settings reads if it works here, otherwise the next one. Each model checks its own output
// the first time (voicecheck.js). A pass is checked again after each browser update (the model is already on the
// device, so that is quick); a failure stands until "Check again", because checking means downloading again.
function kokoroBlocked() {
  if (!navigator.gpu || S.voiceChecks.nogpu === UA) return 'nogpu';
  const c = S.voiceChecks.gpu;
  return c && !c.ok ? 'distorted' : '';
}
const piperBlocked = (v) => (S.voiceChecks.piper[v] && !S.voiceChecks.piper[v].ok ? 'piperfail' : '');
// The voice that reads: {kind, voice, key, why}; why says why it is not the one chosen ('' if it is).
function voicePlan() {
  if (app.voiceFallback) return { kind: 'device', key: 'device', why: 'unavailable' };
  let why = '';
  if (S.voiceFamily === 'kokoro') {
    why = kokoroBlocked();
    if (!why) return { kind: 'kokoro', voice: S.neuralVoice, key: 'kokoro', why };
  }
  if (S.voiceFamily !== 'device') {
    if (!piperBlocked(S.piperVoice)) return { kind: 'piper', voice: S.piperVoice, key: 'piper:' + S.piperVoice, why };
    why = 'piperfail';
  }
  return { kind: 'device', key: 'device', why };
}
const saveSettings = () => localStorage.setItem('pr-settings', JSON.stringify(S));

const darkQuery = matchMedia('(prefers-color-scheme: dark)');
// 'auto' follows the device (Android's dark theme, which can switch on at night).
const shownTheme = () => (S.theme === 'auto' ? (darkQuery.matches ? 'dark' : S.lightTheme || 'light') : S.theme);
const MOON = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z"/></svg>';
const SUN = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2.5v2.5M12 19v2.5M2.5 12H5M19 12h2.5M5.3 5.3l1.8 1.8M16.9 16.9l1.8 1.8M5.3 18.7l1.8-1.8M16.9 7.1l1.8-1.8"/></svg>';
function applyDisplay() {
  const t = shownTheme();
  document.documentElement.dataset.theme = t;
  document.documentElement.style.setProperty('--font', S.fontSize + 'px');
  document.documentElement.style.setProperty('--active', S.activeScale);
  document.querySelector('meta[name=theme-color]').content = t === 'dark' ? '#0f0f12' : '#2b2a33';
  for (const b of document.querySelectorAll('.themebtn')) {
    b.innerHTML = t === 'dark' ? SUN : MOON;
    b.title = t === 'dark' ? 'Light pages' : 'Dark pages';
  }
}
applyDisplay();
darkQuery.addEventListener?.('change', () => { if (S.theme === 'auto') applyDisplay(); });
// The moon / sun button: dark, or back to the light theme last used (light or sepia).
for (const b of document.querySelectorAll('.themebtn')) b.onclick = () => {
  if (shownTheme() === 'dark') S.theme = S.lightTheme || 'light';
  else { if (S.theme !== 'auto') S.lightTheme = S.theme; S.theme = 'dark'; }
  applyDisplay(); saveSettings();
  if ($('#themeSel')) $('#themeSel').value = S.theme;
};

// ------------------------------------------------------------------ state
const app = {
  doc: null, pdf: null, pages: [], outline: [], pdfLabels: null, model: null,
  keyIndex: new Map(), unitsCache: new Map(), readable: [], chars: [], prefix: [],
  highlights: [], hlKeys: new Set(), hlRanges: new Map(), marker: false,
  activeBi: -1, activeEl: null, activeSpans: null, curUnit: null, curTok: -1,
  blockEls: [], userScrollAt: 0, pageObs: null, rendered: new Map(),
  openGen: 0, voiceFallback: false, piperStored: new Set(),
};

// ------------------------------------------------------------------ ui helpers
let toastTimer;
function toast(msg, actionLabel, action, ms = 3500) {
  const t = $('#toast');
  t.innerHTML = `<span>${esc(msg)}</span>` + (actionLabel ? `<button>${esc(actionLabel)}</button>` : '');
  t.classList.remove('hidden');
  if (actionLabel) t.querySelector('button').onclick = () => { t.classList.add('hidden'); action(); };
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), ms);
}
function busy(text, frac) {
  const b = $('#busy');
  if (text === false) {
    b.classList.add('hidden');
    for (const id of ['#busyTitle', '#busySteps', '#busyNote', '#busyActs']) $(id).classList.add('hidden');
    return;
  }
  b.classList.remove('hidden');
  $('#busyText').textContent = text;
  $('#busyFill').style.width = frac != null ? Math.round(frac * 100) + '%' : '0';
}

// The preparation screen shown while a document is opened: the text appears only when all steps are done.
const CANCEL = new Error('cancelled');
const PREP_STEPS = [['read', 'Reading the PDF'], ['ocr', 'Recognising the scanned pages'], ['voice', 'Loading the voice'], ['first', 'Preparing the first sentences']];
function startPrep(title) {
  let rejectCancel;
  const prep = {
    cancelled: false,
    cancelP: new Promise((_, rej) => { rejectCancel = rej; }),
    step(k) {
      let before = true;
      for (const li of $('#busySteps').children) {
        const me = li.dataset.k === k;
        if (me) before = false;
        li.classList.toggle('now', me);
        li.classList.toggle('done', before);
      }
      prep.progress('', null);
    },
    skip(k) { $(`#busySteps li[data-k="${k}"]`).classList.add('skip'); },
    progress(text, frac) {
      $('#busyText').textContent = text || '';
      $('#busyFill').style.width = frac != null ? (Math.max(0, Math.min(1, frac)) * 100).toFixed(1) + '%' : '0';
    },
    // Shows a question with buttons; resolves with the index of the button pressed.
    ask(text, labels) {
      prep.progress(text, null);
      return new Promise((resolve) => {
        const acts = $('#busyActs');
        acts.querySelectorAll('.ask').forEach((b) => b.remove());
        labels.forEach((l, i) => {
          const b = document.createElement('button');
          b.className = 'btn ask' + (i === 0 ? ' primary' : '');
          b.textContent = l;
          b.onclick = () => { acts.querySelectorAll('.ask').forEach((x) => x.remove()); resolve(i); };
          acts.prepend(b);
        });
      });
    },
    close() { busy(false); },
  };
  prep.cancelP.catch(() => {});
  $('#busyTitle').textContent = title;
  $('#busySteps').innerHTML = PREP_STEPS.map(([k, t]) => `<li data-k="${k}">${esc(t)}</li>`).join('');
  $('#busyNote').textContent = 'The text appears when everything is ready. Keep the app open: the screen stays on until then.';
  $('#busyActs').innerHTML = '<button class="btn back">Back to library</button>';
  $('#busyActs .back').onclick = () => { prep.cancelled = true; rejectCancel(CANCEL); prep.close(); showLibrary(); };
  for (const id of ['#busyTitle', '#busySteps', '#busyNote', '#busyActs']) $(id).classList.remove('hidden');
  $('#busy').classList.remove('hidden');
  return prep;
}

// Keeps the screen on while a document is being prepared (the work stops if the tablet sleeps).
let prepLock = null;
async function holdScreen(on) {
  try {
    if (on && 'wakeLock' in navigator && !prepLock) prepLock = await navigator.wakeLock.request('screen');
    else if (!on && prepLock) { await prepLock.release(); prepLock = null; }
  } catch { /* not allowed */ }
}
const sheets = ['#tocSheet', '#hlSheet', '#setSheet'];
function openSheet(id) {
  sheets.forEach((s) => $(s).classList.toggle('hidden', s !== id));
  $('#scrim').classList.remove('hidden');
}
function closeSheets() { sheets.forEach((s) => $(s).classList.add('hidden')); $('#scrim').classList.add('hidden'); }
$('#scrim').onclick = closeSheets;
document.querySelectorAll('.sheet .close').forEach((b) => (b.onclick = closeSheets));

function fmtDur(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '–';
  const m = Math.round(sec / 60);
  if (m < 1) return '< 1 min';
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`;
}

// ------------------------------------------------------------------ engines & player
const sysEngine = new SystemEngine();
const kokoro = new NeuralEngine('./kokoro-worker.js');
const piper = new NeuralEngine('./piper-worker.js');

const adapter = {
  units: unitsFor,
  nextReadable,
  peek(bi, ui, n) {
    const out = [];
    let b = bi, u = ui + 1;
    for (let guard = 0; guard < 20 && out.length < n && b >= 0; guard++) {
      const units = unitsFor(b);
      if (Array.isArray(units)) while (u < units.length && out.length < n) out.push(units[u++].text);
      if (out.length < n) { b = nextReadable(b, 1); u = 0; }
    }
    return out;
  },
  onPos: (bi, ui, tok) => setActive(bi, ui, tok),
  onWord: (bi, ui, tok) => setWord(tok),
  onState: (playing) => {
    $('#playBtn').textContent = playing ? '⏸' : '▶';
    setWake(playing);
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = playing ? 'playing' : 'paused';
    if (!playing) saveProgress(true);
  },
  onWait: (bi, text) => { app.waitText = bi == null ? '' : text; updateInfo(); },
  onEnd: () => toast('Finished reading this document.'),
  onUnitDone: (chars, sec) => {
    const k = player.engine?.kind || 'system';
    const v = chars / sec;
    if (v > 5 && v < 40) { S.cps[k] = S.cps[k] * 0.85 + v * 0.15; player.cps = S.cps[k]; saveSettingsSoon(); }
  },
  onError: (msg) => toast('Voice error: ' + msg),
};
const player = new Player(adapter);
let saveSetTimer;
const saveSettingsSoon = () => { clearTimeout(saveSetTimer); saveSetTimer = setTimeout(saveSettings, 4000); };

function unitsFor(bi) {
  const b = app.model?.blocks[bi];
  if (!b) return null;
  if (b.k === 'ocr') return [];
  if (!app.readable[bi]) return [];
  let u = app.unitsCache.get(bi);
  if (!u) {
    u = splitUnits(b.toks).map(([a, e]) => ({ a, b: e, ...unitText(b.toks, a, e, S) })).filter((x) => x.text.trim());
    app.unitsCache.set(bi, u);
  }
  return u;
}
function nextReadable(bi, dir) {
  const n = app.model?.blocks.length || 0;
  for (let i = bi + dir; i >= 0 && i < n; i += dir) if (app.readable[i]) return i;
  return -1;
}

// Device voice: the saved one if it still exists, else English (British first) on the device itself.
function pickSysVoice() {
  const vs = sysEngine.voices();
  if (!vs.length) return;
  if (vs.some((v) => v.voiceURI === S.sysVoice)) return;
  const v = vs.find((x) => /^en[-_]GB/i.test(x.lang) && x.localService) || vs.find((x) => /^en/i.test(x.lang) && x.localService) || vs.find((x) => /^en/i.test(x.lang)) || vs[0];
  S.sysVoice = v.voiceURI;
  saveSettings();
}
const engineOf = (kind) => (kind === 'kokoro' ? kokoro : kind === 'piper' ? piper : null);
const loadedVoiceOf = (plan) => (plan.kind === 'piper' ? plan.voice : '');
// Puts the planned voice on the player once it is loaded; while it loads, the current one carries on.
function chooseEngine() {
  const plan = voicePlan(), eng = engineOf(plan.kind);
  if (eng?.ready && eng.loadedVoice === loadedVoiceOf(plan)) player.setEngine(eng, plan.voice);
  else if (!eng || !player.engine) { pickSysVoice(); player.setEngine(sysEngine, S.sysVoice); }
  player.rate = S.rate;
  player.cps = S.cps[player.engine.kind];
}
function voiceReady() {
  const plan = voicePlan(), eng = engineOf(plan.kind);
  return !eng || (eng.ready && eng.loadedVoice === loadedVoiceOf(plan));
}
sysEngine.onVoicesChanged(() => {
  pickSysVoice();
  if (player.engine === sysEngine) player.setVoice(S.sysVoice);
  if (!$('#setSheet').classList.contains('hidden')) renderVoices();
});

// ---- the voice models: downloaded once per device, loaded once per app start
const voice = { text: '', frac: null, onStatus: null };
const loads = new Map(); // 'kokoro:' / 'piper:<voice>' -> Promise<engine>
function setVoiceStatus(text, frac = null) {
  voice.text = text; voice.frac = frac;
  const shown = loads.size && text ? 'Voice: ' + text : '';
  $('#voiceLine').textContent = shown;
  $('#voiceStatus').textContent = shown;
  voice.onStatus?.(text, frac);
}
function recordCheck(kind, v, c) {
  const rec = { ...c, ua: UA, at: Date.now() };
  if (kind === 'kokoro') S.voiceChecks.gpu = rec; else S.voiceChecks.piper[v] = rec;
  saveSettings();
}
// A Kokoro model that failed its check is deleted from the device (326 MB); "Check again" downloads it again.
const dropModel = () => deleteFiles(isModelFile);
const coded = (msg, code) => Object.assign(new Error(msg), { code });
// Errors meaning "this model does not work on this device" (others are download problems).
const BLOCKING = ['distorted', 'gpufail', 'nogpu', 'piperfail', 'enginefail'];

// Loads a model, with its self-check the first time; rejects with a BLOCKING code when it does not work here.
function loadEngine(kind, v) {
  const eng = engineOf(kind), lv = kind === 'piper' ? v : '', key = kind + ':' + lv;
  if (eng.ready && eng.loadedVoice === lv) return Promise.resolve(eng);
  if (loads.has(key)) return loads.get(key);
  const prev = kind === 'kokoro' ? S.voiceChecks.gpu : S.voiceChecks.piper[v];
  const check = !(prev?.ok && prev.ua === UA);
  const what = kind === 'kokoro' ? 'the voice' : 'the Piper voice';
  const p = eng.load((l, t, note, cached) => {
    if (note) setVoiceStatus(note);
    else if (cached) setVoiceStatus('loading…', l / t);
    else if (t > 5e6) setVoiceStatus(`downloading ${what}, ${Math.round(l / 1e6)} of ${Math.round(t / 1e6)} MB (once only: it is then kept on this device)`, l / t);
  }, { check, voice: lv }).then((info) => {
    if (info.check) recordCheck(kind, v, { ...info.check, gpu: info.gpu });
    if (info.check && !info.check.ok) {
      eng.unload();
      if (kind === 'kokoro') dropModel();
      throw coded(`${what} comes out distorted on this device`, kind === 'kokoro' ? 'distorted' : 'piperfail');
    }
    if (kind === 'piper') app.piperStored.add(v);
    return eng;
  }, (err) => {
    if (err.code === 'nogpu') { S.voiceChecks.nogpu = UA; saveSettings(); }
    else if (err.code === 'gpufail' || err.code === 'enginefail') {
      recordCheck(kind, v, { ok: false, gpu: err.gpu, error: err.message });
      if (kind === 'kokoro') dropModel();
    }
    throw err;
  }).finally(() => { loads.delete(key); if (!loads.size) setVoiceStatus(''); });
  loads.set(key, p);
  setVoiceStatus('loading…');
  return p;
}
// Loads the voice that should read (see voicePlan), falling back to the next kind when one does not work here.
function ensureVoice() {
  const plan = voicePlan();
  if (plan.kind === 'device') { chooseEngine(); showVoiceNotice(); return Promise.resolve(); }
  return loadEngine(plan.kind, plan.voice).then(() => {
    if (voicePlan().key === plan.key) { chooseEngine(); showVoiceNotice(); } // unless the choice changed meanwhile
  }, (err) => {
    if (BLOCKING.includes(err.code) || err.message === 'voice unloaded') return ensureVoice();
    setVoiceStatus('could not be loaded (' + err.message + ')');
    throw err; // a download problem: the caller offers to try again
  });
}
const gpuName = () => (S.voiceChecks.gpu?.gpu ? ` (${S.voiceChecks.gpu.gpu})` : '');
const VOICE_REASONS = {
  nogpu: () => 'This browser gives no access to the graphics chip (WebGPU), which the Kokoro voices need, so a Piper voice reads instead. Updating Android and Chrome can change that.',
  distorted: () => `The Kokoro voices come out distorted on this device’s graphics chip${gpuName()}, so a Piper voice reads instead.`,
  piperfail: () => 'The Piper voice does not sound right on this device, so the device’s own voice reads instead.',
  unavailable: () => 'The voice could not be loaded, so the device’s own voice reads for now.',
};
// Says once why the voice is not the one chosen, when nothing covers the screen.
function showVoiceNotice() {
  const plan = voicePlan(), r = plan.why, key = r + ':' + plan.kind;
  if (!r || r === 'unavailable' || S.notices.voice === key) return;
  if (!$('#busy').classList.contains('hidden') || !$('#setSheet').classList.contains('hidden')) return;
  S.notices.voice = key; saveSettings();
  toast(VOICE_REASONS[r](), 'Voice settings', () => { renderSettings(); openSheet('#setSheet'); }, 15000);
}
// After an Android or Chrome update: forget the results and check the voices again.
async function recheckVoice() {
  player.pause();
  delete S.voiceChecks.gpu; delete S.voiceChecks.nogpu; S.voiceChecks.piper = {}; S.notices.voice = ''; saveSettings();
  kokoro.unload(); piper.unload();
  app.voiceFallback = false;
  renderVoices();
  try { await ensureVoice(); } catch { app.voiceFallback = true; chooseEngine(); } // a download problem
  renderVoices();
  if (app.model) prepareAudio({ bi: player.bi, ui: player.ui });
}
// Chooses a voice in Settings: its model is downloaded or loaded if needed.
async function selectVoice(kind, v) {
  if (kind === 'kokoro') S.neuralVoice = v; else if (kind === 'piper') S.piperVoice = v; else S.sysVoice = v;
  S.voiceFamily = kind; app.voiceFallback = false; saveSettings();
  renderVoices();
  try { await ensureVoice(); } catch (err) { toast('The voice could not be loaded: ' + err.message, null, null, 6000); }
  renderVoices();
  if (app.model && !player.playing) prepareAudio({ bi: player.bi, ui: player.ui }); // ready when play is pressed
}

// ------------------------------------------------------------------ library
async function showLibrary() {
  if (S.autosave && app.doc && !$('#reader').classList.contains('hidden')) saveHighlights(true); // before leaving it
  player.pause();
  saveProgress(true);
  setMarker(false);
  $('#reader').classList.add('hidden');
  $('#library').classList.remove('hidden');
  const docs = (await store.all('docs')).sort((a, b) => (b.lastOpened || 0) - (a.lastOpened || 0));
  const list = $('#docList');
  list.innerHTML = '';
  $('#emptyHint').classList.toggle('hidden', docs.length > 0);
  for (const d of docs) {
    const el = document.createElement('div');
    el.className = 'doc';
    const title = d.ref?.title || d.name;
    const au = (d.ref?.authors || []).map((a) => [a.given, a.family].filter(Boolean).join(' ')).join(', ');
    const pct = Math.round((d.progress?.pct || 0) * 100);
    el.innerHTML = `<div class="t">${esc(title)}</div><div class="a">${esc(au || d.name)}</div>
      <div class="bar2"><div style="width:${pct}%"></div></div>
      <div class="meta"><span>${pct}% read</span>${d.progress?.left ? `<span>${esc(d.progress.left)} left</span>` : ''}<span>${d.numPages || ''} pages</span><button class="btn del">Delete</button></div>`;
    el.onclick = (e) => { if (!e.target.closest('.del')) openDoc(d.id); };
    el.querySelector('.del').onclick = async () => {
      if (!confirm(`Delete “${title}” and its highlights from this device?`)) return;
      await store.deleteDoc(d.id);
      showLibrary();
    };
    list.append(el);
  }
}

$('#fileInput').onchange = async (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  if (f) importFile(f);
};

async function importFile(file) {
  if (!/pdf/i.test(file.type) && !/\.pdf$/i.test(file.name)) { toast('That is not a PDF file.'); return; }
  busy('Adding document…');
  try {
    const id = await store.hashBlob(file);
    let doc = await store.get('docs', id);
    if (!doc) {
      doc = { id, name: file.name, size: file.size, added: Date.now(), lastOpened: Date.now(), progress: null, bookmarks: [], ref: null, layoutVersion: 0 };
      await store.put('files', file, id);
      await store.put('docs', doc);
      navigator.storage?.persist?.();
    }
    busy(false);
    await openDoc(id);
  } catch (err) {
    busy(false);
    toast('Could not add the file: ' + err.message);
  }
}

// ------------------------------------------------------------------ opening a document
async function openDoc(id) {
  player.pause();
  const gen = ++app.openGen;
  app.model = null; // nothing may save progress into the new document from the old one
  try { await app.pdf?.destroy(); } catch { /* ignore */ }
  app.pdf = null;
  const doc = await store.get('docs', id);
  const blob = await store.get('files', id);
  if (!doc || !blob) { toast('Document not found.'); return; }
  const prep = startPrep(doc.ref?.title || doc.name.replace(/\.pdf$/i, ''));
  prep.gen = gen;
  const check = () => { if (prep.cancelled || gen !== app.openGen) throw CANCEL; };
  holdScreen(true);
  try {
    app.doc = doc;
    app.lastAutosave = Date.now();
    // 1. text layer and layout of every page (stored, so only the first time)
    prep.step('read');
    prep.progress('Opening…');
    app.pdf = await openPdf(blob);
    app.outline = await getOutline(app.pdf);
    app.pdfLabels = await getPageLabels(app.pdf);
    const info = await getInfo(app.pdf);
    check();
    let pages = doc.layoutVersion === LAYOUT_VERSION ? await store.getPages(id) : [];
    if (pages.length !== app.pdf.numPages) pages = await extractAll(doc, prep, check);
    app.pages = pages.sort((a, b) => a.n - b.n);
    doc.numPages = app.pdf.numPages;
    await store.put('docs', doc);
    // 2. text recognition of scanned pages (stored page by page, so an interruption loses nothing)
    const pend = app.pages.filter((p) => p.src === 'pending').map((p) => p.n);
    if (pend.length) { prep.step('ocr'); await recogniseAll(pend, prep, check); } else prep.skip('ocr');
    check();
    if (!doc.ref) {
      const first = app.pages.slice(0, 10).map((p) => (p.lines || []).map(lineText).join('\n')).join('\n');
      doc.ref = cite.guessRef(info, first, doc.name);
    }
    doc.lastOpened = Date.now();
    await store.put('docs', doc);
    app.highlights = (await store.byIndex('highlights', 'doc', id)).sort((a, b) => a.created - b.created);
    rebuild();
    // 3. the voice
    prep.step('voice');
    await waitVoice(prep, check);
    chooseEngine();
    // 4. audio for the first sentences, so that play starts at once
    const pos = startPosition();
    if (player.engine.kind === 'neural') {
      prep.step('first');
      prep.progress('Preparing the voice where you left off…');
      await Promise.race([prepareAudio(pos), prep.cancelP]);
    } else prep.skip('first');
    check();
    prep.close();
    holdScreen(false);
    $('#library').classList.add('hidden');
    $('#reader').classList.remove('hidden');
    updateTitle();
    setView(S.view, true);
    player.seek(pos.bi, pos.ui, null);
    scrollToActive(true);
    setupMediaSession();
    showVoiceNotice();
    if (S.lookup && !doc.refChecked && (doc.ref.doi || doc.ref.isbn) && navigator.onLine) lookupRef(true);
  } catch (err) {
    if (gen !== app.openGen) return;
    holdScreen(false);
    if (err === CANCEL) return;
    console.error(err);
    prep.close();
    toast('Could not open this PDF: ' + err.message, null, null, 6000);
    showLibrary();
  }
}

async function waitVoice(prep, check) {
  if (voiceReady()) return;
  voice.onStatus = (text, frac) => prep.progress(text.charAt(0).toUpperCase() + text.slice(1), frac);
  voice.onStatus(voice.text, voice.frac);
  try {
    await Promise.race([ensureVoice(), prep.cancelP]);
  } catch (err) {
    if (err === CANCEL) throw err;
    voice.onStatus = null;
    const choice = await Promise.race([
      prep.ask(`The voice could not be loaded (${err.message}). It needs an internet connection the first time.`, ['Try again', 'Use the device voice for now']),
      prep.cancelP,
    ]);
    check();
    if (choice === 0) return waitVoice(prep, check);
    app.voiceFallback = true;
  } finally {
    voice.onStatus = null;
  }
}

// Generates the first sentences from the reading position before the text is shown.
async function prepareAudio(pos) {
  if (player.engine?.kind !== 'neural') return;
  const units = unitsFor(pos.bi);
  const texts = [];
  if (Array.isArray(units) && units[pos.ui]) texts.push(units[pos.ui].text);
  texts.push(...adapter.peek(pos.bi, pos.ui, 2));
  const reqs = texts.map((t) => player.engine.request(t, player.voice));
  await Promise.all(reqs.slice(0, 2)).catch(() => {});
}

async function recogniseAll(pend, prep, check) {
  const total = app.pages.filter((p) => p.src === 'pending' || p.src === 'ocr').length;
  let done = total - pend.length;
  const stamps = [performance.now()]; // completion times of the last pages, for the time estimate
  const show = () => {
    const per = stamps.length > 2 ? (stamps[stamps.length - 1] - stamps[0]) / (stamps.length - 1) : null;
    const left = per ? `about ${fmtDur((total - done) * per / 1000)} left` : 'estimating the time…';
    prep.progress(`Page ${done} of ${total} · ${left} (first time only)`, done / total);
  };
  show();
  const todo = [...pend];
  for (;;) {
    try {
      await ocrPages(app.pdf, [...todo], {
        cancelled: () => prep.cancelled || app.openGen !== prep.gen,
        onPage: async (res) => {
          const i = app.pages.findIndex((p) => p.n === res.n);
          if (i >= 0) app.pages[i] = res;
          const k = todo.indexOf(res.n);
          if (k >= 0) todo.splice(k, 1);
          await store.putPages(app.doc.id, [res]);
          done++;
          stamps.push(performance.now());
          if (stamps.length > 13) stamps.shift();
          show();
        },
      });
      return;
    } catch (err) {
      check();
      console.warn('OCR', err);
      const choice = await Promise.race([prep.ask(`Text recognition stopped (${err.message}). It needs an internet connection the first time.`, ['Try again']), prep.cancelP]);
      check();
      if (choice !== 0) return;
    }
  }
}

async function extractAll(doc, prep, check) {
  const N = app.pdf.numPages;
  const pages = [];
  let chars = 0;
  await store.clearPages(doc.id);
  for (let n = 0; n < N; n++) {
    if (n % 4 === 0) { check(); prep.progress(`Page ${n + 1} of ${N} (first time only)`, n / N); }
    const page = await app.pdf.getPage(n + 1);
    const p = await extractTextPage(page, n);
    page.cleanup();
    chars += p.chars;
    pages.push(p);
  }
  // Scanned document: pages without a text layer get recognised (OCR) in the background.
  const scanned = chars / Math.max(1, N) < 200;
  for (const p of pages) if (p.chars < 15) p.src = scanned ? 'pending' : 'none';
  await store.putPages(doc.id, pages);
  doc.layoutVersion = LAYOUT_VERSION;
  doc.scanned = scanned;
  return pages;
}

function rebuild() {
  const off = app.doc.ref?.pageOffset;
  app.model = analyze(app.pages, { outline: app.outline, pdfLabels: app.pdfLabels, pageOffset: off === '' || off == null ? null : off });
  app.keyIndex = new Map(app.model.blocks.map((b, i) => [b.key, i]));
  indexHighlights();
  recomputeReadable();
}
function recomputeReadable() {
  app.unitsCache.clear();
  const bl = app.model.blocks;
  app.readable = bl.map((b) => blockReadable(b, S));
  app.chars = bl.map((b) => blockChars(b, S));
  app.prefix = [0];
  for (let i = 0; i < bl.length; i++) app.prefix.push(app.prefix[i] + app.chars[i]);
}

function blockIndexForPage(page) {
  const bl = app.model.blocks;
  let i = bl.findIndex((b, k) => b.p1 >= page && app.readable[k]);
  if (i < 0) i = bl.findIndex((b) => b.p1 >= page);
  return i < 0 ? 0 : i;
}

// Where reading resumes: the start of the sentence that was being read.
function startPosition() {
  const pr = app.doc.progress;
  let bi = -1;
  if (pr?.key != null && app.keyIndex.has(pr.key)) bi = app.keyIndex.get(pr.key);
  else if (pr?.page != null) bi = blockIndexForPage(pr.page);
  if (bi < 0 || !app.readable[bi]) bi = Math.max(0, nextReadable(bi < 0 ? -1 : bi, 1));
  const units = unitsFor(bi);
  const ui = Array.isArray(units) && units.length ? Math.min(pr?.key === app.model.blocks[bi]?.key ? (pr.ui || 0) : 0, units.length - 1) : 0;
  return { bi, ui };
}

// Rebuild after new page data while keeping the reading position and scroll anchor.
function softRebuild() {
  const oldKey = app.model.blocks[player.bi]?.key;
  const oldPage = app.model.blocks[player.bi]?.p0 ?? 0;
  const view = currentViewEl();
  const anchor = app.activeEl ? app.activeEl.getBoundingClientRect().top : null;
  rebuild();
  let bi = app.keyIndex.get(oldKey);
  if (bi == null) bi = blockIndexForPage(oldPage);
  player.bi = bi;
  app.activeBi = -1; app.activeEl = null;
  if (S.view === 'text') renderText(); else refreshPageOverlays();
  setActive(player.bi, player.ui, player.tok);
  if (anchor != null && app.activeEl && S.view === 'text') view.scrollTop += app.activeEl.getBoundingClientRect().top - anchor;
}

// ------------------------------------------------------------------ views
const currentViewEl = () => (S.view === 'page' ? $('#pageView') : $('#textView'));

function setView(v, initial) {
  S.view = v; saveSettings();
  $('#viewTextBtn').classList.toggle('on', v === 'text');
  $('#viewPageBtn').classList.toggle('on', v === 'page');
  $('#textView').classList.toggle('hidden', v !== 'text');
  $('#pageView').classList.toggle('hidden', v !== 'page');
  $('#caption').classList.toggle('hidden', v !== 'page');
  app.activeBi = -1; app.activeEl = null;
  if (v === 'text') { renderText(); $('#pageView').innerHTML = ''; app.rendered.clear(); }
  else { $('#textView').innerHTML = ''; app.blockEls = []; renderPages(); }
  if (!initial) { setActive(player.bi, player.ui, player.tok); scrollToActive(true); }
}
$('#viewTextBtn').onclick = () => setView('text');
$('#viewPageBtn').onclick = () => setView('page');

// ---- text view
function blockHTML(b, spans, bi) {
  if (b.k === 'ocr') return `Page ${esc(label(b.p0))}: no text recognised`;
  const ranges = app.hlRanges.get(bi);
  const inHl = (i) => !!ranges && ranges.some(([a, e]) => i >= a && i <= e);
  let h = '';
  b.toks.forEach((t, i) => {
    const sp = i && !t.j ? ' ' : '';
    const hl = inHl(i), joined = hl && i > 0 && inHl(i - 1);
    let cls = tokSkipped(t, S) ? 'skip' : '';
    if (t.s) cls += ' sup';
    if (hl) cls += ' hlw';
    cls = cls.trim();
    const txt = esc(t.t);
    // The leading space sits inside the token span so the sentence highlight has no gaps.
    if (spans) h += `<span data-t="${i}"${cls ? ` class="${cls}"` : ''}>${sp}<span class="w">${txt}</span></span>`;
    else if (hl) h += (joined ? '' : sp) + `<span class="${cls}">${joined ? sp : ''}${txt}</span>`;
    else h += sp + (cls ? `<span class="${cls}">${txt}</span>` : txt);
  });
  return h;
}
function blockClass(b, bi) {
  let c = `b k-${b.k}`;
  if (b.sec && S.skipBack) c += ' secskip';
  else if (!app.readable[bi]) c += ' unread';
  if (app.hlKeys.has(b.key)) c += ' hl';
  return c;
}
function renderText() {
  const tv = $('#textView');
  tv.innerHTML = '';
  app.blockEls = [];
  const frag = document.createDocumentFragment();
  let curPage = -1, sect = null, lastSec = '';
  app.model.blocks.forEach((b, bi) => {
    if (b.p0 !== curPage) {
      curPage = b.p0;
      sect = document.createElement('div');
      sect.className = 'pg';
      sect.dataset.p = b.p0;
      const lab = document.createElement('div');
      lab.className = 'pglabel';
      lab.textContent = 'p. ' + label(b.p0);
      sect.append(lab);
      frag.append(sect);
    }
    if (b.sec !== lastSec) {
      lastSec = b.sec;
      if (b.sec && S.skipBack) {
        const n = document.createElement('div');
        n.className = 'secnote';
        n.textContent = { notes: 'Notes section — not read aloud', refs: 'Bibliography — not read aloud', index: 'Index — not read aloud' }[b.sec];
        sect.append(n);
      }
    }
    const el = document.createElement('div');
    el.className = blockClass(b, bi);
    el.dataset.bi = bi;
    el.innerHTML = blockHTML(b, false, bi);
    sect.append(el);
    app.blockEls[bi] = el;
  });
  tv.append(frag);
}

// ---- page view
function renderPages() {
  const pv = $('#pageView');
  pv.innerHTML = '';
  app.rendered.clear();
  app.pageObs?.disconnect();
  const width = Math.min(pv.clientWidth - 24, 1100);
  const frag = document.createDocumentFragment();
  for (const p of app.pages) {
    const d = document.createElement('div');
    d.className = 'page';
    d.dataset.p = p.n;
    d.style.width = width + 'px';
    d.style.height = Math.round(width * (p.h / p.w)) + 'px';
    d.innerHTML = `<span class="pnum">${esc(label(p.n))}</span><div class="ov"></div>`;
    frag.append(d);
  }
  pv.append(frag);
  app.pageObs = new IntersectionObserver((entries) => {
    for (const e of entries) {
      const n = +e.target.dataset.p;
      if (e.isIntersecting) drawPage(n, e.target, width);
    }
    // free canvases far from view
    if (app.rendered.size > 10) {
      const vis = [...pv.querySelectorAll('.page')].filter((el) => { const r = el.getBoundingClientRect(); return r.bottom > -2000 && r.top < innerHeight + 2000; }).map((el) => +el.dataset.p);
      for (const [n, c] of app.rendered) if (!vis.includes(n)) { c.width = c.height = 0; c.remove(); app.rendered.delete(n); }
    }
  }, { root: pv, rootMargin: '900px 0px' });
  pv.querySelectorAll('.page').forEach((el) => app.pageObs.observe(el));
  refreshPageOverlays();
}
async function drawPage(n, el, width) {
  if (app.rendered.has(n)) return;
  const c = document.createElement('canvas');
  app.rendered.set(n, c);
  el.prepend(c);
  try { const page = await app.pdf.getPage(n + 1); await renderPage(page, c, width); } catch (e) { if (!/cancel/i.test(String(e))) console.warn(e); }
}
const pageEl = (n) => $(`#pageView .page[data-p="${n}"]`);
function boxDiv(cls, box) {
  const p = app.pages[box[0]];
  const d = document.createElement('div');
  d.className = cls;
  const pad = 1;
  d.style.left = ((box[1] - pad) / p.w * 100) + '%';
  d.style.top = ((box[2] - pad) / p.h * 100) + '%';
  d.style.width = ((box[3] - box[1] + 2 * pad) / p.w * 100) + '%';
  d.style.height = ((box[4] - box[2] + 2 * pad) / p.h * 100) + '%';
  return d;
}
function refreshPageOverlays() {
  if (S.view !== 'page') return;
  document.querySelectorAll('#pageView .ov .h').forEach((d) => d.remove());
  const put = (t) => { for (const box of t?.b || []) pageEl(box[0])?.querySelector('.ov').append(boxDiv('h', box)); };
  for (const h of app.highlights) {
    if (h.tok0 != null) continue;
    const bi = app.keyIndex.get(h.key);
    if (bi != null) app.model.blocks[bi].toks.forEach(put);
  }
  for (const [bi, ranges] of app.hlRanges) for (const [a, e] of ranges) for (let i = a; i <= e; i++) put(app.model.blocks[bi].toks[i]);
}

// ------------------------------------------------------------------ tracking
function label(n) { return app.model?.labels.list[n] ?? String(n + 1); }

function setActive(bi, ui, tok) {
  const b = app.model?.blocks[bi];
  if (!b) return;
  const units = unitsFor(bi);
  const unit = Array.isArray(units) ? units[ui] : null;
  if (S.view === 'text') {
    if (app.activeBi !== bi) {
      if (app.activeEl && app.model.blocks[app.activeBi]) {
        app.activeEl.classList.remove('active');
        app.activeEl.innerHTML = blockHTML(app.model.blocks[app.activeBi], false, app.activeBi);
      }
      const el = app.blockEls[bi];
      app.activeEl = el || null;
      if (el) { el.classList.add('active'); el.innerHTML = blockHTML(b, true, bi); app.activeSpans = el.querySelectorAll('span[data-t]'); }
    }
    if (app.activeSpans) {
      app.activeSpans.forEach((s) => s.classList.remove('cs', 'cw'));
      if (unit) for (let i = unit.a; i < unit.b; i++) app.activeSpans[i]?.classList.add('cs');
    }
  } else {
    document.querySelectorAll('#pageView .ov .s, #pageView .ov .w').forEach((d) => d.remove());
    if (unit) for (let i = unit.a; i < unit.b; i++) for (const box of b.toks[i].b) pageEl(box[0])?.querySelector('.ov').append(boxDiv('s', box));
    renderCaption(b, unit);
  }
  app.activeBi = bi;
  app.curUnit = unit;
  app.curTok = -1;
  setWord(tok);
  updateInfo();
  saveProgress();
}

function renderCaption(b, unit) {
  const cap = $('#caption');
  if (!unit) { cap.innerHTML = b.k === 'ocr' ? 'Recognising text on this page…' : ''; return; }
  let h = '';
  for (let i = unit.a; i < unit.b; i++) {
    const t = b.toks[i];
    const sp = i > unit.a && !t.j ? ' ' : '';
    h += `${sp}<span data-t="${i}"${tokSkipped(t, S) ? ' class="skip"' : ''}>${esc(t.t)}</span>`;
  }
  cap.innerHTML = h;
}

function setWord(tok) {
  if (tok === app.curTok) return;
  app.curTok = tok;
  const b = app.model.blocks[app.activeBi];
  if (!b) return;
  let target = null;
  if (S.view === 'text') {
    if (app.activeSpans) {
      app.activeSpans.forEach((s) => s.classList.remove('cw'));
      if (tok >= 0 && app.activeSpans[tok]) { app.activeSpans[tok].classList.add('cw'); target = app.activeSpans[tok]; }
    }
    target = target || app.activeEl;
  } else {
    document.querySelectorAll('#pageView .ov .w').forEach((d) => d.remove());
    const t = tok >= 0 ? b.toks[tok] : b.toks[app.curUnit?.a ?? 0];
    if (t) for (const box of t.b) { const d = boxDiv('w', box); pageEl(box[0])?.querySelector('.ov').append(d); target = target || d; }
    document.querySelectorAll('#caption span').forEach((s) => s.classList.toggle('cw', +s.dataset.t === tok));
  }
  follow(target);
}

function follow(target, instant) {
  if (!target) return;
  const view = currentViewEl();
  const suspended = Date.now() - app.userScrollAt < 8000;
  $('#followBtn').classList.toggle('hidden', !(suspended && player.playing));
  if (suspended && !instant) return;
  const vr = view.getBoundingClientRect();
  const r = target.getBoundingClientRect();
  const lowLimit = S.view === 'page' ? 0.45 : 0.6;
  if (instant || r.top < vr.top + vr.height * 0.12 || r.bottom > vr.top + vr.height * lowLimit) {
    const dest = view.scrollTop + r.top - vr.top - vr.height * 0.3;
    view.scrollTo({ top: Math.max(0, dest), behavior: instant ? 'auto' : 'smooth' });
  }
}
function scrollToActive(instant) {
  app.userScrollAt = 0;
  const target = S.view === 'text' ? (app.activeSpans?.[app.curTok] || app.activeEl) : document.querySelector('#pageView .ov .w, #pageView .ov .s');
  if (target) follow(target, instant);
  else if (S.view === 'page') {
    const b = app.model.blocks[player.bi];
    if (b) pageEl(b.p0)?.scrollIntoView();
  }
}
for (const id of ['#textView', '#pageView']) {
  const v = $(id);
  for (const ev of ['wheel', 'touchmove', 'keydown']) v.addEventListener(ev, () => { app.userScrollAt = Date.now(); if (player.playing) $('#followBtn').classList.remove('hidden'); }, { passive: true });
}
$('#followBtn').onclick = () => { $('#followBtn').classList.add('hidden'); scrollToActive(false); };

function updateInfo() {
  if (!app.model) return;
  const bi = player.bi;
  const b = app.model.blocks[bi];
  const N = app.pages.length;
  const pos = b ? `p. ${label(b.p0)} · PDF page ${b.p0 + 1} of ${N}` : '';
  $('#posInfo').textContent = [app.waitText, pos].filter(Boolean).join(' · ');
  // time left
  const units = unitsFor(bi);
  let cur = 0;
  if (Array.isArray(units)) for (let k = player.ui; k < units.length; k++) cur += units[k].text.length;
  else cur = app.chars[bi] || 0;
  const total = app.prefix[app.prefix.length - 1] || 1;
  const rest = cur + (total - app.prefix[bi + 1]);
  const cps = (player.cps || 14) * (player.rate || 1);
  const ch = app.model.chapters;
  let chEnd = null;
  for (const c of ch) if (c.bi > bi) { chEnd = c.bi; break; }
  const bookLeft = rest / cps;
  let txt = `${fmtDur(bookLeft)} left`;
  if (ch.length >= 2) {
    const chRest = cur + ((chEnd != null ? app.prefix[chEnd] : total) - app.prefix[bi + 1]);
    txt = `Chapter: ${fmtDur(chRest / cps)} · All: ${fmtDur(bookLeft)} left`;
  }
  $('#timeLeft').textContent = txt;
  app.leftText = fmtDur(bookLeft);
  const pct = 1 - rest / total;
  $('#progressFill').style.width = (Math.max(0, Math.min(1, pct)) * 100).toFixed(1) + '%';
  app.pct = pct;
}

// ------------------------------------------------------------------ progress & bookmarks
let progTimer;
function saveProgress(now) {
  if (!app.doc || !app.model) return;
  const b = app.model.blocks[player.bi];
  if (!b) return;
  app.doc.progress = { key: b.key, page: b.p0, ui: player.ui, tok: player.tok >= 0 ? player.tok : null, pct: app.pct || 0, left: app.leftText, at: Date.now() };
  clearTimeout(progTimer);
  const doc = app.doc;
  const write = () => store.put('docs', doc).catch(() => {});
  if (now) write(); else progTimer = setTimeout(write, 1500);
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') saveProgress(true);
  else if (player.playing) setWake(true);
});
window.addEventListener('pagehide', () => saveProgress(true));

$('#bookmarkBtn').onclick = async () => {
  const b = app.model?.blocks[player.bi];
  if (!b) return;
  const words = b.toks.slice(app.curUnit?.a || 0, (app.curUnit?.a || 0) + 10).map((t) => t.t).join(' ');
  const bm = { id: uid(), key: b.key, page: b.p0, ui: player.ui, tok: player.tok >= 0 ? player.tok : null, text: words, at: Date.now() };
  app.doc.bookmarks = [...(app.doc.bookmarks || []), bm];
  await store.put('docs', app.doc);
  saveProgress(true);
  toast(`Bookmark saved (p. ${label(b.p0)})`, 'Undo', async () => {
    app.doc.bookmarks = app.doc.bookmarks.filter((x) => x.id !== bm.id);
    await store.put('docs', app.doc);
  });
};

// ------------------------------------------------------------------ highlights
// Two kinds of highlight: a whole paragraph ({key}) and a dragged passage ({key, tok0, key1, tok1}),
// which may run across paragraphs and pages.
function tokensText(toks) {
  return toks.filter((t) => !(t.s && /^[\d*†‡§a-z]{1,4}$/.test(t.t)) && !t.u).map((t, i) => (i && !t.j ? ' ' : '') + t.t).join('').trim();
}
const skipInPassage = (b) => b.k === 'fn' || b.k === 'ocr';
function hlSpan(h) {
  const b0 = app.keyIndex.get(h.key), b1 = app.keyIndex.get(h.key1 ?? h.key);
  if (b0 == null || b1 == null || b1 < b0) return null;
  const bl = app.model.blocks;
  return { b0, t0: Math.min(h.tok0, bl[b0].toks.length - 1), b1, t1: Math.min(h.tok1, bl[b1].toks.length - 1) };
}
// For each block, the token ranges covered by passage highlights.
function indexHighlights() {
  app.hlKeys = new Set(app.highlights.filter((h) => h.tok0 == null).map((h) => h.key));
  app.hlRanges = new Map();
  if (!app.model) return;
  for (const h of app.highlights) {
    if (h.tok0 == null) continue;
    const r = hlSpan(h);
    if (!r) continue;
    for (let bi = r.b0; bi <= r.b1; bi++) {
      const b = app.model.blocks[bi];
      if (bi !== r.b0 && bi !== r.b1 && skipInPassage(b)) continue;
      const a = bi === r.b0 ? r.t0 : 0, e = bi === r.b1 ? r.t1 : b.toks.length - 1;
      if (!app.hlRanges.has(bi)) app.hlRanges.set(bi, []);
      app.hlRanges.get(bi).push([a, e]);
    }
  }
}
function hlCovers(h, bi, tok) {
  if (h.tok0 == null) return app.model.blocks[bi]?.key === h.key;
  const r = hlSpan(h);
  if (!r) return false;
  const after = (b, t, b2, t2) => b > b2 || (b === b2 && t >= t2);
  return after(bi, tok, r.b0, r.t0) && after(r.b1, r.t1, bi, tok);
}
// Redraws blocks b0..b1 after highlights changed.
function refreshHighlightsView(b0, b1) {
  indexHighlights();
  if (S.view === 'text') {
    for (let bi = b0; bi <= b1; bi++) {
      const el = app.blockEls[bi], b = app.model.blocks[bi];
      if (!el || !b) continue;
      el.classList.toggle('hl', app.hlKeys.has(b.key));
      if (bi !== app.activeBi) { el.innerHTML = blockHTML(b, false, bi); continue; }
      el.innerHTML = blockHTML(b, true, bi);
      app.activeSpans = el.querySelectorAll('span[data-t]');
      if (app.curUnit) for (let i = app.curUnit.a; i < app.curUnit.b; i++) app.activeSpans[i]?.classList.add('cs');
      if (app.curTok >= 0) app.activeSpans[app.curTok]?.classList.add('cw');
    }
  }
  refreshPageOverlays();
}

$('#markBtn').onclick = async () => {
  const b = app.model?.blocks[player.bi];
  if (!b || !b.toks.length) return;
  const existing = app.highlights.find((h) => h.key === b.key && h.tok0 == null);
  if (existing) {
    toast('This paragraph is already highlighted.', 'Remove', () => removeHighlight(existing.id));
    return;
  }
  const h = { id: uid(), docId: app.doc.id, key: b.key, p0: b.p0, p1: b.p1, text: tokensText(b.toks), note: '', created: Date.now() };
  await store.put('highlights', h);
  app.highlights.push(h);
  refreshHighlightsView(player.bi, player.bi);
  toast(`Highlighted (p. ${cite.pageRange(app.model.labels.list, b.p0, b.p1)})`, 'Undo', () => removeHighlight(h.id));
};

// Saves a dragged passage {b0, t0, b1, t1} (block and token indices, inclusive).
async function addPassageHighlight(r) {
  const bl = app.model.blocks;
  const parts = [];
  for (let bi = r.b0; bi <= r.b1; bi++) {
    const b = bl[bi];
    if (bi !== r.b0 && bi !== r.b1 && skipInPassage(b)) continue;
    const a = bi === r.b0 ? r.t0 : 0, e = bi === r.b1 ? r.t1 : b.toks.length - 1;
    const t = tokensText(b.toks.slice(a, e + 1));
    if (t) parts.push(t);
  }
  const text = parts.join(' ');
  if (!text) return;
  const first = bl[r.b0].toks[r.t0], last = bl[r.b1].toks[r.t1];
  const p0 = first?.b?.[0]?.[0] ?? bl[r.b0].p0;
  const p1 = last?.b?.[last.b.length - 1]?.[0] ?? bl[r.b1].p1;
  const h = { id: uid(), docId: app.doc.id, key: bl[r.b0].key, tok0: r.t0, key1: bl[r.b1].key, tok1: r.t1, p0, p1, text, note: '', created: Date.now() };
  await store.put('highlights', h);
  app.highlights.push(h);
  refreshHighlightsView(r.b0, r.b1);
  toast(`Highlighted (p. ${cite.pageRange(app.model.labels.list, p0, p1)})`, 'Undo', () => removeHighlight(h.id));
}

async function removeHighlight(id) {
  const h = app.highlights.find((x) => x.id === id);
  if (!h) return;
  const r = h.tok0 != null ? hlSpan(h) : null;
  const bi = app.keyIndex.get(h.key);
  await store.del('highlights', id);
  app.highlights = app.highlights.filter((x) => x.id !== id);
  if (r) refreshHighlightsView(r.b0, r.b1);
  else if (bi != null) refreshHighlightsView(bi, bi);
  else indexHighlights();
  if (!$('#hlSheet').classList.contains('hidden')) renderHighlights();
}

function hlPages(h) {
  if (h.tok0 != null) return cite.pageRange(app.model.labels.list, h.p0, h.p1);
  const bi = app.keyIndex.get(h.key);
  const b = bi != null ? app.model.blocks[bi] : null;
  return cite.pageRange(app.model.labels.list, b ? b.p0 : h.p0, b ? b.p1 : h.p1);
}

// ---- the highlighter: drag over text (text view or page view) to highlight it
function setMarker(on) {
  app.marker = on;
  $('#markerBtn').classList.toggle('on', on);
  $('#textView').classList.toggle('marking', on);
  $('#pageView').classList.toggle('marking', on);
  $('#markerHint').classList.toggle('hidden', !on);
  clearTimeout(setMarker.t);
  if (on) { $('#selMenu').classList.add('hidden'); setMarker.t = setTimeout(() => $('#markerHint').classList.add('hidden'), 5000); }
}
$('#markerBtn').onclick = () => setMarker(!app.marker);

function caretAt(x, y) {
  if (document.caretRangeFromPoint) { const r = document.caretRangeFromPoint(x, y); return r ? { node: r.startContainer, off: r.startOffset } : null; }
  if (document.caretPositionFromPoint) { const p = document.caretPositionFromPoint(x, y); return p ? { node: p.offsetNode, off: p.offset } : null; }
  return null;
}
// DOM position in the text view -> {bi, tok}. As an end point, a position right after a word ends there.
function domToTok(node, off, isEnd) {
  const el = (node?.nodeType === 1 ? node : node?.parentElement)?.closest('#textView .b');
  if (!el) return null;
  const bi = +el.dataset.bi, b = app.model.blocks[bi];
  if (!b || !b.toks.length || b.k === 'ocr') return null;
  const pre = document.createRange();
  try { pre.setStart(el, 0); pre.setEnd(node, off); } catch { return null; }
  const before = pre.toString();
  if (!isEnd) return { bi, tok: tokenAtOffset(b, before.length) };
  const n = before.replace(/\s+$/, '').length;
  return { bi, tok: n ? tokenAtOffset(b, n - 1) : -1 };
}
function caretPoint(c) {
  const s = c && domToTok(c.node, c.off, false), e = c && domToTok(c.node, c.off, true);
  return s && e ? { s, e } : null;
}
// Two points ({s, e} each) in either order -> {b0, t0, b1, t1}, or null when nothing is covered.
function orderPassage(A, B) {
  const le = (p, q) => p.bi < q.bi || (p.bi === q.bi && p.tok <= q.tok);
  const [x, y] = le(A.s, B.s) ? [A, B] : [B, A];
  const first = { ...x.s };
  const last = { ...y.e };
  if (last.tok < 0) { // ended before the first word of a block: end at the previous block instead
    let pb = last.bi - 1;
    while (pb >= 0 && !app.model.blocks[pb].toks.length) pb--;
    if (pb < 0) return null;
    last.bi = pb; last.tok = app.model.blocks[pb].toks.length - 1;
  }
  if (!le(first, last)) return null;
  return { b0: first.bi, t0: first.tok, b1: last.bi, t1: last.tok };
}

const drag = { on: false, pid: null, a: null, b: null, moved: false, pointers: new Map(), suppressUntil: 0, scrollTimer: null };
function stopAutoScroll() { clearInterval(drag.scrollTimer); drag.scrollTimer = null; }
function autoScroll(view, y, extend) {
  const r = view.getBoundingClientRect();
  const dir = y < r.top + 60 ? -1 : y > r.bottom - 60 ? 1 : 0;
  if (!dir) { stopAutoScroll(); return; }
  if (drag.scrollTimer) return;
  drag.scrollTimer = setInterval(() => { view.scrollTop += dir * 14; extend(); }, 30);
}
function previewPassage(r) {
  document.querySelectorAll('#pageView .ov .pv').forEach((d) => d.remove());
  if (!r) return;
  for (let bi = r.b0; bi <= r.b1; bi++) {
    const b = app.model.blocks[bi];
    if (bi !== r.b0 && bi !== r.b1 && skipInPassage(b)) continue;
    const a = bi === r.b0 ? r.t0 : 0, e = bi === r.b1 ? r.t1 : b.toks.length - 1;
    for (let i = a; i <= e; i++) for (const box of b.toks[i]?.b || []) pageEl(box[0])?.querySelector('.ov').append(boxDiv('pv', box));
  }
}
// Nearest word to a point in page view -> {bi, tok}.
function tokenAtPagePoint(pe, clientX, clientY, maxDist = 40) {
  const n = +pe.dataset.p, p = app.pages[n];
  const r = pe.getBoundingClientRect();
  const x = (clientX - r.left) / r.width * p.w, y = (clientY - r.top) / r.height * p.h;
  let best = null, bd = Infinity;
  app.model.blocks.forEach((b, bi) => {
    if (b.p0 > n || b.p1 < n) return;
    b.toks.forEach((t, ti) => {
      for (const bx of t.b) {
        if (bx[0] !== n) continue;
        const dx = x < bx[1] ? bx[1] - x : x > bx[3] ? x - bx[3] : 0;
        const dy = y < bx[2] ? bx[2] - y : y > bx[4] ? y - bx[4] : 0;
        const d = dx + dy * 2;
        if (d < bd) { bd = d; best = { bi, tok: ti }; }
      }
    });
  });
  return best && bd < maxDist ? best : null;
}
function pagePointAt(x, y) {
  const pe = document.elementFromPoint(x, y)?.closest('#pageView .page');
  const t = pe && tokenAtPagePoint(pe, x, y, 80);
  return t ? { s: t, e: t } : null;
}

for (const id of ['#textView', '#pageView']) {
  const view = $(id);
  const isText = id === '#textView';
  const extend = () => {
    if (isText) {
      const c = caretAt(drag.x, drag.y), p = caretPoint(c);
      if (!p) return;
      drag.b = p;
      try { window.getSelection().setBaseAndExtent(drag.aCaret.node, drag.aCaret.off, c.node, c.off); } catch { /* detached */ }
    } else {
      const p = pagePointAt(drag.x, drag.y);
      if (!p) return;
      drag.b = p;
      previewPassage(orderPassage(drag.a, drag.b));
    }
  };
  view.addEventListener('pointerdown', (e) => {
    if (!app.marker) return;
    drag.pointers.set(e.pointerId, e.clientY);
    if (drag.pointers.size >= 2) { // two fingers: scroll instead of highlighting
      drag.on = false; stopAutoScroll(); window.getSelection().removeAllRanges(); previewPassage(null);
      return;
    }
    if (e.button !== 0) return;
    const c = isText ? caretAt(e.clientX, e.clientY) : null;
    const p = isText ? caretPoint(c) : pagePointAt(e.clientX, e.clientY);
    if (!p) return;
    e.preventDefault();
    app.userScrollAt = Date.now();
    Object.assign(drag, { on: true, pid: e.pointerId, a: p, b: p, aCaret: c, moved: false, x0: e.clientX, y0: e.clientY, x: e.clientX, y: e.clientY });
    view.setPointerCapture(e.pointerId);
    if (isText) window.getSelection().removeAllRanges();
  });
  view.addEventListener('pointermove', (e) => {
    if (!app.marker) return;
    if (drag.pointers.size >= 2 && drag.pointers.has(e.pointerId)) {
      view.scrollTop -= (e.clientY - drag.pointers.get(e.pointerId)) / drag.pointers.size;
      drag.pointers.set(e.pointerId, e.clientY);
      app.userScrollAt = Date.now();
      return;
    }
    if (!drag.on || e.pointerId !== drag.pid) return;
    drag.x = e.clientX; drag.y = e.clientY;
    if (Math.abs(drag.x - drag.x0) + Math.abs(drag.y - drag.y0) > 8) drag.moved = true;
    extend();
    autoScroll(view, drag.y, extend);
  });
  const end = (e) => {
    drag.pointers.delete(e.pointerId);
    if (!drag.on || e.pointerId !== drag.pid) return;
    drag.on = false;
    stopAutoScroll();
    const r = drag.moved && e.type === 'pointerup' ? orderPassage(drag.a, drag.b) : null;
    if (isText) window.getSelection().removeAllRanges(); else previewPassage(null);
    // The click that follows is aimed at the whole view (pointer capture), so a tap is handled here.
    drag.suppressUntil = Date.now() + 500;
    if (r) addPassageHighlight(r);
    else if (!drag.moved && e.type === 'pointerup') (isText ? tapText : tapPage)(e);
  };
  view.addEventListener('pointerup', end);
  view.addEventListener('pointercancel', end);
  for (const ev of ['contextmenu', 'selectstart']) view.addEventListener(ev, (e) => { if (app.marker) e.preventDefault(); });
}

// Text selected the ordinary way (long-press, or drag with a mouse) can be highlighted too.
let selTimer;
document.addEventListener('selectionchange', () => { clearTimeout(selTimer); selTimer = setTimeout(updateSelMenu, 250); });
function selectedPassage() {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
  const r = sel.getRangeAt(0);
  if (!$('#textView').contains(r.commonAncestorContainer)) return null;
  const blockIn = (node, last) => {
    const el = (node.nodeType === 1 ? node : node.parentElement);
    if (el?.closest('.b')) return null;
    const all = [...$('#textView').querySelectorAll('.b')];
    const pick = last ? all.reverse().find((b) => b.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING || b.contains(node))
      : all.find((b) => b.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_PRECEDING);
    return pick || null;
  };
  // An end point outside any paragraph (e.g. on a page label) snaps to the nearest paragraph inside the selection.
  let sN = r.startContainer, sO = r.startOffset, eN = r.endContainer, eO = r.endOffset;
  const sb = blockIn(sN, false); if (sb) { sN = sb; sO = 0; }
  const eb = blockIn(eN, true); if (eb) { eN = eb; eO = eb.childNodes.length; }
  const A = caretPoint({ node: sN, off: sO }), B = caretPoint({ node: eN, off: eO });
  return A && B ? orderPassage(A, B) : null;
}
function updateSelMenu() {
  const m = $('#selMenu');
  const sel = window.getSelection();
  if (app.marker || drag.on || $('#reader').classList.contains('hidden') || !sel || sel.isCollapsed || !sel.rangeCount ||
      !$('#textView').contains(sel.getRangeAt(0).commonAncestorContainer)) { m.classList.add('hidden'); return; }
  const rects = sel.getRangeAt(0).getClientRects();
  const last = rects[rects.length - 1];
  if (!last) { m.classList.add('hidden'); return; }
  const rr = $('#reader').getBoundingClientRect();
  m.style.left = Math.max(8, Math.min(rr.width - 170, last.right - rr.left - 80)) + 'px';
  m.style.top = Math.min(rr.height - 190, last.bottom - rr.top + 14) + 'px';
  m.classList.remove('hidden');
}
$('#selMarkBtn').onclick = () => {
  const r = selectedPassage();
  window.getSelection().removeAllRanges();
  $('#selMenu').classList.add('hidden');
  if (r) addPassageHighlight(r); else toast('Select words inside the text to highlight them.');
};

function renderRef() {
  const r = app.doc.ref;
  $('#citeStyle').value = S.citeStyle;
  $('#refText').innerHTML = cite.formatReference(r, S.citeStyle).html;
}
function renderHighlights() {
  renderRef();
  const list = $('#hlList');
  list.innerHTML = '';
  if (!app.highlights.length) { list.innerHTML = '<p class="hint">No highlights yet. Press “Highlight ¶” to save the paragraph being read, or turn on the highlighter 🖍 and drag over any text.</p>'; return; }
  for (const h of app.highlights) {
    const pg = hlPages(h);
    const c = cite.formatInText(app.doc.ref, S.citeStyle, pg);
    const card = document.createElement('div');
    card.className = 'hlcard';
    card.innerHTML = `<blockquote>${esc(h.text)}</blockquote><div class="cite">${c.html}</div>
      <textarea placeholder="Add a note…">${esc(h.note || '')}</textarea>
      <div class="acts"><button class="btn go">Go to (p. ${esc(pg)})</button><button class="btn ed">Edit / shorten quote</button><button class="btn cp">Copy</button><button class="btn rm">Delete</button></div>`;
    const bq = card.querySelector('blockquote');
    card.querySelector('textarea').onchange = async (e) => { h.note = e.target.value; await store.put('highlights', h); };
    card.querySelector('.go').onclick = () => {
      const bi = app.keyIndex.get(h.key);
      if (bi != null) { player.seek(bi, 0, h.tok0 ?? null); scrollToActive(true); closeSheets(); }
    };
    card.querySelector('.ed').onclick = async (e) => {
      if (bq.isContentEditable) {
        bq.contentEditable = 'false'; e.target.textContent = 'Edit / shorten quote';
        h.text = bq.innerText.trim(); await store.put('highlights', h);
      } else { bq.contentEditable = 'true'; bq.focus(); e.target.textContent = 'Save quote'; }
    };
    card.querySelector('.cp').onclick = () => copyRich(cite.exportHighlights(app.doc.ref, S.citeStyle, [{ text: h.text, pages: pg, note: h.note }]), true);
    card.querySelector('.rm').onclick = () => { if (confirm('Delete this highlight?')) removeHighlight(h.id); };
    list.append(card);
  }
}
function exportAll() {
  return cite.exportHighlights(app.doc.ref, S.citeStyle, app.highlights.map((h) => ({ text: h.text, pages: hlPages(h), note: h.note })));
}
async function copyRich(out, single) {
  const body = single ? { ...out, md: out.md.split('\n').slice(4).join('\n'), html: out.html.split('\n').slice(2).join('\n'), text: out.text.split('\n').slice(4).join('\n') } : out;
  try {
    if (window.ClipboardItem) {
      await navigator.clipboard.write([new ClipboardItem({ 'text/html': new Blob([body.html], { type: 'text/html' }), 'text/plain': new Blob([body.md], { type: 'text/plain' }) })]);
    } else await navigator.clipboard.writeText(body.md);
    toast('Copied.');
  } catch { toast('Copy failed — use Download instead.'); }
}
$('#copyHlBtn').onclick = () => copyRich(exportAll());
$('#shareHlBtn').onclick = async () => {
  const out = exportAll();
  const name = (app.doc.ref.title || 'highlights').slice(0, 60).replace(/[^\w\- ]+/g, '') + ' — highlights.md';
  try {
    const file = new File([out.md], name, { type: 'text/markdown' });
    if (navigator.canShare?.({ files: [file] })) await navigator.share({ files: [file], title: name });
    else if (navigator.share) await navigator.share({ title: name, text: out.text });
    else copyRich(out);
  } catch (e) { if (e.name !== 'AbortError') toast('Sharing failed.'); }
};
// ---- saving the highlights to a file: one file per document in a folder chosen once, replaced at each save,
// every hour and when you leave the document. Replacing a file needs the File System Access API (Chrome 132 or
// later on Android); without it 💾 downloads a new copy each time and nothing is saved automatically.
const canReplace = () => 'showDirectoryPicker' in window; // asked each time: some browsers gain it in an update
const HOUR = 3600e3;
const files = { dir: undefined, at: 0, waiting: false, waitSaid: false }; // dir: undefined = not read yet
const hlFileName = (doc) => ((doc.ref?.title || doc.name.replace(/\.pdf$/i, '') || 'Highlights')
  .replace(/[^\p{L}\p{N} \-',.()]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Highlights') + ' - highlights.md';
function sigOf(text) { // a short fingerprint of the file's text, to skip saves that would change nothing
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return (h >>> 0).toString(36) + '.' + text.length;
}
async function saveDir() {
  if (files.dir === undefined) {
    const v = await store.kvGet('saveDir').catch(() => null);
    files.dir = v?.dir || null; files.at = v?.at || 0;
  }
  return files.dir;
}
let noteTimer;
// A quiet message under the top bar: no button, gone after a few seconds.
function quietNote(msg) {
  const n = $('#saveNote');
  n.textContent = msg; n.classList.remove('hidden', 'fade');
  clearTimeout(noteTimer);
  noteTimer = setTimeout(() => { n.classList.add('fade'); noteTimer = setTimeout(() => n.classList.add('hidden'), 600); }, 4000);
}
function setWaiting(on) { files.waiting = on; $('#saveBtn').classList.toggle('wait', on); }
function askSaveDir(then) {
  toast('Choose a folder for your highlights, for example a new folder “Paper Reader” inside Download. Each document gets one file there, replaced at every save.',
    'Choose folder', () => pickSaveDir().then((ok) => ok && then?.()), 20000);
}
// Must run straight from a tap (the browser shows its folder picker only then).
async function pickSaveDir() {
  let dir;
  try { dir = await window.showDirectoryPicker({ id: 'highlights', mode: 'readwrite', startIn: 'downloads' }); }
  catch (e) { if (e.name !== 'AbortError') toast('That folder cannot be used: ' + e.message, null, null, 6000); return false; }
  files.dir = dir; files.at = Date.now();
  await store.kvSet('saveDir', { dir, at: files.at });
  setWaiting(false);
  if (!$('#setSheet').classList.contains('hidden')) renderSaveInfo();
  return true;
}
async function allowed(dir, ask) {
  const o = { mode: 'readwrite' };
  if ((await dir.queryPermission(o)) === 'granted') return true;
  return ask && (await dir.requestPermission(o)) === 'granted';
}
function downloadFile(text, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/markdown' }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
// Writes the open document's highlights into its file. auto: an hourly save or leaving the document, which
// asks nothing and is skipped when nothing changed since the last save.
async function saveHighlights(auto = false) {
  const doc = app.doc;
  if (!doc || !app.model) return;
  const out = exportAll(), name = hlFileName(doc), sig = sigOf(out.md);
  if (!app.highlights.length && !doc.hlSaved) { if (!auto) quietNote('No highlights in this document yet.'); return; }
  if (!canReplace()) {
    if (auto) return;
    downloadFile(out.md, name);
    quietNote('Downloaded ' + name);
    return;
  }
  const dir = await saveDir();
  if (!dir) { if (!auto) askSaveDir(() => saveHighlights()); return; }
  const prev = doc.hlSaved?.at === files.at ? doc.hlSaved : null; // saved before into this same folder
  if (auto && prev?.sig === sig) return;
  if (!(await allowed(dir, !auto).catch(() => false))) {
    if (!auto) { toast('Saving needs your permission to use the folder.', 'Choose folder', () => pickSaveDir().then((ok) => ok && saveHighlights()), 10000); return; }
    // Android may ask again after a restart, and only after a tap: the button shows a dot until then.
    setWaiting(true);
    if (!files.waitSaid) { files.waitSaid = true; quietNote('Highlights not saved yet: tap 💾 to allow it.'); }
    return;
  }
  try {
    const fh = await dir.getFileHandle(name, { create: true });
    const w = await fh.createWritable(); // written beside the old file, which it replaces when closed
    await w.write(out.md);
    await w.close();
    if (prev?.name && prev.name !== name) await dir.removeEntry(prev.name).catch(() => {}); // the title changed
  } catch (e) {
    if (e.name === 'NotFoundError') { // the folder was deleted or moved
      files.dir = null; await store.kvSet('saveDir', undefined).catch(() => {});
      if (!auto) askSaveDir(() => saveHighlights());
      else quietNote('Highlights not saved: their folder is gone. Tap 💾 to choose another.');
      return;
    }
    if (auto) quietNote('Highlights not saved: ' + e.message); else toast('Could not save the highlights: ' + e.message, null, null, 6000);
    return;
  }
  setWaiting(false);
  doc.hlSaved = { sig, name, at: files.at, savedAt: Date.now() };
  store.put('docs', doc).catch(() => {});
  const time = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  quietNote(`${auto ? 'Highlights saved automatically' : 'Highlights saved'} · ${time} · ${dir.name}/${name}`);
}
$('#saveBtn').onclick = () => saveHighlights();
$('#saveHlBtn').onclick = () => saveHighlights();
// Every hour while a document is open (checked each minute, so a sleeping tablet catches up when it wakes).
setInterval(() => {
  if (!S.autosave || !app.doc || $('#reader').classList.contains('hidden')) return;
  if (Date.now() - app.lastAutosave < HOUR) return;
  app.lastAutosave = Date.now();
  saveHighlights(true);
}, 60e3);
function renderSaveInfo() {
  const dir = files.dir;
  $('#saveInfo').textContent = !canReplace()
    ? 'This browser cannot replace a file it saved, so 💾 downloads a new copy each time, and nothing is saved automatically. Chrome 132 or later can replace it.'
    : dir ? `Saved in the folder “${dir.name}”: one file per document, replaced at each save.`
      : 'No folder chosen yet: 💾 on the reading screen asks for one the first time.';
  $('#saveDirRow').classList.toggle('hidden', !canReplace());
  $('#autosaveRow').classList.toggle('hidden', !canReplace());
  $('#saveDirBtn').textContent = dir ? 'Change folder' : 'Choose folder';
  $('#autosaveChk').checked = S.autosave;
}
$('#saveDirBtn').onclick = () => pickSaveDir();
$('#autosaveChk').onchange = (e) => { S.autosave = e.target.checked; saveSettings(); };
$('#citeStyle').onchange = (e) => { S.citeStyle = e.target.value; saveSettings(); renderHighlights(); };

// ---- reference editor
const refForm = $('#refForm');
function fillRefForm() {
  const r = app.doc.ref;
  const f = refForm.elements;
  f.type.value = r.type; refForm.dataset.type = r.type;
  f.authors.value = cite.namesToString(r.authors); f.editors.value = cite.namesToString(r.editors);
  for (const k of ['year', 'title', 'container', 'volume', 'issue', 'pages', 'publisher', 'place', 'doi', 'isbn', 'pageOffset']) f[k].value = r[k] ?? '';
}
refForm.elements.type.onchange = (e) => { refForm.dataset.type = e.target.value; };
$('#editRefBtn').onclick = () => { fillRefForm(); refForm.classList.toggle('hidden'); };
$('#cancelRefBtn').onclick = () => refForm.classList.add('hidden');
refForm.onsubmit = async (e) => {
  e.preventDefault();
  const f = refForm.elements;
  const r = { ...app.doc.ref, type: f.type.value, authors: cite.stringToNames(f.authors.value), editors: cite.stringToNames(f.editors.value) };
  for (const k of ['year', 'title', 'container', 'volume', 'issue', 'pages', 'publisher', 'place', 'doi', 'isbn']) r[k] = f[k].value.trim();
  const off = f.pageOffset.value.trim();
  r.pageOffset = /^-?\d+$/.test(off) ? off : '';
  const relabel = r.pageOffset !== (app.doc.ref.pageOffset || '');
  app.doc.ref = r;
  await store.put('docs', app.doc);
  refForm.classList.add('hidden');
  if (relabel) softRebuild();
  updateTitle();
  renderHighlights();
};
$('#lookupBtn').onclick = () => lookupRef(false);
async function lookupRef(auto) {
  const r = app.doc.ref;
  const box = $('#lookupResults');
  box.innerHTML = auto ? '' : '<p class="hint">Looking up…</p>';
  try {
    let found = null;
    if (r.doi) found = await cite.lookupDoi(r.doi).catch(() => null);
    if (!found && r.isbn) found = await cite.lookupIsbn(r.isbn).catch(() => null);
    if (found) {
      app.doc.ref = cite.mergeRef(r, found);
      app.doc.refChecked = true;
      await store.put('docs', app.doc);
      box.innerHTML = auto ? '' : '<p class="hint">Reference updated from ' + (r.doi ? 'Crossref (DOI).' : 'Open Library (ISBN).') + '</p>';
      updateTitle();
      if (!$('#hlSheet').classList.contains('hidden')) renderHighlights();
      return;
    }
    app.doc.refChecked = true;
    await store.put('docs', app.doc);
    if (auto) return;
    const items = await cite.searchTitle(r.title, r.authors[0]?.family);
    box.innerHTML = items.length ? '<p class="hint">No DOI/ISBN match. Pick the right one:</p>' : '<p class="hint">Nothing found. Edit the reference by hand.</p>';
    for (const it of items) {
      const d = document.createElement('div');
      d.className = 'item';
      d.innerHTML = `<span>${cite.formatReference(it, 'apa').html}</span>`;
      d.onclick = async () => { app.doc.ref = cite.mergeRef(app.doc.ref, it); await store.put('docs', app.doc); box.innerHTML = ''; updateTitle(); renderHighlights(); };
      box.append(d);
    }
  } catch (err) {
    if (!auto) box.innerHTML = `<p class="hint">Lookup failed (${esc(err.message)}). Are you online?</p>`;
  }
}

function updateTitle() {
  const r = app.doc.ref;
  $('#docTitle').textContent = r.title || app.doc.name;
  $('#docSub').textContent = [(r.authors || []).map((a) => a.family).join(', '), r.year].filter(Boolean).join(' · ');
  if ('mediaSession' in navigator && window.MediaMetadata) {
    navigator.mediaSession.metadata = new MediaMetadata({ title: r.title || app.doc.name, artist: (r.authors || []).map((a) => [a.given, a.family].join(' ')).join(', '), album: 'Paper Reader' });
  }
}

// ------------------------------------------------------------------ contents
function renderToc() {
  const bl = $('#bookmarkList');
  bl.innerHTML = '';
  const bms = app.doc.bookmarks || [];
  if (!bms.length) bl.innerHTML = '<p class="hint">No bookmarks. Press 🔖 while reading to save one. Your place is also saved automatically.</p>';
  for (const bm of [...bms].reverse()) {
    const d = document.createElement('div');
    d.className = 'item';
    d.innerHTML = `<span>${esc(bm.text)}…</span><span class="pg">p. ${esc(label(bm.page))} · ${new Date(bm.at).toLocaleDateString()}</span><button class="x" title="Delete">✕</button>`;
    d.onclick = (e) => {
      if (e.target.closest('.x')) { app.doc.bookmarks = app.doc.bookmarks.filter((x) => x.id !== bm.id); store.put('docs', app.doc); renderToc(); return; }
      const bi = app.keyIndex.get(bm.key) ?? blockIndexForPage(bm.page);
      player.seek(bi, bm.ui || 0, bm.tok ?? null); scrollToActive(true); closeSheets();
    };
    bl.append(d);
  }
  const tl = $('#tocList');
  tl.innerHTML = '';
  let items = app.outline.filter((o) => o.page >= 0).map((o) => ({ title: o.title, level: o.level, page: o.page }));
  if (!items.length) items = app.model.blocks.map((b, i) => ({ b, i })).filter(({ b }) => b.k === 'h' && b.size >= app.model.stats.body * 1.12).map(({ b }) => ({ title: b.toks.map((t) => t.t).join(' ').slice(0, 90), level: 0, page: b.p0 }));
  if (!items.length) tl.innerHTML = '<p class="hint">This PDF has no table of contents.</p>';
  for (const it of items) {
    const d = document.createElement('div');
    d.className = 'item l' + Math.min(3, it.level);
    d.innerHTML = `<span>${esc(it.title)}</span><span class="pg">p. ${esc(label(it.page))}</span>`;
    d.onclick = () => { player.seek(blockIndexForPage(it.page), 0); scrollToActive(true); closeSheets(); };
    tl.append(d);
  }
}

// ------------------------------------------------------------------ tap to read from here
let tapTarget = null;
function tokenAtOffset(b, off) {
  let pos = 0;
  for (let i = 0; i < b.toks.length; i++) {
    if (i && !b.toks[i].j) pos += 1;
    const end = pos + b.toks[i].t.length;
    if (off < end) return i;
    pos = end;
  }
  return b.toks.length - 1;
}
$('#textView').addEventListener('click', (e) => { if (Date.now() > (drag.suppressUntil || 0)) tapText(e); });
$('#pageView').addEventListener('click', (e) => { if (Date.now() > (drag.suppressUntil || 0)) tapPage(e); });
function tapText(e) {
  const target = document.elementFromPoint(e.clientX, e.clientY);
  const el = target?.closest('#textView .b');
  if (!el || window.getSelection()?.toString()) return;
  const bi = +el.dataset.bi;
  const b = app.model.blocks[bi];
  let tok = 0;
  const sp = target.closest('span[data-t]');
  if (sp) tok = +sp.dataset.t;
  else if (document.caretRangeFromPoint) {
    const r = document.caretRangeFromPoint(e.clientX, e.clientY);
    if (r && el.contains(r.startContainer)) {
      const pre = document.createRange();
      pre.setStart(el, 0); pre.setEnd(r.startContainer, r.startOffset);
      tok = tokenAtOffset(b, pre.toString().length);
    }
  }
  showTapMenu(e, bi, tok);
}
function tapPage(e) {
  const pe = document.elementFromPoint(e.clientX, e.clientY)?.closest('#pageView .page');
  if (!pe) return;
  const t = tokenAtPagePoint(pe, e.clientX, e.clientY);
  if (t) showTapMenu(e, t.bi, t.tok);
}
function showTapMenu(e, bi, tok) {
  const hit = app.highlights.find((h) => hlCovers(h, bi, tok));
  tapTarget = { bi, tok, hl: hit?.id };
  $('#unmarkBtn').classList.toggle('hidden', !hit);
  const m = $('#tapMenu');
  m.classList.remove('hidden');
  const vr = $('#views').getBoundingClientRect();
  m.style.left = Math.max(8, Math.min(vr.width - m.offsetWidth - 8, e.clientX - vr.left - m.offsetWidth / 2)) + 'px';
  m.style.top = Math.max(8, e.clientY - vr.top - 64) + 'px';
  clearTimeout(m._t);
  m._t = setTimeout(() => m.classList.add('hidden'), 6000);
}
$('#readHereBtn').onclick = () => {
  $('#tapMenu').classList.add('hidden');
  if (!tapTarget) return;
  const { bi, tok } = tapTarget;
  if (!app.readable[bi]) { toast('This part is set not to be read (see Settings).'); return; }
  player.seek(bi, 0, tok);
  app.userScrollAt = 0;
  if (!player.playing) player.play();
};
$('#unmarkBtn').onclick = () => {
  $('#tapMenu').classList.add('hidden');
  if (tapTarget?.hl) removeHighlight(tapTarget.hl);
};

// ------------------------------------------------------------------ player controls
$('#playBtn').onclick = () => { app.userScrollAt = 0; player.toggle(); };
$('#nextSentBtn').onclick = () => player.nextSentence();
$('#prevSentBtn').onclick = () => player.prevSentence();
$('#nextParaBtn').onclick = () => player.nextPara();
$('#prevParaBtn').onclick = () => player.prevPara();
function setRate(r) {
  r = Math.round(Math.max(0.5, Math.min(3, r)) * 100) / 100;
  S.rate = r; saveSettings();
  $('#speedVal').textContent = r.toFixed(2) + '×';
  $('#rateRange').value = r; $('#rateLabel').textContent = r.toFixed(2) + '×';
  player.setRate(r);
  updateInfo();
}
$('#slowerBtn').onclick = () => setRate(S.rate - 0.1);
$('#fasterBtn').onclick = () => setRate(S.rate + 0.1);
$('#backBtn').onclick = showLibrary;
$('#tocBtn').onclick = () => { renderToc(); openSheet('#tocSheet'); };
$('#hlBtn').onclick = () => { refForm.classList.add('hidden'); $('#lookupResults').innerHTML = ''; renderHighlights(); openSheet('#hlSheet'); };
$('#setBtn').onclick = () => { renderSettings(); openSheet('#setSheet'); };
$('#libSettingsBtn').onclick = () => { renderSettings(); openSheet('#setSheet'); };

document.addEventListener('keydown', (e) => {
  if (e.target.closest('input, textarea, select, [contenteditable=true]')) return;
  if ($('#reader').classList.contains('hidden')) return;
  if (e.key === 'Escape') closeSheets();
  else if (e.key === ' ') { e.preventDefault(); player.toggle(); }
  else if (e.key === 'ArrowRight') player.nextSentence();
  else if (e.key === 'ArrowLeft') player.prevSentence();
  else if (e.key === 'ArrowDown' && e.altKey) player.nextPara();
  else if (e.key === 'ArrowUp' && e.altKey) player.prevPara();
  else if (e.key === 'h') $('#markBtn').click();
});

// wake lock & media session
let wakeLock = null;
async function setWake(on) {
  try {
    if (on && S.wake && 'wakeLock' in navigator && !wakeLock && document.visibilityState === 'visible') {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } else if (!on && wakeLock) { await wakeLock.release(); wakeLock = null; }
  } catch { /* not allowed */ }
}
function setupMediaSession() {
  if (!('mediaSession' in navigator)) return;
  const ms = navigator.mediaSession;
  const h = { play: () => player.play(), pause: () => player.pause(), nexttrack: () => player.nextPara(), previoustrack: () => player.prevPara(), seekforward: () => player.nextSentence(), seekbackward: () => player.prevSentence() };
  for (const [k, fn] of Object.entries(h)) { try { ms.setActionHandler(k, fn); } catch { /* unsupported */ } }
}

// ------------------------------------------------------------------ settings sheet
function renderVoices() {
  const plan = voicePlan(), why = plan.why;
  if (why && why !== 'unavailable' && S.notices.voice !== why + ':' + plan.kind) { S.notices.voice = why + ':' + plan.kind; saveSettings(); } // seen here
  $('#voiceInfo').innerHTML = why
    ? `${esc(VOICE_REASONS[why]())} <button class="btn" id="voiceRecheck">${why === 'unavailable' ? 'Try again' : 'Check again'}</button>`
    : '';
  const opt = (on, attr, name, desc) => `<div class="vopt${on ? ' on' : ''}" ${attr} role="radio" aria-checked="${on}">
      <span class="nm">${esc(name)}</span><span class="ds">${esc(desc)}</span><button class="btn" data-sample="1">▶ Listen</button></div>`;
  const group = (name, desc) => `<div class="vgroup">${esc(name)} <span>${esc(desc)}</span></div>`;
  let h = '';
  const kb = kokoroBlocked();
  if (!kb) {
    h += group('Kokoro', 'most natural · made on the graphics chip');
    h += KOKORO_VOICES.map(([id, name, desc]) => opt(plan.kind === 'kokoro' && plan.voice === id, `data-e="kokoro" data-v="${id}"`, name, desc)).join('');
  } else if (!why) { // otherwise the reason is already said above
    h += group('Kokoro', 'not available on this device');
    h += `<p class="hint">${kb === 'nogpu' ? 'This browser gives no access to the graphics chip (WebGPU), which they need.' : esc(`They come out distorted on this device’s graphics chip${gpuName()}.`)} <button class="btn" data-recheck="1">Check again</button></p>`;
  }
  h += group('Piper', 'lighter · made on the processor, works on any device');
  h += PIPER_VOICES.map(([id, name, desc]) => opt(plan.kind === 'piper' && plan.voice === id, `data-e="piper" data-v="${id}"`, name,
    desc + (app.piperStored.has(id) ? '' : ' · 63 MB download') + (piperBlocked(id) ? ' · did not sound right here' : ''))).join('');
  // The device's own voices: English ones when there are any.
  const all = sysEngine.voices(), en = all.filter((v) => /^en/i.test(v.lang));
  app.sysList = en.length ? en : all;
  h += `<details class="vdev"${plan.kind === 'device' ? ' open' : ''}><summary>This device’s own voices</summary>` + (app.sysList.length
    ? app.sysList.map((v, i) => opt(plan.kind === 'device' && S.sysVoice === v.voiceURI, `data-e="device" data-i="${i}"`, v.name, v.lang + (v.localService ? '' : ' · needs internet'))).join('')
    : '<p class="hint">No voices found on this device. On Android: Settings → Accessibility → Text-to-speech output.</p>') + '</details>';
  $('#voicePick').innerHTML = h;
}
// Which Piper voices are already on the device (shown without "63 MB download").
async function refreshPiperStored() {
  const names = [...await storedNames()];
  const set = new Set(PIPER_VOICES.map(([id]) => id).filter((id) => names.some((n) => n.endsWith(`_${id}.onnx.ok`))));
  if ([...set].join() !== [...app.piperStored].join()) { app.piperStored = set; renderVoices(); }
}
$('#voiceInfo').onclick = (e) => { if (e.target.id === 'voiceRecheck') recheckVoice(); };
$('#voicePick').onclick = (e) => {
  if (e.target.closest('[data-recheck]')) { recheckVoice(); return; }
  const o = e.target.closest('.vopt');
  if (!o) return;
  const kind = o.dataset.e, listen = !!e.target.closest('[data-sample]');
  const v = kind === 'device' ? app.sysList?.[+o.dataset.i]?.voiceURI : o.dataset.v;
  if (!v) return;
  if (listen) { playSample(kind, v); return; } // Listen only plays; choosing is a tap on the row
  if (voicePlan().kind === kind && (kind === 'device' ? S.sysVoice : voicePlan().voice) === v && S.voiceFamily === kind) return;
  selectVoice(kind, v);
};
let sampleAudio = null;
// Plays a short sample of a voice without choosing it.
async function playSample(kind, v) {
  player.pause();
  player.paused = false; // the sample replaces the paused sentence: play starts that sentence again
  sampleAudio?.pause();
  kokoro.stop(); piper.stop(); sysEngine.stop();
  if (kind === 'device') {
    sysEngine.speak('Hello. I will read your papers aloud, at whatever speed you like.', {
      voiceURI: v, rate: S.rate, onEnd: () => {}, onError: (m) => toast('Voice error: ' + m),
    });
  } else if (kind === 'piper') {
    // A recording from the Piper project, so the voice can be heard before its 63 MB are downloaded.
    sampleAudio = new Audio(piperSample(v));
    sampleAudio.play().catch(() => toast('Listening to a sample needs an internet connection.'));
  } else {
    const name = KOKORO_VOICES.find(([id]) => id === v)?.[1] || '';
    $('#voiceStatus').textContent = `Preparing ${name}…`;
    try { await loadEngine('kokoro', v); } catch (err) { toast('The voice could not be loaded: ' + err.message); renderVoices(); return; }
    kokoro.speak(`Hello, I'm ${name}. I will read your papers aloud, at whatever speed you like.`, {
      voice: v, rate: S.rate, onEnd: () => {}, onError: (m) => toast(m),
      onStart: () => setVoiceStatus(voice.text, voice.frac),
    });
  }
}

function renderSettings() {
  saveDir().then(renderSaveInfo);
  renderVoices();
  refreshPiperStored();
  setVoiceStatus(voice.text, voice.frac);
  $('#rateRange').value = S.rate; $('#rateLabel').textContent = S.rate.toFixed(2) + '×';
  for (const k of ['skipNotes', 'skipMarkers', 'skipCites', 'skipBack', 'skipCaptions']) $('#' + k).checked = S[k];
  $('#fontRange').value = S.fontSize; $('#fontLabel').textContent = S.fontSize + ' px';
  $('#activeRange').value = S.activeScale; $('#activeLabel').textContent = Math.round(S.activeScale * 100) + '%';
  $('#themeSel').value = S.theme;
  $('#wakeChk').checked = S.wake;
  $('#lookupChk').checked = S.lookup;
  const inDoc = !!app.doc && !$('#reader').classList.contains('hidden');
  $('#reanalyseBtn').closest('.row').classList.toggle('hidden', !inDoc);
  if (inDoc) {
    const st = app.model.stats;
    const secs = new Set(app.model.blocks.map((b) => b.sec).filter(Boolean));
    $('#docStats').textContent = `${app.pages.length} pages · body text ${st.body} pt · ${app.model.blocks.length} paragraphs · page numbers: ${app.model.labels.source}` +
      (secs.size ? ` · sections found: ${[...secs].join(', ')}` : '') + (app.doc.scanned ? ' · scanned (OCR)' : '');
  } else $('#docStats').textContent = '';
}
$('#rateRange').oninput = (e) => setRate(+e.target.value);
for (const k of ['skipNotes', 'skipMarkers', 'skipCites', 'skipBack', 'skipCaptions']) {
  $('#' + k).onchange = (e) => {
    S[k] = e.target.checked; saveSettings();
    if (!app.model) return;
    recomputeReadable();
    const was = player.playing;
    let bi = player.bi;
    if (!app.readable[bi]) bi = Math.max(0, nextReadable(bi, 1));
    app.activeBi = -1; app.activeEl = null;
    if (S.view === 'text') renderText();
    player.seek(bi, app.readable[bi] === app.readable[player.bi] ? player.ui : 0);
    if (was && !player.playing) player.play();
  };
}
$('#fontRange').oninput = (e) => { S.fontSize = +e.target.value; $('#fontLabel').textContent = S.fontSize + ' px'; applyDisplay(); saveSettings(); };
$('#activeRange').oninput = (e) => { S.activeScale = +e.target.value; $('#activeLabel').textContent = Math.round(S.activeScale * 100) + '%'; applyDisplay(); saveSettings(); };
$('#themeSel').onchange = (e) => {
  S.theme = e.target.value;
  if (S.theme === 'light' || S.theme === 'sepia') S.lightTheme = S.theme;
  applyDisplay(); saveSettings();
};
$('#wakeChk').onchange = (e) => { S.wake = e.target.checked; saveSettings(); setWake(player.playing); };
$('#lookupChk').onchange = (e) => { S.lookup = e.target.checked; saveSettings(); };
$('#reanalyseBtn').onclick = async () => {
  if (!confirm('Analyse this document’s layout again? Your highlights and reading position are kept.')) return;
  closeSheets();
  app.doc.layoutVersion = 0;
  await store.put('docs', app.doc);
  openDoc(app.doc.id);
};

// ------------------------------------------------------------------ start
async function start() {
  setRate(S.rate);
  chooseEngine();
  ensureVoice().catch(() => {}); // load the voice straight away so documents open quickly
  // The voice files now live in modelstore.js; the library's old cache only held copies it could not use.
  caches.delete('transformers-cache').catch(() => {});
  navigator.storage?.persist?.().catch(() => {}); // ask the browser not to evict the 326 MB model
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
    navigator.serviceWorker.register('sw.js').catch((e) => console.warn('SW', e));
  }
  // files shared from other apps (Android share sheet) or opened with the app (desktop)
  const shared = await store.takeInbox().catch(() => []);
  if ('launchQueue' in window) {
    window.launchQueue.setConsumer(async (params) => { for (const h of params.files || []) importFile(await h.getFile()); });
  }
  if (location.search.includes('shared')) history.replaceState(null, '', location.pathname);
  if (shared.length) { await importFile(shared[shared.length - 1]); return; }
  showLibrary();
}
start();

// debugging handle
window.__reader = { app, player, S };
