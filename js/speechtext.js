// Turns blocks into speakable units (sentences, long ones split at punctuation),
// applying the user's skip settings and expanding scholarly abbreviations.

const MARKER_RE = /^[\d,*†‡§¶a-z–\-]{1,6}\.?$/;

export function blockReadable(b, st) {
  if (b.k === 'ocr') return true;
  if (!b.toks.length) return false;
  if (b.k === 'fn' && st.skipNotes) return false;
  if (b.k === 'cap' && st.skipCaptions) return false;
  if (b.sec && st.skipBack) return false;
  return b.toks.some((t) => !tokSkipped(t, st));
}

export function tokSkipped(t, st) {
  if (t.u || t.pn) return true; // URLs, page numbers in a table of contents
  if (t.s && st.skipMarkers && MARKER_RE.test(t.t)) return true;
  if (t.c && st.skipCites) return true;
  return false;
}

// ---- abbreviations ----
const ALWAYS = {
  'e.g.': 'for example', 'e.g.,': 'for example,', 'i.e.': 'that is', 'i.e.,': 'that is,', 'cf.': 'compare', 'viz.': 'namely',
  'etc.': 'etcetera', 'et al.': 'et al', 'al.': 'al', 'ibid.': 'ibid', 'vs.': 'versus', 'esp.': 'especially', '&': 'and',
  '§': 'section', '§§': 'sections', '¶': 'paragraph', 'trans.': 'translated', 'repr.': 'reprinted', 'rev.': 'revised',
};
const BEFORE_NUMBER = {
  'p.': 'page', 'pp.': 'pages', 'l.': 'line', 'll.': 'lines', 'ch.': 'chapter', 'chap.': 'chapter', 'chs.': 'chapters',
  'vol.': 'volume', 'vols.': 'volumes', 'no.': 'number', 'nos.': 'numbers', 'fig.': 'figure', 'figs.': 'figures',
  'c.': 'circa', 'ca.': 'circa', 'n.': 'note', 'nn.': 'notes', 'fol.': 'folio', 'fols.': 'folios', 'bk.': 'book', 'pt.': 'part',
  'sect.': 'section', 'sec.': 'section', 'ed.': 'edition', 'col.': 'column', 'v.': 'verse', 'vv.': 'verses',
};
const PUNCT = /^([("'“‘[]*)(.*?)([)"'”’\],;:!?]*)$/;

export function sayToken(tok, next) {
  let t = tok.t;
  if (t === '. . .' || t === '...' || t === '…') return '…';
  const m = t.match(PUNCT);
  if (!m) return t;
  const [, pre, core, post] = m;
  const low = core.toLowerCase();
  if (ALWAYS[low] != null) return pre + ALWAYS[low] + post;
  if (BEFORE_NUMBER[low] != null && next && /^[(\[]?[\dIVXLCivxlc]/.test(next.t)) return pre + BEFORE_NUMBER[low] + post;
  return t;
}

// ---- sentences ----
const NOBREAK = /^(?:[A-Z]\.|(?:[A-Za-z]\.){2,}|e\.g\.|i\.e\.|cf\.|vs\.|viz\.|al\.|ed\.|eds\.|trans\.|p\.|pp\.|ch\.|chap\.|vol\.|vols\.|no\.|nos\.|fig\.|figs\.|c\.|ca\.|ibid\.|op\.|cit\.|Mr\.|Mrs\.|Ms\.|Dr\.|St\.|Ste\.|Prof\.|Rev\.|Fr\.|Jr\.|Sr\.|ll\.|l\.|n\.|nn\.|esp\.|repr\.|rev\.|ser\.|sect\.|bk\.|pt\.|ms\.|mss\.|fol\.|ff\.|Ps\.|Gen\.|Exod\.|Matt\.|Cor\.|Rom\.|Heb\.|Rev\.|Isa\.|Jer\.|Lev\.|Deut\.|v\.|vv\.|cap\.|lib\.)$/;
const ENDS = /[.!?…]["'”’)\]]*$/;
const STARTS = /^["'“‘([]*[A-Z0-9À-Þ]/;
const MAX_WORDS = 48;

export function splitUnits(toks) {
  const bounds = [];
  let start = 0;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i].t;
    if (!ENDS.test(t)) continue;
    const core = t.replace(/^[("'“‘[]+/, '').replace(/["'”’)\]]+$/, '');
    if (NOBREAK.test(core)) continue;
    let j = i + 1;
    while (j < toks.length && toks[j].s) j++;
    if (j >= toks.length) break;
    if (!STARTS.test(toks[j].t)) continue;
    bounds.push([start, j]);
    start = j;
    i = j - 1;
  }
  if (start < toks.length) bounds.push([start, toks.length]);
  const out = [];
  for (const [a, b] of bounds) chunk(toks, a, b, out);
  return out;
}

function chunk(toks, a, b, out) {
  if (b - a <= MAX_WORDS) { out.push([a, b]); return; }
  const lo = a + Math.floor((b - a) * 0.3), hi = a + Math.floor((b - a) * 0.7);
  const mid = (a + b) / 2;
  let best = -1, bestScore = Infinity;
  for (let i = lo; i <= hi; i++) {
    const t = toks[i].t;
    let w = 0;
    if (/[;:]["'”’)]*$/.test(t)) w = 1; else if (/[—–]$|^[—–]$/.test(t)) w = 2; else if (/,["'”’)]*$/.test(t)) w = 3; else continue;
    const score = w * 1000 + Math.abs(i - mid);
    if (score < bestScore) { bestScore = score; best = i; }
  }
  const cut = best >= 0 ? best + 1 : a + MAX_WORDS;
  chunk(toks, a, cut, out);
  chunk(toks, cut, b, out);
}

// Spoken text for tokens [a, b): { text, map } where map = [charStart0, tok0, charStart1, tok1, ...]
export function unitText(toks, a, b, st) {
  let text = '';
  const map = [];
  for (let i = a; i < b; i++) {
    const tok = toks[i];
    if (tokSkipped(tok, st)) {
      if (tok.keep && text && !/[.,;:!?]$/.test(text)) text += tok.keep;
      continue;
    }
    let s = sayToken(tok, toks[i + 1]);
    if (tok.ve && !/[.,;:!?—–\-]["'”’)]*$/.test(s)) s += ',';
    if (text && !tok.j) text += ' ';
    map.push(text.length, i);
    text += s;
  }
  return { text, map };
}

export function tokAtChar(map, ch) {
  let lo = 0, hi = map.length / 2 - 1;
  if (hi < 0) return -1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (map[mid * 2] <= ch) lo = mid; else hi = mid - 1; }
  return map[lo * 2 + 1];
}

// Fast spoken length of a block (for time estimates), honouring skip settings.
export function blockChars(b, st) {
  if (b.k === 'ocr') return 1800;
  if (!blockReadable(b, st)) return 0;
  let n = 0;
  for (const t of b.toks) if (!tokSkipped(t, st)) n += t.t.length + 1;
  return n;
}

// Weights for estimating where in a clip a word falls (longer words and pauses take longer).
export function charWeights(text, map) {
  const n = map.length / 2;
  const w = new Array(n);
  let total = 0;
  for (let k = 0; k < n; k++) {
    const s = map[k * 2], e = k + 1 < n ? map[(k + 1) * 2] : text.length;
    const word = text.slice(s, e);
    let v = word.trim().length + 1.5;
    if (/[,;:—–]["'”’)]*\s*$/.test(word)) v += 4;
    if (/[.!?…]["'”’)]*\s*$/.test(word)) v += 7;
    w[k] = v; total += v;
  }
  return { w, total };
}
