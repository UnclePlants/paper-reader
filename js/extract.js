// Raw text extraction: pdf.js text items (or OCR words) -> positioned lines of words.
//
// A page is stored as { n, w, h, src, chars, lines } where each line is
// { x0, x1, top, bot, base, size, f, w: [{ t, x0, x1, s?, j? }] }
//   s = small/superscript run (note marker), j = glued to the previous word (no space).
import { pdfjs } from './pdf.js';

const r1 = (v) => Math.round(v * 10) / 10;

export async function extractTextPage(page, n) {
  const vp = page.getViewport({ scale: 1 });
  const tc = await page.getTextContent();
  const runs = [];
  let chars = 0;
  for (const it of tc.items) {
    const str = it.str;
    if (!str || !str.trim()) continue;
    const m = pdfjs.Util.transform(vp.transform, it.transform);
    const hx = Math.hypot(m[0], m[1]);
    const vy = Math.hypot(m[2], m[3]);
    const size = vy || hx;
    if (!(size > 0.5)) continue;
    const cos = m[0] / (hx || 1), sin = m[1] / (hx || 1);
    if (Math.abs(sin) > 0.08 || cos < 0) continue; // rotated text: margin stamps, spine text
    const st = tc.styles[it.fontName] || {};
    const asc = st.ascent > 0.3 && st.ascent < 1.3 ? st.ascent : 0.8;
    const desc = st.descent < 0 && st.descent > -0.6 ? -st.descent : 0.2;
    const x = m[4], y = m[5];
    const width = it.width > 0 ? it.width * vp.scale : 0.5 * size * str.length;
    const cw = width / str.length;
    const re = /\S+/g;
    let mm;
    while ((mm = re.exec(str))) {
      runs.push({
        t: mm[0], x0: x + mm.index * cw, x1: x + (mm.index + mm[0].length) * cw,
        base: y, top: y - asc * size, bot: y + desc * size, size, f: it.fontName, sp: mm.index > 0,
      });
      chars += mm[0].length;
    }
  }
  return { n, w: r1(vp.width), h: r1(vp.height), src: 'text', chars, lines: buildLines(runs) };
}

const weightedMode = (map) => { let best = null, bv = -1; for (const [k, v] of map) if (v > bv) { bv = v; best = k; } return best; };
const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };

export function buildLines(runs) {
  if (!runs.length) return [];
  runs.sort((a, b) => a.base - b.base || a.x0 - b.x0);

  // 1. rows: runs sharing a baseline and a similar size
  const rows = [];
  for (const r of runs) {
    let row = null;
    for (let i = rows.length - 1; i >= 0 && i >= rows.length - 8; i--) {
      const q = rows[i];
      if (Math.abs(q.base - r.base) <= 0.3 * Math.max(q.size, r.size) && r.size >= q.size * 0.72 && r.size <= q.size * 1.39) { row = q; break; }
    }
    if (!row) { row = { base: r.base, size: r.size, runs: [] }; rows.push(row); }
    row.runs.push(r);
    if (r.size > row.size) row.size = r.size;
  }

  // 2. split rows at wide horizontal gaps (columns, tab stops)
  const segs = [];
  for (const row of rows) {
    row.runs.sort((a, b) => a.x0 - b.x0);
    let cur = null, last = null;
    for (const r of row.runs) {
      if (last && r.t === last.t && Math.abs(r.x0 - last.x0) < 0.3 * r.size) continue; // fake-bold duplicate
      if (cur && r.x0 - cur.x1 > 1.2 * row.size) { segs.push(cur); cur = null; }
      if (!cur) cur = { runs: [], x0: r.x0, x1: r.x1 };
      cur.runs.push(r);
      cur.x1 = Math.max(cur.x1, r.x1);
      last = r;
    }
    if (cur) segs.push(cur);
  }
  for (const s of segs) {
    s.top = Math.min(...s.runs.map((r) => r.top));
    s.bot = Math.max(...s.runs.map((r) => r.bot));
    s.size = Math.max(...s.runs.map((r) => r.size));
    s.text = s.runs.map((r) => r.t).join(' ');
  }

  // 3. attach small orphan runs (superscript note numbers) to the line they belong to
  const med = median(segs.flatMap((s) => s.runs.map((r) => r.size))) || 10;
  for (const s of segs) {
    s.orphan = s.size < 0.85 * med && s.text.length <= 8 && s.runs.length <= 3 && /^[\s\d,.;*†‡§¶a-z–\-()[\]]+$/.test(s.text);
  }
  for (const o of segs) {
    if (!o.orphan) continue;
    const oc = (o.top + o.bot) / 2, ow = Math.max(1, o.x1 - o.x0);
    let best = null, bd = Infinity;
    for (const L of segs) {
      if (L === o || L.orphan || L.dead) continue;
      if (oc < L.top - 0.35 * L.size || oc > L.bot + 0.35 * L.size) continue;
      if (o.x1 < L.x0 - 1.0 * L.size || o.x0 > L.x1 + 1.5 * L.size) continue;
      let overlap = false;
      for (const r of L.runs) { if (Math.min(r.x1, o.x1) - Math.max(r.x0, o.x0) > 0.3 * ow) { overlap = true; break; } }
      if (overlap) continue;
      const d = Math.abs(oc - (L.top + L.bot) / 2);
      if (d < bd) { bd = d; best = L; }
    }
    if (best) {
      for (const r of o.runs) { r.small = 1; best.runs.push(r); }
      best.x0 = Math.min(best.x0, o.x0); best.x1 = Math.max(best.x1, o.x1);
      o.dead = true;
    } else for (const r of o.runs) r.small = 1;
  }

  // 4. finalize lines: dominant size/font, words
  const lines = [];
  for (const s of segs) {
    if (s.dead) continue;
    s.runs.sort((a, b) => a.x0 - b.x0);
    const sz = new Map(), ft = new Map();
    for (const r of s.runs) if (!r.small) {
      const k = Math.round(r.size * 10) / 10;
      sz.set(k, (sz.get(k) || 0) + r.t.length);
      ft.set(r.f, (ft.get(r.f) || 0) + r.t.length);
    }
    const size = weightedMode(sz) || s.runs[0].size;
    const f = weightedMode(ft) || s.runs[0].f;
    const mains = s.runs.filter((r) => !r.small && Math.abs(r.size - size) < 0.2 * size);
    const base = median(mains.map((r) => r.base)) ?? s.runs[0].base;
    const words = [];
    let prev = null, prevSmall = false;
    for (const r of s.runs) {
      const small = !!r.small || r.size < 0.8 * size;
      const gap = prev ? r.x0 - prev.x1 : 0;
      const space = prev && (r.sp || gap > 0.15 * Math.min(r.size, prev.size) * (small || prevSmall ? 0.6 : 1));
      if (!prev || space || small || prevSmall) {
        const w = { t: r.t, x0: r.x0, x1: r.x1 };
        if (small) w.s = 1;
        if (prev && !space) w.j = 1;
        words.push(w);
      } else {
        const w = words[words.length - 1];
        w.t += r.t; w.x1 = Math.max(w.x1, r.x1);
      }
      prev = r; prevSmall = small;
    }
    const main = mains.length ? mains : s.runs;
    lines.push({
      x0: r1(Math.min(...s.runs.map((r) => r.x0))), x1: r1(Math.max(...s.runs.map((r) => r.x1))),
      top: r1(Math.min(...main.map((r) => r.top))), bot: r1(Math.max(...main.map((r) => r.bot))),
      base: r1(base), size: r1(size), f,
      w: words.map((w) => ({ ...w, x0: r1(w.x0), x1: r1(w.x1) })),
    });
  }
  return lines;
}

