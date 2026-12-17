// Layout analysis: positioned lines -> reading-order blocks (paragraphs, headings, quotes,
// footnotes, captions), with page headers/footers/margins removed, back-matter sections
// (notes, bibliography, index) tagged, printed page numbers detected, and in-text citations
// flagged so the voice can skip them.
//
// Block: { key, k, sec, p0, p1, size, toks: [{ t, b: [[page, x0, top, x1, bot], ...], s?, j?, c?, u?, ve?, keep? }] }
//   k   = 'p' paragraph | 'h' heading | 'q' smaller text (quotes, verse) | 'fn' footnote | 'cap' caption | 'ocr' page awaiting OCR
//   sec = '' | 'notes' | 'refs' | 'index'
//   tok.s = small/superscript (note marker), j = no space before, c = in-text citation, u = URL/DOI, pn = page number
//   in a table of contents,
//   ve = end of a verse line, keep = punctuation to keep when a skipped citation is dropped.

export const SECTION_RES = {
  notes: /^(notes?|endnotes|notes (and|&) references|notes to (the )?(text|chapters?))\.?$/i,
  refs: /^(references?( cited)?|bibliography|select(ed)? bibliography|works cited|literature cited|sources( cited)?|further reading|reference list|works consulted|bibliographical (note|essay))\.?$/i,
  index: /^((general |subject |name )?index( of [a-z ,]+)?|index nominum|index locorum)\.?$/i,
};
const STAMP_RE = /(this content downloaded|downloaded (from|by|on)|all use subject to|jstor\.org\/terms|for personal use only|not for (re)?distribution|terms (and|&) conditions|accessed (on )?\d|ip address|provided by .* library|©\s*\d{4}|copyright\s*©|creative commons|licensed under|https?:\/\/(www\.)?(jstor|muse\.jhu|doi|tandfonline|sciencedirect|springer|wiley|cambridge\.org|academic\.oup))/i;
const PAGENUM_RE = /^[[(\-–—|•·.\s]*(?:page\s*|p\.\s*)?([0-9]{1,4}|[ivxlcdm]{1,7})[\])\-–—|•·.\s]*$/i; // "12", "— 12 —", "[xii]", "Page 12"
const ROMAN_RE = '(?:c{0,3}(?:xc|xl|l?x{0,3})(?:ix|iv|v?i{0,3})|C{0,3}(?:XC|XL|L?X{0,3})(?:IX|IV|V?I{0,3}))'; // well-formed only: not "civil"
// Alone on a line: up to 3 digits (4 are usually a year) or a lower-case roman numeral of 2+ letters (upper-case
// ones head sections: "II").
const LONE_NUM_RE = /^[[(\-–—|•·.\s]*(?:\d{1,3}|(?=[ivxlc]{2})c{0,3}(?:xc|xl|l?x{0,3})(?:ix|iv|v?i{0,3}))[\])\-–—|•·.\s]*$/;
// Short, without the punctuation, years or page ranges of a running sentence or a note.
const headingLike = (t) => t.split(/\s+/).length <= 8 && !/[,;:.]$/.test(t) && !/\(\d{4}\)|\d+\s*[-–]\s*\d+|\d{4}\)/.test(t) &&
  (t.match(/,/g) || []).length <= 3;
const balanced = (t) => (t.match(/\(/g) || []).length === (t.match(/\)/g) || []).length && (t.match(/\[/g) || []).length === (t.match(/]/g) || []).length;
const TOC_NUM_RE = new RegExp(`^\\.*(?:\\d{1,4}|(?=.)${ROMAN_RE})$`);
const HEADNUM_RE = /^[\-–—|•·.\s]*(\d{1,4})[\s|•·.:\-–—]+\S|\S[\s|•·.:\-–—]+(\d{1,4})[\-–—|•·.\s]*$/; // "246 Dickinson's Misery", "Introduction · 3"
const CAPTION_RE = /^(fig(ure)?|table|plate|illus(tration)?|map|chart|graph|ex(ample)?)\.?\s*[\dIVX]+[a-z]?[.:\s]/i;
const KEEP_HYPHEN = /^(self|non|quasi|anti|neo|post|well|ill|half|cross|counter|semi|ex|all|mid|multi|pseudo|proto|socio|meta)$/i;

const lineText = (L) => L.w.map((w, i) => (i && !w.j ? ' ' : '') + w.t).join('');
const normKey = (s) => s.toLowerCase().replace(/\b[ivxlcdm]+\b/g, '').replace(/[^a-zà-ÿ]/g, '');
const pct = (arr, q) => { if (!arr.length) return null; const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(q * s.length))]; };
const r1 = (v) => Math.round(v * 10) / 10;

// dir = 1: smallest x shared (±0.25 em) by ≥ 15 % of values; dir = -1: largest.
function sharedEdge(xs, dir, body) {
  const s = [...xs].sort((a, b) => (a - b) * dir);
  const tol = 0.25 * body, need = Math.max(2, Math.ceil(s.length * 0.15));
  for (const x of s) if (s.filter((v) => Math.abs(v - x) <= tol).length >= need) return x;
  return pct(xs, dir > 0 ? 0.15 : 0.85);
}

