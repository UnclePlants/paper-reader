// Bibliographic reference: extraction from the PDF, online lookup, citation formatting, export.

const DOI_RE = /\b(10\.\d{4,9}\/[^\s"<>,;]+[^\s"<>,;.)\]])/i;
const ISBN_RE = /\bISBN(?:-1[03])?[:\s]*((?:97[89][\s-]?)?(?:\d[\s-]?){9}[\dXx])\b/;

export function emptyRef() {
  return { type: 'book', authors: [], editors: [], year: '', title: '', container: '', volume: '', issue: '', pages: '', publisher: '', place: '', doi: '', isbn: '', pageOffset: '' };
}

function parseNames(s) {
  if (!s) return [];
  s = s.replace(/\s+/g, ' ').trim();
  const parts = s.includes(';') ? s.split(/\s*;\s*/) : s.split(/\s*(?:,\s*and\s+|\s+and\s+|\s*&\s*)\s*/);
  const out = [];
  for (let p of parts) {
    p = p.trim();
    if (!p) continue;
    if (p.includes(',')) { const [family, given] = p.split(/\s*,\s*/, 2); out.push({ family, given: given || '' }); }
    else { const w = p.split(' '); out.push({ family: w.pop(), given: w.join(' ') }); }
  }
  return out;
}
export const namesToString = (arr) => (arr || []).map((a) => (a.given ? `${a.family}, ${a.given}` : a.family)).join('; ');
export const stringToNames = parseNames;

