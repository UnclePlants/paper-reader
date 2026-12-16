// Runs the Kokoro neural TTS model off the main thread, on the graphics chip (WebGPU).
// Full precision only: half precision (fp16) gives silence, and the processor (WASM) is ~3.5× slower than
// real time even on a desktop PC (both measured; see voicecheck.js).
import { KokoroTTS } from '../vendor/kokoro/kokoro.web.js';
import { checkAudio, CHECK_TEXT, CHECK_VOICE } from './voicecheck.js';
import { fileCache } from './modelstore.js';

const MODEL = 'onnx-community/Kokoro-82M-v1.0-ONNX';
let tts = null;

// The library keeps its files in a cache it opens by name; that cache is swapped for files on the device
// (modelstore.js), because Chrome's Cache Storage refuses the 326 MB model.
const fromDevice = new Set();
const store = fileCache((url) => fromDevice.add(url));
const openCache = caches.open.bind(caches);
caches.open = (name) => (name === 'transformers-cache' ? Promise.resolve(store) : openCache(name));
const onDevice = (file) => [...fromDevice].some((u) => u.endsWith('/' + file));

const coded = (msg, code) => Object.assign(new Error(msg), { code });
const isNetwork = (msg) => /fetch|network|offline|http|status|quota|abort|load failed/i.test(msg);

self.onmessage = async (e) => {
  const m = e.data;
  if (m.type === 'load') {
    let gpu = '';
    try {
      const adapter = self.navigator?.gpu ? await self.navigator.gpu.requestAdapter().catch(() => null) : null;
      if (!adapter) throw coded('no access to the graphics chip (WebGPU)', 'nogpu');
      const i = adapter.info || {};
      gpu = [i.vendor, i.architecture, i.description].filter(Boolean).join(' ');
      tts = await KokoroTTS.from_pretrained(MODEL, {
        dtype: 'fp32', device: 'webgpu',
        progress_callback: (p) => {
          if (p.status === 'progress' && p.total) self.postMessage({ type: 'progress', file: p.file, loaded: p.loaded, total: p.total, cached: onDevice(p.file) });
        },
      });
      // Self-check: a test sentence must match the reference recording (see voicecheck.js).
      let check = null;
      if (m.check) {
        self.postMessage({ type: 'note', text: 'checking that the voice sounds right on this device…' });
        const a = await tts.generate(CHECK_TEXT, { voice: CHECK_VOICE, speed: 1 });
        check = checkAudio(a.audio);
      }
      self.postMessage({ type: 'ready', device: 'webgpu', gpu, check });
    } catch (err) {
      const msg = String(err?.message || err);
      // A failure that is not a download problem is the graphics chip's: the app then uses the device voice.
      self.postMessage({ type: 'error', error: msg, gpu, code: err?.code || (isNetwork(msg) ? '' : 'gpufail') });
    }
  } else if (m.type === 'gen') {
    try {
      const t0 = performance.now();
      const audio = await tts.generate(m.text, { voice: m.voice, speed: 1 });
      const pcm = audio.audio;
      self.postMessage({ type: 'audio', id: m.id, pcm, sr: audio.sampling_rate, ms: performance.now() - t0 }, [pcm.buffer]);
    } catch (err) {
      self.postMessage({ type: 'genError', id: m.id, error: String(err?.message || err) });
    }
  }
};
