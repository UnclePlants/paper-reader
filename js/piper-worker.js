// Runs Piper voices (VITS, rhasspy/piper-voices) on the processor, with ONNX Runtime (WebAssembly).
// About 0.3 s per second of speech on a 2014 quad-core PC, single thread: fine on a tablet, unlike Kokoro.
// Same messages as kokoro-worker.js: load {voice, check} -> progress/note/ready|error; gen -> audio|genError.
import * as ort from '../vendor/piper/ort.wasm.min.mjs';
import { createPiperPhonemize } from '../vendor/piper/piper_phonemize.js';
import { fetchStored } from './modelstore.js';
import { checkAudio, CHECK_TEXT, PIPER_REFS } from './voicecheck.js';

// Large binaries: downloaded once and kept on the device (modelstore.js).
const ORT_WASM = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/ort-wasm-simd-threaded.wasm';
const PHONEMIZE = 'https://cdn.jsdelivr.net/npm/@diffusionstudio/piper-wasm@1.0.0/build/piper_phonemize';
const VOICES = 'https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/';
// en_GB-alan-medium -> en/en_GB/alan/medium/en_GB-alan-medium
const voicePath = (id) => { const [region, name, quality] = id.split('-'); return `${region.split('_')[0]}/${region}/${name}/${quality}/${id}`; };

const GAP = 0.15; // seconds of silence between the sentences of one request
let session = null, cfg = null;
let phData = null, phWasm = null, ph = null, phUses = 0, lines = [];

const progress = (file) => (loaded, total, cached) => self.postMessage({ type: 'progress', file, loaded, total, cached });

// The phonemizer (espeak-ng) runs out of memory after ~100 sentences when reused, so a fresh one is made
// every 40 sentences (8 ms) and after any failure.
async function phonemizer() {
  if (!ph || phUses >= 40) {
    ph = await createPiperPhonemize({
      print: (l) => lines.push(l), printErr: () => {},
      instantiateWasm: (imports, ok) => { WebAssembly.instantiate(phWasm, imports).then((inst) => ok(inst, phWasm)); return {}; },
      getPreloadedPackage: () => phData, locateFile: (u) => u,
    });
    phUses = 0;
  }
  phUses++;
  return ph;
}
async function phonemeIds(text) {
  for (let attempt = 0; ; attempt++) {
    const m = await phonemizer();
    lines = [];
    try {
      m.callMain(['-l', cfg.espeak.voice, '--input', JSON.stringify([{ text }]), '--espeak_data', '/espeak-ng-data']);
      return lines.map((l) => JSON.parse(l).phoneme_ids).filter((ids) => ids.length > 2);
    } catch (err) {
      ph = null;
      if (attempt) throw err;
    }
  }
}

async function synth(text, deterministic = false) {
  const sr = cfg.audio.sample_rate, inf = cfg.inference;
  // Deterministic for the self-check: the model's random variation (noise) set to 0.
  const scales = new ort.Tensor('float32', Float32Array.from(deterministic ? [0, inf.length_scale, 0] : [inf.noise_scale, inf.length_scale, inf.noise_w]), [3]);
  const parts = [];
  for (const ids of await phonemeIds(text)) {
    const input = new ort.Tensor('int64', BigInt64Array.from(ids, BigInt), [1, ids.length]);
    const lengths = new ort.Tensor('int64', BigInt64Array.from([BigInt(ids.length)]), [1]);
    const feeds = { input, input_lengths: lengths, scales };
    if (session.inputNames.includes('sid')) feeds.sid = new ort.Tensor('int64', BigInt64Array.from([0n]), [1]);
    const out = await session.run(feeds);
    parts.push(out[session.outputNames[0]].data);
  }
  if (!parts.length) return { pcm: new Float32Array(Math.round(sr * 0.2)), sr };
  const gap = Math.round(GAP * sr);
  const pcm = new Float32Array(parts.reduce((n, p) => n + p.length, 0) + gap * (parts.length - 1));
  let at = 0;
  for (const p of parts) { pcm.set(p, at); at += p.length + gap; }
  return { pcm, sr };
}

const isNetwork = (msg) => /fetch|network|offline|http|status|quota|abort|load failed|download/i.test(msg);

// One message at a time: a voice being replaced never overlaps a sentence being generated.
let queue = Promise.resolve();
self.onmessage = (e) => { queue = queue.then(() => handle(e.data)); };

async function handle(m) {
  if (m.type === 'load') {
    try {
      const base = VOICES + voicePath(m.voice);
      const [wasm, data, phw, json, model] = await Promise.all([
        ort.env.wasm.wasmBinary ? null : fetchStored(ORT_WASM, progress('ort-wasm'), 11246032),
        phData ? null : fetchStored(PHONEMIZE + '.data', progress('phonemizer-data'), 18077249),
        phWasm ? null : fetchStored(PHONEMIZE + '.wasm', progress('phonemizer-wasm'), 635212),
        fetchStored(base + '.onnx.json'),
        fetchStored(base + '.onnx', progress(m.voice)),
      ]);
      if (wasm) { ort.env.wasm.wasmBinary = wasm; ort.env.wasm.numThreads = 1; }
      if (data) phData = data;
      if (phw) phWasm = await WebAssembly.compile(phw);
      cfg = JSON.parse(new TextDecoder().decode(json));
      session = await ort.InferenceSession.create(new Uint8Array(model), { executionProviders: ['wasm'] });
      let check = null;
      if (m.check && PIPER_REFS[m.voice]) {
        self.postMessage({ type: 'note', text: 'checking that the voice sounds right on this device…' });
        check = checkAudio((await synth(CHECK_TEXT, true)).pcm, PIPER_REFS[m.voice]);
      }
      self.postMessage({ type: 'ready', device: 'wasm', gpu: '', check });
    } catch (err) {
      const msg = String(err?.message || err);
      self.postMessage({ type: 'error', error: msg, code: isNetwork(msg) ? '' : 'enginefail' });
    }
  } else if (m.type === 'gen') {
    try {
      const t0 = performance.now();
      const { pcm, sr } = await synth(m.text);
      self.postMessage({ type: 'audio', id: m.id, pcm, sr, ms: performance.now() - t0 }, [pcm.buffer]);
    } catch (err) {
      self.postMessage({ type: 'genError', id: m.id, error: String(err?.message || err) });
    }
  } else if (m.type === 'ref') { // development: the fingerprint for PIPER_REFS
    try { self.postMessage({ type: 'refData', pcm: (await synth(CHECK_TEXT, true)).pcm }); } catch (err) { self.postMessage({ type: 'refData', error: String(err) }); }
  }
}
