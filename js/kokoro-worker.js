// Runs the Kokoro neural TTS model off the main thread.
import { KokoroTTS } from '../vendor/kokoro/kokoro.web.js';

const MODEL = 'onnx-community/Kokoro-82M-v1.0-ONNX';
let tts = null;

self.onmessage = async (e) => {
  const m = e.data;
  if (m.type === 'load') {
    try {
      let device = 'wasm', dtype = 'q8';
      if (m.mode === 'gpu') {
        const adapter = self.navigator?.gpu ? await self.navigator.gpu.requestAdapter().catch(() => null) : null;
        if (adapter) { device = 'webgpu'; dtype = 'fp32'; }
        else self.postMessage({ type: 'note', text: 'Graphics acceleration is not available here; using the processor.' });
      }
      tts = await KokoroTTS.from_pretrained(MODEL, {
        dtype, device,
        progress_callback: (p) => {
          if (p.status === 'progress' && p.total) self.postMessage({ type: 'progress', file: p.file, loaded: p.loaded, total: p.total });
        },
      });
      self.postMessage({ type: 'ready', device, dtype });
    } catch (err) {
      self.postMessage({ type: 'error', error: String(err?.message || err) });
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