export function analyze(pages, { outline = [], pdfLabels = null, pageOffset = null } = {}) {
  pages = [...pages].sort((a, b) => a.n - b.n);
  const textPages = pages.filter((p) => p.lines?.length);

  // ---- 1. document statistics ----
  const sizeHist = new Map(), fontHist = new Map();
  for (const p of textPages) for (const L of p.lines) {
    const c = L.w.reduce((a, w) => a + w.t.length, 0);
    const k = Math.round(L.size * 2) / 2;
    sizeHist.set(k, (sizeHist.get(k) || 0) + c);
  }
  let body = 10, bv = -1;
  for (const [k, v] of sizeHist) if (v > bv) { bv = v; body = k; }
  for (const p of textPages) for (const L of p.lines) if (Math.abs(L.size - body) <= 0.3) fontHist.set(L.f, (fontHist.get(L.f) || 0) + L.w.length);
  let bodyFont = null; bv = -1;
  for (const [k, v] of fontHist) if (v > bv) { bv = v; bodyFont = k; }

  // repeated lines in the top/bottom zones (running heads, journal footers)
  const rep = new Map();
  for (const p of textPages) {
    const seen = new Set();
    for (const L of p.lines) {
      if (!(L.top < p.h * 0.13 || L.bot > p.h * 0.88)) continue;
      const k = normKey(lineText(L));
      if (k.length < 3 || seen.has(k)) continue;
      seen.add(k); rep.set(k, (rep.get(k) || 0) + 1);
    }
  }
  const minRep = pages.length <= 6 ? 2 : 3;

  // ---- 2. per-page classification and reading order ----
  const leadSamples = new Map();
  let prevFnSize = 0;
  for (const p of pages) {
    p.order = [];
    if (!p.lines?.length) continue;
    p.lines.forEach((L, i) => { L.i = i; L.page = p.n; L.k = 'p'; delete L.num; delete L.sec; delete L.col; delete L.lone; for (const w of L.w) delete w.pn; });

    const bodyLines = p.lines.filter((L) => Math.abs(L.size - body) <= 0.15 * body);
    const cx0 = pct(bodyLines.map((L) => L.x0), 0.1) ?? pct(p.lines.map((L) => L.x0), 0.1);
    const cx1 = pct(bodyLines.map((L) => L.x1), 0.9) ?? pct(p.lines.map((L) => L.x1), 0.9);

    const byTop = [...p.lines].sort((a, b) => a.top - b.top);
    for (const L of p.lines) {
      const text = lineText(L).trim();
      const zone = L.top < p.h * 0.13 || L.bot > p.h * 0.88;
      if (STAMP_RE.test(text) && (zone || L.size < body * 0.95)) { L.k = 'hf'; continue; }
      const pn = zone && text.match(PAGENUM_RE);
      if (pn) { L.k = 'hf'; L.num = pn[1]; continue; }
      if (zone && text.length <= 4 && text.replace(/[^A-Za-z0-9]/g, '').length <= 2) { L.k = 'hf'; continue; } // "|", "I", "•"
      // Topmost short line, set apart from the text below: a running head (needed for scanned
      // books, where repetition is only known once many pages have been recognised).
      // A page number at either end ("246 Dickinson's Misery") makes it certain enough with a smaller gap, which also
      // gives the book's page number on scanned pages.
      const hn = L === byTop[0] && text.length < 60 ? text.match(HEADNUM_RE) : null;
      if (L === byTop[0] && byTop.length >= 6 && text.length < 60 && L.size <= body * 1.15 && !/[,;:]$/.test(text) &&
          ((L.top < p.h * 0.09 && byTop[1].top - L.bot > 1.0 * body && !/\.$/.test(text)) ||
           (hn && L.top < p.h * 0.13 && byTop[1].top - L.bot > 0.5 * body))) {
        L.k = 'hf';
        if (hn) L.num = hn[1] || hn[2];
        continue;
      }
      const key = normKey(text);
      if (zone && key.length >= 3 && (rep.get(key) || 0) >= minRep && L.size <= body * 1.1) {
        L.k = 'hf';
        const m = text.match(/^(\d{1,4})\s|\s(\d{1,4})$/);
        if (m) L.num = m[1] || m[2];
        continue;
      }
      if (cx0 != null && (L.x1 < cx0 - 0.8 * body || L.x0 > cx1 + 0.8 * body) && text.length < 40) { L.k = 'margin'; continue; }
      // A number alone on its line is a page number too (contents pages, a scan's stray numbers): never read.
      // Single letters are left alone: they may be a drop capital or the word "I".
      if (LONE_NUM_RE.test(text) && balanced(text)) { L.k = 'hf'; L.lone = !zone; continue; } // not "1999)": the end of a sentence
    }
    // A table of contents: many lines end with a page number; those numbers and their dot leaders are not read.
    // A contents page: page numbers that rise down the page (an index has as many numbers, in no order), at
    // the ends of its lines or on lines of their own. It never starts a section: its "Notes" or "Index" entry is
    // not the notes or the index.
    const byPos = (A, B) => A.top - B.top || A.x0 - B.x0;
    const ends = p.lines.filter((L) => L.k === 'p' && L.w.length >= 2 && TOC_NUM_RE.test(L.w[L.w.length - 1].t)).sort(byPos);
    const lone = p.lines.filter((L) => L.lone).sort(byPos);
    const numOf = (t) => { t = t.replace(/[^\divxlc]/gi, ''); return /^\d+$/.test(t) ? +t : fromRoman(t); };
    const rising = (xs) => xs.length >= 4 && xs.slice(1).filter((x, i) => x >= xs[i]).length >= 0.8 * (xs.length - 1);
    const tocEnds = rising(ends.map((L) => numOf(L.w[L.w.length - 1].t)));
    p.toc = tocEnds || rising(lone.map((L) => numOf(lineText(L))));
    if (tocEnds && ends.length >= 0.3 * p.lines.filter((L) => L.k === 'p').length) {
      for (const L of ends) {
        for (let i = L.w.length - 1; i >= 1; i--) {
          const w = L.w[i];
          if (i === L.w.length - 1 || /^[.·…_\s]{2,}$/.test(w.t)) w.pn = 1; else break;
        }
      }
    }

    const live = p.lines.filter((L) => L.k === 'p');
    p.order = orderLines(live);

    // column boxes: the leftmost / rightmost edge shared by a fair share of the lines
    // (a percentile would be pulled inwards by indented lists and quotations)
    p.cols = {};
    for (const c of [0, 1, 2]) {
      const cl = p.order.filter((L) => L.col === c && Math.abs(L.size - body) <= 0.15 * body);
      const all = p.order.filter((L) => L.col === c);
      const src = cl.length >= 2 ? cl : all;
      if (src.length) p.cols[c] = [sharedEdge(src.map((L) => L.x0), 1, body), sharedEdge(src.map((L) => L.x1), -1, body)];
    }

    // footnotes: trailing smaller lines below the last body-size line of each column
    let pageFn = 0;
    for (const c of [0, 1, 2]) {
      const col = p.order.filter((L) => L.col === c);
      if (!col.length) continue;
      let lastBody = -1;
      col.forEach((L, i) => { if (L.size >= body * 0.93) lastBody = i; });
      const trailing = col.slice(lastBody + 1);
      if (!trailing.length) continue;
      let start = trailing.findIndex((L) => L.size < body * 0.93 && isNoteStart(L));
      if (start > 0 && prevFnSize && trailing.slice(0, start).every((L) => Math.abs(L.size - prevFnSize) < 0.4)) start = 0;
      if (start < 0 && prevFnSize && trailing.every((L) => Math.abs(L.size - prevFnSize) < 0.4) && trailing[0].top > p.h * 0.55) start = 0;
      if (start < 0) continue;
      const fnLines = trailing.slice(start);
      if (fnLines.some((L) => L.size >= body * 0.97)) continue;
      for (const L of fnLines) { L.k = 'fn'; pageFn = L.size; }
    }
    prevFnSize = pageFn;

    // headings, smaller text, captions, section titles
    p.order.forEach((L, i) => {
      if (L.k !== 'p') return;
      const text = lineText(L).trim();
      const prev = p.order[i - 1], next = p.order[i + 1];
      // A section title ("Notes", "Bibliography", "Index") stands alone: nothing else on its
      // baseline (which rules out table-of-contents entries with a page number) and a gap above.
      const alone = !p.lines.some((o) => o !== L && Math.abs(o.base - L.base) < 0.3 * L.size);
      const gapAbove = prev ? L.top - prev.bot : 99;
      for (const [sec, re] of Object.entries(SECTION_RES)) {
        if (re.test(text) && alone && !p.toc && (gapAbove > 0.8 * L.size || i === 0) &&
            (L.size >= body * 1.05 || L.f !== bodyFont || L.x1 - L.x0 < 0.5 * ((p.cols[L.col]?.[1] ?? L.x1) - (p.cols[L.col]?.[0] ?? L.x0)))) { L.sec = sec; L.k = 'h'; }
      }
      if (L.k === 'h') return;
      const ocr = p.src === 'ocr'; // OCR size estimates are noisy: wider margins
      // OCR sometimes overestimates the size of an ordinary line: there, size alone does not make a heading.
      if (L.size >= body * (ocr ? 1.3 : 1.12) && (!ocr || headingLike(text))) { L.k = 'h'; return; }
      if (CAPTION_RE.test(text) && L.size < body * 0.98) { L.k = 'cap'; return; }
      if (prev && prev.k === 'cap' && Math.abs(L.size - prev.size) < 0.3 && L.top - prev.bot < 0.6 * L.size) { L.k = 'cap'; return; }
      if (L.size < body * (ocr ? 0.85 : 0.93)) { L.k = 'q'; return; }
      // body-size heading in a different font, standing alone, short
      if (L.f !== bodyFont && text.length < 80 && !/[.,;]$/.test(text)) {
        const gapAbove = prev ? L.top - prev.bot : 99, gapBelow = next ? next.top - L.bot : 99;
        if (gapAbove > 0.9 * L.size && gapBelow > 0.45 * L.size && L.w.every((w) => !w.s)) L.k = 'h';
      }
    });

    // leading samples
    for (let i = 1; i < p.order.length; i++) {
      const a = p.order[i - 1], b = p.order[i];
      if (a.col !== b.col || Math.abs(a.size - b.size) > 0.2) continue;
      const d = b.base - a.base;
      if (d > 0.8 * a.size && d < 2.6 * a.size) {
        const k = Math.round(a.size * 2) / 2;
        if (!leadSamples.has(k)) leadSamples.set(k, []);
        leadSamples.get(k).push(d);
      }
    }
  }
  // A page that is mostly an indented list or quotation gets its left margin from the other
  // pages on the same side (verso/recto margins are constant in a book).
  for (const parity of [0, 1]) {
    const ps = pages.filter((p) => p.n % 2 === parity && p.cols?.[0] && !p.cols[1]);
    const med = pct(ps.map((p) => p.cols[0][0]), 0.5);
    if (med == null || ps.length < 4) continue;
    for (const p of ps) {
      if (p.cols[0][0] - med > 0.7 * body && p.order.some((L) => Math.abs(L.x0 - med) < 0.4 * body)) p.cols[0][0] = med;
    }
  }
  const leadMed = new Map([...leadSamples].map(([k, v]) => [k, pct(v, 0.5)]));
  const leading = (size) => {
    const k = Math.round(size * 2) / 2;
    if (leadMed.has(k)) return leadMed.get(k);
    let best = null, bd = Infinity;
    for (const [kk, v] of leadMed) if (Math.abs(kk - k) < bd) { bd = Math.abs(kk - k); best = v * (size / kk); }
    return best ?? size * 1.25;
  };

  // ---- 3. printed page labels ----
  const labels = computeLabels(pages, pdfLabels, pageOffset);

  // ---- 4. sections from the outline ----
  const pageSec = new Array(pages.length ? pages[pages.length - 1].n + 1 : 0).fill(null);
  const ol = outline.filter((o) => o.page >= 0);
  ol.forEach((o, i) => {
    const t = o.title.replace(/^[\d.\s]+/, '').trim();
    let sec = null;
    for (const [s, re] of Object.entries(SECTION_RES)) if (re.test(t)) sec = s;
    if (!sec) return;
    let end = pageSec.length;
    for (let j = i + 1; j < ol.length; j++) if (ol[j].level <= o.level && ol[j].page > o.page) { end = ol[j].page; break; }
    for (let pg = o.page; pg < end && pg < pageSec.length; pg++) pageSec[pg] = sec;
  });
  const hasOutlineSecs = pageSec.some(Boolean);

  // ---- 5. blocks ----
  const blocks = [];
  let cur = null, last = null;           // current main-flow block and its last line
  const pending = [];                    // footnote / caption blocks waiting for the paragraph to close
  let sideCur = null, sideLast = null;
  let headSec = '', headSecSize = 0;

  const close = () => {
    if (cur) { finishBlock(cur); if (cur.toks.length) blocks.push(cur); }
    cur = null;
    for (const b of pending) { finishBlock(b); if (b.toks.length) blocks.push(b); }
    pending.length = 0;
  };
  const colBox = (L) => pages.find((p) => p.n === L.page)?.cols?.[L.col] || [L.x0, L.x1];

  for (const p of pages) {
    if (p.src === 'pending') {
      close(); last = null; sideCur = null;
      blocks.push({ key: `${p.n}.ocr`, k: 'ocr', sec: pageSec[p.n] || '', p0: p.n, p1: p.n, size: body, toks: [] });
      continue;
    }
    sideCur = null; sideLast = null;
    for (const L of p.order || []) {
      if (L.k === 'fn' || L.k === 'cap') {
        let newSide = !sideCur || L.k !== sideCur.k;
        if (!newSide && L.k === 'fn') newSide = isNoteStart(L);
        if (!newSide && L.k === 'cap') newSide = !!sideLast && L.base - sideLast.base > leading(L.size) * 1.6;
        if (newSide) {
          sideCur = newBlock(L, L.k, pageSec[p.n] || headSec);
          pending.push(sideCur);
        }
        appendLine(sideCur, L, colBox(L));
        sideLast = L;
        if (!cur) { for (const b of pending) { finishBlock(b); if (b.toks.length) blocks.push(b); } pending.length = 0; sideCur = null; }
        continue;
      }
      const text = lineText(L).trim();
      if (L.k === 'h') {
        const isSec = L.sec || (!p.toc && Object.entries(SECTION_RES).find(([, re]) => re.test(text))?.[0]);
        if (isSec && !hasOutlineSecs) { headSec = isSec; headSecSize = L.size; }
        // Notes, bibliography and index end at the next real heading (a new chapter), not at a line of a note
        // that merely looks large.
        else if (!isSec && headSec && L.size >= headSecSize * 0.98 && L.size >= body * 1.12 && headingLike(text)) { headSec = ''; }
      }
      const sec = hasOutlineSecs ? (pageSec[p.n] || '') : headSec;
      if (startsNew(last, L, colBox, leading, cur) || !cur || cur.k !== L.k || cur.sec !== sec) {
        close();
        cur = newBlock(L, L.k, sec);
      }
      appendLine(cur, L, colBox(L));
      last = L;
    }
  }
  close();

  // ---- 6. artifact repairs, citations ----
  const ligSplit = countLigatureSplits(blocks) >= 5;
  for (const b of blocks) {
    repairTokens(b.toks, ligSplit);
    markCitations(b.toks);
  }

  // ---- 7. chapters (for "time left in chapter") ----
  const chapters = computeChapters(blocks, outline, body);

  return { blocks, labels, chapters, stats: { body, bodyFont, pages: pages.length, ligSplit, leading: Object.fromEntries(leadMed) } };
}

