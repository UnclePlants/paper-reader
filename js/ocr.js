// Text recognition for scanned pages (tesseract.js, loaded on first use and cached for offline use).
import { linesFromOcr } from './extract.js';

const TESS = 'https://cdn.jsdelivr.net/npm/tesseract.js@7.0.0/dist/tesseract.esm.min.js';
// Render scale for recognition: ~190 dpi on normal pages, but never more than ~3300 px on the long side.
// Some scans declare huge page sizes (20 × 33 in); rendering those at 2.6× only wastes time and memory.
const ocrScale = (w, h) => Math.max(0.5, Math.min(2.6, 3300 / Math.max(w, h)));

const workers = [];

async function getWorker(i = 0) {
  if (!workers[i]) workers[i] = (async () => {
    const mod = await import(TESS);
    const createWorker = mod.createWorker || mod.default?.createWorker;
    return createWorker('eng', 1);
  })();
  try { return await workers[i]; } catch (e) { workers[i] = null; throw e; }
}

// Two recognisers in parallel on devices with enough cores (each needs ~40 MB of memory).
export const OCR_PARALLEL = (navigator.hardwareConcurrency || 2) >= 4 ? 2 : 1;

// Recognises the given pages (0-based numbers), several at once; onPage gets each result as it is done.
export async function ocrPages(pdf, ns, { onPage, cancelled }) {
  let next = 0;
  const run = async (wi) => {
    const worker = await getWorker(wi);
    while (next < ns.length && !cancelled()) {
      const n = ns[next++];
      const page = await pdf.getPage(n + 1);
      let res;
      try {
        res = await ocrPage(page, n, worker);
      } catch (e) {
        // A page the recogniser cannot handle is kept empty rather than stopping the whole document.
        console.warn('OCR failed on page', n + 1, e);
        const vp = page.getViewport({ scale: 1 });
        res = { n, w: Math.round(vp.width * 10) / 10, h: Math.round(vp.height * 10) / 10, src: 'ocr', chars: 0, lines: [] };
      }
      page.cleanup();
      if (!cancelled()) await onPage(res);
    }
  };
  await Promise.all(Array.from({ length: Math.min(OCR_PARALLEL, ns.length) }, (_, i) => run(i)));
}

export async function ocrPage(page, n, worker) {
  const base = page.getViewport({ scale: 1 });
  const SCALE = ocrScale(base.width, base.height);
  const vp = page.getViewport({ scale: SCALE });
  const canvas = document.createElement('canvas');
  canvas.width = Math.floor(vp.width);
  canvas.height = Math.floor(vp.height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, canvas, viewport: vp }).promise;
  worker = worker || await getWorker();
  const { data } = await worker.recognize(canvas, {}, { blocks: true });
  const lines = linesFromOcr(data, SCALE);
  canvas.width = canvas.height = 0;
  return { n, w: Math.round(base.width * 10) / 10, h: Math.round(base.height * 10) / 10, src: 'ocr', chars: lines.reduce((a, L) => a + L.w.reduce((b, w) => b + w.t.length, 0), 0), lines };
}