// OCR result (tesseract.js `blocks` output, in image pixels) -> page lines in PDF points.
export function linesFromOcr(data, scale) {
  const all = [];
  for (const b of data.blocks || []) for (const p of b.paragraphs || []) for (const l of p.lines || []) all.push(l);
  // Pictures (covers, photos, manuscript facsimiles) come back as low-confidence noise. On a page that is
  // mostly noise only clearly recognised lines survive (captions); elsewhere doubtful lines are dropped.
  const allWords = all.flatMap((l) => (l.words || []).filter((w) => w.text && w.text.trim()));
  const lowShare = allWords.length ? allWords.filter((w) => w.confidence < 50).length / allWords.length : 0;
  const minConf = lowShare > 0.4 ? 80 : 55;
  const lines = [];
  for (const l of all) {
    const ws = (l.words || []).filter((w) => w.text && w.text.trim());
    if (!ws.length || !readableOcrLine(l, ws, minConf)) continue;
    const hs = ws.map((w) => w.bbox.y1 - w.bbox.y0);
    const medH = median(hs) || (l.bbox.y1 - l.bbox.y0);
    const basePx = (l.baseline && Number.isFinite(l.baseline.y0)) ? (l.baseline.y0 + l.baseline.y1) / 2 : l.bbox.y1 - 0.2 * medH;
    // Font size from the tallest letters above the baseline (ascenders/capitals ≈ 0.7 em):
    // steadier than word heights, which jump with descenders and x-height-only words.
    const asc = ws.map((w) => basePx - w.bbox.y0).filter((v) => v > 0).sort((a, b) => a - b);
    const a90 = asc.length ? asc[Math.min(asc.length - 1, Math.floor(asc.length * 0.9))] : medH * 0.75;
    const size = a90 / 0.7 / scale;
    const base = basePx / scale;
    const words = ws.map((w) => {
      const o = { t: w.text.trim(), x0: r1(w.bbox.x0 / scale), x1: r1(w.bbox.x1 / scale) };
      const h = w.bbox.y1 - w.bbox.y0;
      if (h < 0.62 * medH && w.bbox.y1 / scale < base - 0.25 * size && /^[\d*†‡§]+$/.test(o.t)) o.s = 1;
      return o;
    });
    lines.push({
      x0: r1(l.bbox.x0 / scale), x1: r1(l.bbox.x1 / scale), top: r1(base - 0.8 * size), bot: r1(base + 0.2 * size),
      base: r1(base), size: r1(size), f: 'ocr', w: words,
    });
  }
  return lines;
}

function readableOcrLine(l, ws, minConf) {
  const text = ws.map((w) => w.text.trim()).join('');
  if (/^\d{1,4}$/.test(text)) return l.confidence >= 50; // page numbers feed the page-label detection
  if (l.confidence < minConf) return false;
  const alnum = (text.match(/[\p{L}\p{N}]/gu) || []).length;
  return alnum >= 2 && alnum / text.length >= 0.5;
}