function newBlock(L, k, sec) {
  return { key: `${L.page}.${L.i}`, k, sec: sec || '', p0: L.page, p1: L.page, size: L.size, toks: [], _lines: [] };
}

function finishBlock(b) {
  // Verse: a line that stops well short of the margin but is not the block's last line is a
  // poem line; mark its end so the voice pauses there.
  if ((b.k === 'q' || b.k === 'p') && b._lines.length > 1) {
    b._lines.slice(0, -1).forEach((x) => { if (x.short && x.lastTok != null && b.toks[x.lastTok]) b.toks[x.lastTok].ve = 1; });
  }
  delete b._lines;
}

function isNoteStart(L) {
  const w0 = L.w[0];
  if (!w0) return false;
  if (w0.s && /^[\d*†‡§¶a-z]{1,3}\.?$/.test(w0.t)) return true;
  return /^(\d{1,3}|[*†‡§¶]+)[.)]?$/.test(w0.t) && L.w.length > 1;
}

function startsNew(prev, L, colBox, leading, cur) {
  if (!prev) return true;
  if (L.k !== prev.k) return true;
  if (L.sec) return true;
  const sameCol = prev.page === L.page && prev.col === L.col;
  const [cx0, cx1] = colBox(L);
  const lead = leading(L.size);
  if (sameCol) {
    const dy = L.base - prev.base;
    if (dy < -0.5 * L.size) return true;
    if (dy > lead * 1.5 + 0.1 * L.size) return true;
  }
  if (L.k === 'h') return Math.abs(L.size - prev.size) > 0.12 * L.size;
  const prevT = lineText(prev).trim();
  const prevShort = prev.x1 < colBox(prev)[1] - 2.5 * prev.size;
  const prevEnds = /[.!?:;"”’)\]]$/.test(prevT);
  if (L.k === 'p') {
    // Compare the indent (relative to the column) with the block's continuation lines: a first-line
    // indent or a hanging (outdented) list item both start a new paragraph. A block's second line
    // may differ from its first either way.
    const ls = cur?._lines || [];
    if (ls.length >= 2 && Math.abs((L.x0 - cx0) - ls[ls.length - 1].rel) > 0.7 * L.size) return true;
    if (prevShort && prevEnds) return true;
    return false;
  }
  return false; // q blocks continue until a vertical gap or a change of kind
}

function appendLine(b, L, [cx0, cx1]) {
  const toks = b.toks;
  b.p1 = L.page;
  const start = toks.length;
  L.w.forEach((w, i) => {
    // drop control and private-use characters (ornament fonts, broken glyph maps)
    const t = w.t.normalize('NFKC').replace(/[\u0000-\u001F\u007F-\u009F­-�]/g, '').replace(/ /g, ' ');
    if (!t.trim()) return;
    const box = [L.page, r1(w.x0), r1(L.top), r1(w.x1), r1(L.bot)];
    if (i === 0 && toks.length) {
      const pt = toks[toks.length - 1];
      if (/[A-Za-zÀ-ÿ][-‐]$/.test(pt.t) && /^[a-zà-ÿ]/.test(t) && !w.s && !pt.s) {
        const stem = pt.t.slice(0, -1);
        const lastPart = stem.split(/[-‐]/).pop();
        pt.t = KEEP_HYPHEN.test(lastPart) ? pt.t + t : stem + t;
        pt.b.push(box);
        return;
      }
    }
    const tok = { t, b: [box] };
    if (w.s) tok.s = 1;
    if (w.pn) tok.pn = 1;
    if (w.j && i > 0) tok.j = 1;
    toks.push(tok);
  });
  b._lines.push({ short: L.x1 < cx1 - 3 * L.size, lastTok: toks.length > start ? toks.length - 1 : null, rel: L.x0 - cx0 });
}

// ---- token repairs ----
const SYLLABLE_SPLITS = /\b(?:par tic u lar|pop u lar|pro cess|pa ram e ter|pa ri s|phi los o ph|eu rope|de pen dent|pre sent|sin gu lar|reg u lar|in de pen dent|ac cu rate)/gi;
const HYPHEN_SPACE = /\b[A-Za-zÀ-ÿ]+- (?!(?:and|or|to|as|through|nor)\b)[a-zà-ÿ]+/g;
const LIGATURE_SPLIT = /\b[A-Za-zÀ-ÿ]*(?:fi|fl|ffi|ffl) +[a-zà-ÿ]+/g;

function countLigatureSplits(blocks) {
  let n = 0;
  for (const b of blocks) for (let i = 0; i + 1 < b.toks.length; i++) {
    if (/^(fi|fl|ffi|ffl)$/i.test(b.toks[i].t) && /^[a-z]/.test(b.toks[i + 1].t)) n++;
    if (n >= 5) return n;
  }
  return n;
}

function tokenString(toks) {
  let s = '';
  const starts = [];
  toks.forEach((t, i) => { if (i) s += ' '; starts.push(s.length); s += t.t; });
  return { s, starts };
}
function tokenAt(starts, off) {
  let lo = 0, hi = starts.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= off) lo = mid; else hi = mid - 1; }
  return lo;
}
function mergeByRegex(toks, re) {
  const { s, starts } = tokenString(toks);
  const merges = [];
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(s))) {
    const a = tokenAt(starts, m.index), b = tokenAt(starts, m.index + m[0].length - 1);
    if (b > a && !toks.slice(a, b + 1).some((t) => t.s)) merges.push([a, b]);
  }
  for (const [a, b] of merges.reverse()) {
    const t = toks[a];
    for (let i = a + 1; i <= b; i++) { t.t += toks[i].t; t.b.push(...toks[i].b); }
    toks.splice(a + 1, b - a);
  }
}

