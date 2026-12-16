// Thin wrapper around pdf.js: open documents, render pages, read outline / labels / metadata.
import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';

pdfjs.GlobalWorkerOptions.workerSrc = new URL('../vendor/pdfjs/pdf.worker.min.mjs', import.meta.url).href;
const CDN = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@5.7.284/';

export { pdfjs };

export async function openPdf(blob) {
  const data = new Uint8Array(await blob.arrayBuffer());
  return pdfjs.getDocument({
    data,
    cMapUrl: CDN + 'cmaps/',
    cMapPacked: true,
    standardFontDataUrl: CDN + 'standard_fonts/',
    wasmUrl: CDN + 'wasm/',
    isEvalSupported: false,
  }).promise;
}

// Render a page into a canvas, `cssWidth` CSS pixels wide.
export async function renderPage(page, canvas, cssWidth, maxScale = 2) {
  const base = page.getViewport({ scale: 1 });
  const scale = cssWidth / base.width;
  const dpr = Math.min(window.devicePixelRatio || 1, maxScale);
  const vp = page.getViewport({ scale: scale * dpr });
  canvas.width = Math.floor(vp.width);
  canvas.height = Math.floor(vp.height);
  const task = page.render({ canvasContext: canvas.getContext('2d'), canvas, viewport: vp });
  canvas._task = task;
  await task.promise;
}

// Outline flattened to [{title, level, page}] (page = 0-based index, or -1 if unresolved).
export async function getOutline(pdf) {
  const out = [];
  let tree = null;
  try { tree = await pdf.getOutline(); } catch { /* none */ }
  if (!tree) return out;
  async function walk(items, level) {
    for (const it of items) {
      let page = -1;
      try {
        let dest = it.dest;
        if (typeof dest === 'string') dest = await pdf.getDestination(dest);
        if (Array.isArray(dest) && dest[0]) {
          page = typeof dest[0] === 'number' ? dest[0] : await pdf.getPageIndex(dest[0]);
        }
      } catch { /* unresolved */ }
      out.push({ title: (it.title || '').trim(), level, page });
      if (it.items?.length) await walk(it.items, level + 1);
    }
  }
  await walk(tree, 0);
  return out;
}

export async function getPageLabels(pdf) {
  try { return await pdf.getPageLabels(); } catch { return null; }
}

export async function getInfo(pdf) {
  try {
    const m = await pdf.getMetadata();
    return m?.info || {};
  } catch { return {}; }
}