// Reference guessed from PDF metadata and the text of the first pages.
export function guessRef(info, firstText, fileName) {
  const r = emptyRef();
  const kw = `${info.Keywords || ''} ${info.Subject || ''}`;
  r.title = (info.Title || '').trim();
  r.authors = parseNames(info.Author || '');
  const kv = (k) => { const m = kw.match(new RegExp(k + '\\s*:\\s*([^,]+)', 'i')); return m ? m[1].trim() : ''; };
  r.publisher = kv('Publisher') || ((info.Subject || '').match(/[^,]*(University Press|Press|Publishing|Publishers|Verlag)[^,]*/i)?.[0] || '').trim();
  r.year = (kv('Published').match(/\d{4}/) || [''])[0];
  r.doi = (kv('DOI') || (kw.match(DOI_RE) || [])[1] || (firstText.match(DOI_RE) || [])[1] || '').replace(/[.)]$/, '');
  const isbn = (kw.match(ISBN_RE) || firstText.match(ISBN_RE) || [])[1];
  if (isbn) r.isbn = isbn.replace(/[\s-]/g, '');
  if (!r.year) {
    const y = firstText.match(/(?:©|copyright|first published(?: in)?)\s*(?:by\s+[^\d]{0,40})?((?:19|20)\d\d)/i);
    if (y) r.year = y[1];
  }
  if (!r.publisher) {
    const m = firstText.match(/(?:^|\n)\s*([A-Z][A-Za-z&.' ]{2,60}(?:University Press|Press|Publishing|Publishers|Books))\s*(?:\n|$)/);
    if (m) r.publisher = m[1].trim();
  }
  const cityRe = /(Cambridge, (?:Massachusetts|MA|Mass\.)|Baltimore|Oxford|New York|London|Chicago|Princeton|New Haven|Ithaca|Stanford|Berkeley|Durham|Minneapolis|Toronto|Edinburgh|Manchester|Philadelphia|Cambridge|Paris|Berlin)/;
  const place = firstText.match(cityRe);
  if (place) r.place = place[1].replace(/, (?:Massachusetts|Mass\.)/, ', MA');
  if (r.doi && /journal|article/i.test(kw)) r.type = 'article';
  if (!r.title) r.title = fileName.replace(/\.pdf$/i, '').replace(/[_]+/g, ' ');
  return r;
}

// ---- online lookup ----
async function getJSON(url) {
  const res = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`${res.status}`);
  return res.json();
}

function fromCrossref(m) {
  const r = emptyRef();
  r.type = m.type === 'journal-article' ? 'article' : m.type === 'book-chapter' ? 'chapter' : 'book';
  r.title = [m.title?.[0], m.subtitle?.[0]].filter(Boolean).join(': ');
  r.authors = (m.author || []).map((a) => ({ family: a.family || a.name || '', given: a.given || '' }));
  r.editors = (m.editor || []).map((a) => ({ family: a.family || a.name || '', given: a.given || '' }));
  r.container = m['container-title']?.[0] || '';
  r.volume = m.volume || ''; r.issue = m.issue || ''; r.pages = (m.page || '').replace('-', '–');
  r.publisher = m.publisher || ''; r.place = m['publisher-location'] || '';
  // the print date is the one to cite; "issued" is often the later online-edition date
  const dp = (m['published-print'] || m.issued || m.published)?.['date-parts']?.[0];
  r.year = dp?.[0] ? String(dp[0]) : '';
  r.doi = m.DOI || '';
  r.isbn = (m.ISBN || [])[0]?.replace(/-/g, '') || '';
  return r;
}

export async function lookupDoi(doi) {
  const j = await getJSON('https://api.crossref.org/works/' + encodeURIComponent(doi));
  return fromCrossref(j.message);
}

export async function lookupIsbn(isbn) {
  const j = await getJSON(`https://openlibrary.org/api/books?bibkeys=ISBN:${isbn}&format=json&jscmd=data`);
  const b = j[`ISBN:${isbn}`];
  if (!b) throw new Error('not found');
  const r = emptyRef();
  r.type = 'book';
  r.title = [b.title, b.subtitle].filter(Boolean).join(': ');
  r.authors = (b.authors || []).map((a) => parseNames(a.name)[0]).filter(Boolean);
  r.publisher = b.publishers?.[0]?.name || '';
  r.place = b.publish_places?.[0]?.name || '';
  r.year = (b.publish_date || '').match(/\d{4}/)?.[0] || '';
  r.isbn = isbn;
  return r;
}

export async function searchTitle(title, author) {
  const q = encodeURIComponent(`${title} ${author || ''}`.trim());
  const j = await getJSON(`https://api.crossref.org/works?query.bibliographic=${q}&rows=5&select=DOI,title,subtitle,author,editor,container-title,volume,issue,page,publisher,publisher-location,issued,type,ISBN`);
  return (j.message.items || []).map(fromCrossref);
}

// Merge looked-up data over guessed data, keeping user-entered page offset.
export function mergeRef(base, found) {
  const out = { ...base };
  for (const k of Object.keys(found)) {
    const v = found[k];
    if (k === 'pageOffset') continue;
    // keep a fuller title ("Title: Subtitle") when the lookup only has the main title
    if (k === 'title' && base.title && base.title.toLowerCase().startsWith(String(v).toLowerCase())) continue;
    if (Array.isArray(v) ? v.length : v) out[k] = v;
  }
  return out;
}

// ---- formatting ----
// Each formatter returns { md, html, text } so it can be copied as Markdown, rich text or plain text.
const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
function fmt(parts) {
  let md = '', html = '', text = '';
  for (const p of parts) {
    if (typeof p === 'string') { md += p; html += esc(p); text += p; }
    else if (p.i) { md += `*${p.i}*`; html += `<i>${esc(p.i)}</i>`; text += p.i; }
  }
  return { md, html, text };
}
const initials = (given) => given.split(/[\s-]+/).filter(Boolean).map((g) => g[0].toUpperCase() + '.').join(' ');
const endDot = (s) => (/[.?!]$/.test(s) ? s : s + '.');
const cleanPub = (p) => (p || '').replace(/,?\s*(USA|U\.S\.A\.|UK|Inc\.?|Ltd\.?|LLC|Incorporated)$/i, '').trim();
const pubPlace = (r) => [r.place, cleanPub(r.publisher)].filter(Boolean).join(': ');

function apaAuthors(list) {
  const a = list.map((x) => (x.given ? `${x.family}, ${initials(x.given)}` : x.family));
  if (a.length <= 1) return a[0] || '';
  if (a.length === 2) return `${a[0]}, & ${a[1]}`;
  return a.slice(0, -1).join(', ') + ', & ' + a[a.length - 1];
}
function mlaAuthors(list) {
  if (!list.length) return '';
  const first = list[0].given ? `${list[0].family}, ${list[0].given}` : list[0].family;
  if (list.length === 1) return first;
  if (list.length === 2) return `${first}, and ${[list[1].given, list[1].family].filter(Boolean).join(' ')}`;
  return `${first}, et al`;
}
const fullName = (x) => [x.given, x.family].filter(Boolean).join(' ');
function chiAuthorsNote(list) {
  const a = list.map(fullName);
  if (a.length <= 1) return a[0] || '';
  if (a.length === 2) return `${a[0]} and ${a[1]}`;
  if (a.length === 3) return `${a[0]}, ${a[1]}, and ${a[2]}`;
  return `${a[0]} et al.`;
}
function chiAuthorsBib(list) {
  if (!list.length) return '';
  const first = list[0].given ? `${list[0].family}, ${list[0].given}` : list[0].family;
  const rest = list.slice(1).map(fullName);
  if (!rest.length) return first;
  return [first, ...rest.slice(0, -1)].join(', ') + (rest.length ? `, and ${rest[rest.length - 1]}` : '');
}

export function formatReference(r, style) {
  const doi = r.doi ? ` https://doi.org/${r.doi}` : '';
  if (style === 'apa') {
    const au = apaAuthors(r.authors) || r.title;
    const yr = `(${r.year || 'n.d.'}).`;
    if (r.type === 'article') {
      return fmt([`${au} ${yr} ${endDot(r.title)} `, { i: r.container }, r.volume ? ', ' : '', r.volume ? { i: r.volume } : '', r.issue ? `(${r.issue})` : '', r.pages ? `, ${r.pages}` : '', '.', doi]);
    }
    if (r.type === 'chapter') {
      const eds = r.editors.map((e) => [initials(e.given || ''), e.family].filter(Boolean).join(' ')).join(', ');
      return fmt([`${au} ${yr} ${endDot(r.title)} In ${eds}${eds ? (r.editors.length > 1 ? ' (Eds.), ' : ' (Ed.), ') : ''}`, { i: r.container }, r.pages ? ` (pp. ${r.pages})` : '', `. ${endDot(cleanPub(r.publisher))}`.replace(/\. \.$/, '.'), doi]);
    }
    return fmt([`${au} ${yr} `, { i: endDot(r.title) }, r.publisher ? ` ${endDot(cleanPub(r.publisher))}` : '', doi]);
  }
  if (style === 'mla') {
    const au = mlaAuthors(r.authors);
    const pre = au ? endDot(au) + ' ' : '';
    const pub = cleanPub(r.publisher).replace(/University Press/g, 'UP').replace(/^The /, '');
    if (r.type === 'article') {
      return fmt([`${pre}“${endDot(r.title).replace(/\.$/, '.')}” `, { i: r.container }, r.volume ? `, vol. ${r.volume}` : '', r.issue ? `, no. ${r.issue}` : '', r.year ? `, ${r.year}` : '', r.pages ? `, pp. ${r.pages}` : '', '.', r.doi ? ` https://doi.org/${r.doi}.` : '']);
    }
    if (r.type === 'chapter') {
      const eds = r.editors.map(fullName).join(' and ');
      return fmt([`${pre}“${endDot(r.title)}” `, { i: r.container }, eds ? `, edited by ${eds}` : '', pub ? `, ${pub}` : '', r.year ? `, ${r.year}` : '', r.pages ? `, pp. ${r.pages}` : '', '.']);
    }
    return fmt([pre, { i: endDot(r.title) }, pub ? ` ${pub},` : '', r.year ? ` ${r.year}.` : '']);
  }
  // Chicago notes-bibliography: bibliography entry
  const au = chiAuthorsBib(r.authors);
  const pre = au ? endDot(au) + ' ' : '';
  if (r.type === 'article') {
    return fmt([`${pre}“${endDot(r.title)}” `, { i: r.container }, r.volume ? ` ${r.volume}` : '', r.issue ? `, no. ${r.issue}` : '', r.year ? ` (${r.year})` : '', r.pages ? `: ${r.pages}` : '', '.', doi]);
  }
  if (r.type === 'chapter') {
    const eds = r.editors.map(fullName).join(' and ');
    return fmt([`${pre}“${endDot(r.title)}” In `, { i: r.container }, eds ? `, edited by ${eds}` : '', r.pages ? `, ${r.pages}` : '', `. ${pubPlace(r)}${r.year ? ', ' + r.year : ''}.`]);
  }
  return fmt([pre, { i: endDot(r.title) }, ` ${pubPlace(r)}${r.year ? ', ' + r.year : ''}.`]);
}

// In-text citation for a quotation on printed page(s) `pg`.
export function formatInText(r, style, pg) {
  const fam = r.authors.map((a) => a.family);
  if (style === 'apa') {
    const who = fam.length === 0 ? r.title : fam.length === 1 ? fam[0] : fam.length === 2 ? `${fam[0]} & ${fam[1]}` : `${fam[0]} et al.`;
    const p = pg ? (pg.includes('–') ? `pp. ${pg}` : `p. ${pg}`) : '';
    return fmt([`(${who}, ${r.year || 'n.d.'}${p ? ', ' + p : ''})`]);
  }
  if (style === 'mla') {
    const who = fam.length === 0 ? r.title : fam.length === 1 ? fam[0] : fam.length === 2 ? `${fam[0]} and ${fam[1]}` : `${fam[0]} et al.`;
    return fmt([`(${who}${pg ? ' ' + pg : ''})`]);
  }
  // Chicago: a full note
  const au = chiAuthorsNote(r.authors);
  const pre = au ? au + ', ' : '';
  if (r.type === 'article') {
    return fmt([`${pre}“${r.title},” `, { i: r.container }, r.volume ? ` ${r.volume}` : '', r.issue ? `, no. ${r.issue}` : '', r.year ? ` (${r.year})` : '', pg ? `: ${pg}` : '', '.']);
  }
  if (r.type === 'chapter') {
    const eds = r.editors.map(fullName).join(' and ');
    return fmt([`${pre}“${r.title},” in `, { i: r.container }, eds ? `, ed. ${eds}` : '', ` (${pubPlace(r)}${r.year ? ', ' + r.year : ''})`, pg ? `, ${pg}` : '', '.']);
  }
  return fmt([pre, { i: r.title }, ` (${pubPlace(r)}${r.year ? ', ' + r.year : ''})`, pg ? `, ${pg}` : '', '.']);
}

export function pageRange(labels, p0, p1) {
  const a = labels[p0] ?? String(p0 + 1), b = labels[p1] ?? String(p1 + 1);
  return a === b ? a : `${a}–${b}`;
}

// Export highlights as Markdown / HTML / plain text.
export function exportHighlights(r, style, items) {
  const ref = formatReference(r, style);
  const head = 'Highlights';
  const md = [`# ${head}`, '', ref.md, ''];
  const html = [`<h1>${head}</h1>`, `<p>${ref.html}</p>`];
  const text = [head, '', ref.text, ''];
  for (const it of items) {
    const c = formatInText(r, style, it.pages);
    const q = it.text.trim();
    md.push(`> “${q}” ${c.md}`, '');
    html.push(`<blockquote>“${esc(q)}” ${c.html}</blockquote>`);
    text.push(`“${q}” ${c.text}`, '');
    if (it.note) { md.push(`Note: ${it.note}`, ''); html.push(`<p><b>Note:</b> ${esc(it.note)}</p>`); text.push(`Note: ${it.note}`, ''); }
  }
  return { md: md.join('\n'), html: html.join('\n'), text: text.join('\n') };
}