function repairTokens(toks, ligSplit) {
  if (!toks.length) return;
  if (ligSplit) mergeByRegex(toks, LIGATURE_SPLIT);
  mergeByRegex(toks, SYLLABLE_SPLITS);
  mergeByRegex(toks, HYPHEN_SPACE);
  // "Dürer,Rhenanus,and" / "in1528and" -> separate words (PDF used kerning instead of spaces)
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.s || /^(https?:|www\.|doi)/i.test(t.t)) continue;
    const m = t.t.match(/^(.*?[a-zà-ÿ)][,;])([A-Za-zÀ-ÿ(‘“].*)$/) ||
      t.t.match(/^([a-z]{2,})((?:1[0-9]|20)\d\d\D*)$/) ||
      t.t.match(/^(\(?(?:1[0-9]|20)\d\d)([a-z]{3,}.*)$/);
    if (!m || m[2].length < 2) continue;
    const [pg, x0, y0, x1, y1] = t.b[t.b.length - 1];
    const cut = x0 + (x1 - x0) * (m[1].length / t.t.length);
    const second = { t: m[2], b: [[pg, r1(cut), y0, x1, y1]] };
    t.t = m[1];
    t.b[t.b.length - 1] = [pg, x0, y0, r1(cut), y1];
    toks.splice(i + 1, 0, second);
  }
}

// ---- citations ----
const LOCU = '[\\dIVXLCDivxlcd]+(?:[.:][\\dIVXLCDivxlcd]+)*';
const LOC = `(?:(?:pp?|ll?|nn?|fols?|sig|ch|chap|vol|bk|pt|sec|par)\\.?\\s*)?${LOCU}(?:\\s*[-–]\\s*${LOCU})?(?:\\s*,\\s*(?:nn?\\.\\s*)?${LOCU}(?:\\s*[-–]\\s*${LOCU})?)*(?:\\s*nn?\\.\\s*\\d+)?`;
const NAME = "(?:[A-ZÀ-Þ][A-Za-zÀ-ÿ'’\\-]+|de|van|von|der|du|la|le|di|da)";
const YEAR = '(?:1[4-9]\\d\\d|20\\d\\d)[a-z]?(?:\\s*\\[(?:1[4-9]|20)\\d\\d\\])?|n\\.\\s?d\\.|forthcoming|in press';
const CITE_PARTS = [
  new RegExp(`^(?:${NAME}(?:\\s+${NAME})*(?:\\s+et\\s+al\\.?)?(?:,?\\s+(?:and|&)\\s+${NAME}(?:\\s+${NAME})*)?,?\\s+)?(?:${YEAR})(?:\\s*[,:]\\s*${LOC})?$`),
  new RegExp(`^${LOC}$`),
  new RegExp(`^[A-ZÀ-Þ][A-Za-z]{0,7}\\.?(?:\\s+[A-ZÀ-Þ][A-Za-z]{0,7}\\.?)?\\s+${LOC}$`),
  new RegExp(`^${NAME}(?:\\s+${NAME})*,\\s+(?:[A-ZÀ-Þ][\\w'’\\-]*\\s*){1,5},\\s*${LOC}$`),
];
const CITE_PREFIX = /^(?:see(?: also)?|cf\.|e\.g\.,?|compare|quoted in|qtd\.? in|as cited in|also)\s+/i;
// Asides that interrupt the sentence without adding to it when heard: "(emphasis mine)", "(sic)", "(see chapter 3)".
const EDITORIAL = /^(?:(?:emphasis|italics)(?: (?:mine|added|in (?:the )?original|original))?|(?:my|our|original|added) (?:emphasis|italics)|sic|my translation|translation (?:mine|modified|altered)|trans\. (?:mine|modified)|my trans\.)$/i;
const XREF = new RegExp(`^(?:(?:see|cf\\.)(?:\\s+also)?\\s+)?(?:(?:above|below)(?:,?\\s+.{0,40})?|(?:the\\s+)?(?:introduction|conclusion|appendix(?:\\s+[A-Z\\d]+)?)|(?:fig(?:ure)?s?|plates?|tables?|ill(?:ustration)?s?|chapters?|chaps?|ch|notes?|nn?|sections?|sects?|secs?|§§?|parts?|pt|examples?|ex)\\.?\\s*${LOC})$`, 'i');
const EDIT_TAIL = /,\s*((?:emphasis|italics)[^,;]*|(?:my|original) (?:emphasis|italics)|sic|my translation|translation (?:mine|modified|altered))$/i;
const BARE_YEAR = /^(?:1[0-9]|20)\d\d$/;

// Returns 'strong' (author/year/work + locator), 'weak' (bare page or line numbers) or false.
function isCitation(inner) {
  const s = inner.trim().replace(CITE_PREFIX, '');
  if (!s || s.length > 160) return false;
  if (BARE_YEAR.test(s)) return false;           // "(1514)" is a date, not a citation
  if (/^[ivx]{1,4}$/.test(s) || /^[a-h]$/.test(s)) return false; // list enumerators (i), (ii), (a)
  const parts = s.split(/\s*;\s*/).map((p) => p.replace(EDIT_TAIL, '').replace(CITE_PREFIX, ''));
  if (parts.length === 1 && /^(?:1[0-9]|20)\d\d\s*[-–]\s*(?:(?:1[0-9]|20)?\d\d)$/.test(parts[0])) return false; // "(2002–2008)"
  let weak = true;
  for (const p of parts) {
    if (!p) return false;
    if (EDITORIAL.test(p) || XREF.test(p)) { weak = false; continue; }
    const hit = CITE_PARTS.findIndex((re) => re.test(p));
    if (hit < 0) return false;
    // A bare locator is a page reference for sure when it says so ("p. 45"), spans pages ("45–47", "2:412")
    // or is above 9; "(1)", "(2)" may number a list, so those are judged by their place in the sentence.
    if (hit !== 1 || !/^\d$/.test(p)) weak = false;
  }
  return weak ? 'weak' : 'strong';
}

function markCitations(toks) {
  if (!toks.length) return;
  const { s, starts } = tokenString(toks);
  const spans = [];
  // parentheses (innermost and top-level)
  const stack = [];
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '(') stack.push(i);
    else if (ch === ')' && stack.length) {
      const a = stack.pop();
      const kind = isCitation(s.slice(a + 1, i));
      if (!kind) continue;
      if (kind === 'weak') {
        // "(28)" counts as a page reference only after a quotation or before punctuation / a note
        // number / the end of the paragraph, so a numbered list "(1) first ... (2) second" is still read.
        const before = s.slice(0, a).trimEnd().slice(-1);
        let after = s.slice(i + 1).trimStart().slice(0, 1);
        let nt = tokenAt(starts, i) + 1;
        if (starts[nt - 1] + toks[nt - 1].t.length > i + 1) after = s[i + 1] || ''; // ")" inside a token: "23)."
        else { while (nt < toks.length && toks[nt].s) nt++; after = nt < toks.length ? toks[nt].t[0] : ''; }
        if (!(/["'”’.]/.test(before) || after === '' || /[.,;:)]/.test(after))) continue;
      }
      spans.push([a, i + 1]);
    }
  }
  // numeric brackets [12], [3, 5–7]
  for (const m of s.matchAll(/\[\s*\d{1,3}(?:\s*[-–,]\s*\d{1,3})*\s*\]/g)) spans.push([m.index, m.index + m[0].length]);
  for (const [a, e] of spans) {
    const ta = tokenAt(starts, a), tb = tokenAt(starts, e - 1);
    for (let i = ta; i <= tb; i++) {
      const t = toks[i];
      const ts = starts[i], te = ts + t.t.length;
      if (ts >= a && te <= e) { t.c = 1; continue; }
      if (i === ta && ts < a && te <= e && /^[[“‘"']+$/.test(t.t.slice(0, a - ts))) { t.c = 1; continue; } // "[(WA"
      if (i === tb && ts >= a && te > e) {           // "23)." keep the trailing punctuation
        const rest = t.t.slice(e - ts);
        if (/^[.,;:!?]+["'”’]?$/.test(rest)) { t.c = 1; t.keep = rest; }
      }
    }
  }
  for (const t of toks) if (/^[(<]?(https?:\/\/|www\.|doi:|10\.\d{4,9}\/)/i.test(t.t)) t.u = 1;
}

// ---- page labels ----
const ROMAN = { i: 1, v: 5, x: 10, l: 50, c: 100, d: 500, m: 1000 };
function fromRoman(s) {
  s = s.toLowerCase(); let n = 0;
  for (let i = 0; i < s.length; i++) { const v = ROMAN[s[i]], w = ROMAN[s[i + 1]] || 0; n += v < w ? -v : v; }
  return n;
}
function toRoman(n) {
  const t = [[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']];
  let s = ''; for (const [v, r] of t) while (n >= v) { s += r; n -= v; } return s;
}

function computeLabels(pages, pdfLabels, pageOffset) {
  const N = pages.length ? pages[pages.length - 1].n + 1 : 0;
  const labels = new Array(N).fill(null).map((_, i) => String(i + 1));
  if (pageOffset != null && pageOffset !== '' && Number.isFinite(+pageOffset)) {
    for (let i = 0; i < N; i++) labels[i] = String(i + 1 + +pageOffset);
    return { list: labels, source: 'manual' };
  }
  if (pdfLabels && pdfLabels.length === N && pdfLabels.some((l, i) => l !== String(i + 1))) {
    return { list: pdfLabels.map((l, i) => l || String(i + 1)), source: 'pdf' };
  }
  const arab = new Array(N).fill(null);
  const rom = new Array(N).fill(null);
  for (const p of pages) for (const L of p.lines || []) {
    if (L.k !== 'hf' || !L.num) continue;
    if (/^\d+$/.test(L.num)) arab[p.n] = +L.num;
    else if (/^[ivxlcdm]+$/i.test(L.num)) rom[p.n] = fromRoman(L.num);
  }
  // drop detections inconsistent with both neighbours
  const det = [];
  for (let i = 0; i < N; i++) if (arab[i] != null) det.push(i);
  for (let k = 0; k < det.length; k++) {
    const i = det[k];
    const okPrev = k > 0 && arab[i] - arab[det[k - 1]] === i - det[k - 1];
    const okNext = k < det.length - 1 && arab[det[k + 1]] - arab[i] === det[k + 1] - i;
    if (!okPrev && !okNext && det.length > 2) arab[i] = null;
  }
  const good = [];
  for (let i = 0; i < N; i++) if (arab[i] != null) good.push(i);
  if (good.length < Math.max(2, N * 0.1)) return { list: labels, source: 'pdf-index' };
  const firstArabic = good[0];
  let gi = 0;
  for (let i = 0; i < N; i++) {
    while (gi < good.length - 1 && good[gi + 1] <= i) gi++;
    const j = good[gi], k = good[gi + 1];
    let v = null;
    if (arab[i] != null) v = arab[i];
    else if (j <= i && k != null && arab[k] - arab[j] === k - j) v = arab[j] + (i - j);
    else if (j <= i && i - j <= 4) v = arab[j] + (i - j);
    else if (j > i && j - i <= 4 && arab[j] - (j - i) > 0) v = arab[j] - (j - i);
    if (v != null) labels[i] = String(v);
    else if (i < firstArabic) {
      // front matter: roman numerals if any were detected
      const rj = rom.findIndex((x, idx) => x != null && idx >= i);
      if (rj >= 0 && rj < firstArabic && rom[rj] - (rj - i) > 0) labels[i] = toRoman(rom[rj] - (rj - i));
      else labels[i] = `[PDF ${i + 1}]`;
    } else labels[i] = `[PDF ${i + 1}]`;
  }
  return { list: labels, source: 'detected' };
}

function computeChapters(blocks, outline, body) {
  const firstBlockAt = (page) => { const i = blocks.findIndex((b) => b.p0 >= page); return i; };
  let starts = [];
  const ol = outline.filter((o) => o.page >= 0);
  if (ol.length >= 2) {
    const lvl0 = ol.filter((o) => o.level === 0);
    const use = lvl0.length >= 3 ? lvl0 : ol.filter((o) => o.level <= 1);
    starts = use.map((o) => ({ title: o.title, bi: firstBlockAt(o.page) })).filter((s) => s.bi >= 0);
  } else {
    blocks.forEach((b, i) => { if (b.k === 'h' && b.size >= body * 1.3) starts.push({ title: b.toks.map((t) => t.t).join(' ').slice(0, 80), bi: i }); });
  }
  const seen = new Set();
  return starts.filter((s) => (seen.has(s.bi) ? false : seen.add(s.bi))).sort((a, b) => a.bi - b.bi);
}

// Reading order of a page's lines, with two-column detection. Sets L.col (0 = full width, 1 = left, 2 = right).
function orderLines(ls) {
  const sortY = (a, b) => (Math.abs(a.base - b.base) < 0.3 * Math.min(a.size, b.size) ? a.x0 - b.x0 : a.base - b.base);
  if (!ls.length) return [];
  const xs0 = Math.min(...ls.map((L) => L.x0)), xs1 = Math.max(...ls.map((L) => L.x1));
  const cw = xs1 - xs0;
  let gutter = null;
  if (ls.length >= 10 && cw > 0) {
    let best = null;
    for (let x = xs0 + 0.3 * cw; x <= xs0 + 0.7 * cw; x += 2) {
      let cross = 0, left = 0, right = 0;
      for (const L of ls) { if (L.x0 < x - 1 && L.x1 > x + 1) cross++; else if (L.x1 <= x + 1) left++; else right++; }
      if (left >= 4 && right >= 4 && cross <= 0.2 * ls.length && (!best || cross < best.cross || (cross === best.cross && Math.abs(left - right) < Math.abs(best.left - best.right)))) best = { x, cross, left, right };
    }
    if (best && best.left >= 0.2 * ls.length && best.right >= 0.2 * ls.length) gutter = best.x;
  }
  if (gutter == null) { ls.forEach((L) => { L.col = 0; }); return [...ls].sort(sortY); }
  const span = [], left = [], right = [];
  for (const L of ls) (L.x0 < gutter - 1 && L.x1 > gutter + 1 ? span : L.x1 <= gutter + 1 ? left : right).push(L);
  span.sort(sortY);
  const out = [];
  let yPrev = -Infinity;
  const emit = (yTo) => {
    const inSeg = (L) => L.base > yPrev && L.base <= yTo;
    for (const L of left.filter(inSeg).sort(sortY)) { L.col = 1; out.push(L); }
    for (const L of right.filter(inSeg).sort(sortY)) { L.col = 2; out.push(L); }
  };
  for (const S of span) { emit(S.base); S.col = 0; out.push(S); yPrev = S.base; }
  emit(Infinity);
  return out;
}

export { lineText };
