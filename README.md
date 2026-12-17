# Paper Reader

Listen to academic PDFs on an Android tablet. A web app (PWA): it runs in Chrome, installs to the home
screen, and keeps documents, reading positions and highlights on the device. No account, no server, no AI service.

## What it does

- **Prepared before you read.** Opening a document shows one preparation screen: reading the PDF,
  recognising scanned pages (with time left), loading the voice, preparing the first sentences. The text
  appears when all of it is done, so play starts at once. Everything is stored: the long steps happen
  only the first time.
- **Clean reading text.** Lines → paragraphs in reading order (two-column layouts too), hyphenation
  joined across lines and pages, paragraphs joined across page breaks.
- **Never read aloud:** running heads, page numbers (also those of a table of contents, and a number alone on
  a line), download stamps, rotated margin text.
- **Scanned books:** OCR sometimes misjudges the size of a line; on scanned pages a line counts as a heading only
  if it also looks like one (short, no sentence punctuation), so a note line no longer ends the Notes section
  and the rest of the notes and the index are skipped as they should be.
- **Book page numbers**, not PDF ones, everywhere (position, highlights, bookmarks, citations): from the PDF’s
  page labels, or read from the pages themselves, including scanned pages whose number sits in the running
  head (“246 Dickinson’s Misery”, recognised even when the OCR misspells the title).
- **Optional skips (Settings → Don’t read aloud):** footnotes, note numbers in the text, in-text citations
  — `(Smith 2019, 45)`, `[12]`, `(WA 6.411.8)`, `(VI.ix.1)`, page references such as `(45)`, `(p. 112)`,
  `(2:412)` wherever they stand, asides such as `(emphasis mine)`, `(sic)`, `(see chapter 3)`, `(fig. 2)` —
  notes / bibliography / index sections, captions. A list numbered `(1) … (2) …` and dates such as `(1890)`
  are still read.
  Skipped text stays visible, greyed out.
- **Tracker.** Text view: the paragraph being read is enlarged, the sentence tinted, the current word
  marked, and the view follows. Page view: the original PDF with the sentence and word marked on it, plus
  the sentence in large type underneath. Tap any word → “Read from here”.
- **Controls:** play / pause, previous/next sentence and paragraph, speed 0.5–3×, time left in the
  chapter and in the document (calibrated to the voice’s real speed).
- **Highlighting**, with *printed* page numbers (detected from the page, or from the PDF’s page labels):
  - **Highlight ¶** saves the paragraph being read;
  - **🖍 highlighter**: turn it on and drag over any text, in text or page view (two fingers scroll);
  - or select text the usual way (long-press) and press **🖍 Highlight**.
  Tap a highlight to remove it. Highlights panel: reference in APA 7, MLA 9 or Chicago, quote editing,
  notes, Copy all (rich text + Markdown), Share.
- **💾 Save** (top right of the reading screen) writes the highlights as Markdown to a folder chosen the
  first time (for example a new folder “Paper Reader” inside Download: Android does not let apps use the
  Download folder itself). Each document has one file, `<title> - highlights.md`, **replaced** at every save.
  It is also saved **every hour** while a document is open and when you leave it, if anything changed,
  with a short message under the top bar. This needs Chrome 132 or later (File System Access API); in other
  browsers 💾 downloads a new copy each time and nothing is saved automatically. If Android asks again for
  permission after a restart, the 💾 button shows an orange dot until it is tapped.
- **Dark pages:** the ☾ button (library and reading screen) switches to dark and back; Settings → Theme also
  has Sepia and “Like the device”. In page view the PDF itself is shown in negative.
- **Reference:** guessed from the PDF’s metadata and first pages (title, author, publisher, year, DOI, ISBN),
  then looked up online once if a DOI (Crossref) or ISBN (Open Library) is found. Editable; title search
  available. A manual page offset fixes page numbers if a PDF lacks them.
- **Saved position:** automatic (every sentence, on pause, when the app is hidden) plus 🔖 bookmarks.
- **Scanned PDFs** (no text layer) are recognised with OCR (tesseract.js), two pages at a time. Pictures
  (covers, photographs, manuscript facsimiles) are left out instead of being read as nonsense.

## Voice

Kokoro-82M, a natural neural voice that runs inside the browser, offline after a one-time 326 MB
download. Four voices: **Daniel, George, Lewis** (British, male) and **Heart** (American, female);
Settings → Voice has a ▶ Listen button for each. It runs on the graphics chip (WebGPU), where it was
3–4× faster than real time on a desktop PC.

Some graphics chips compute the model wrongly, which sounds like static, whistles and garbled speech.
So the first time (and after each browser update) the app has the voice say a test sentence and compares
it with a reference recording (`js/voicecheck.js`). If it does not match, or the browser has no WebGPU,
a **Piper** voice reads instead (Alan, Northern: British male; Cori: British female; Lessac: American
female). Piper runs on the processor (`js/piper-worker.js`, about 0.3 s per second of speech on a 2014 PC)
and downloads about 93 MB the first time (63 MB per extra voice); its ▶ Listen plays a recording from the
Piper project, so a voice can be heard before it is downloaded. The app’s Piper output was checked against
official Piper (`piper-tts` 1.9.2): identical to the sample. Alan’s recordings are harsh between 4 and 9 kHz
(about 12 dB above the other voices, heard as a rasp or buzz), so his voice gets a treble cut; all Piper voices
lose the hiss above 8.5 kHz and fade in and out over 4 ms (no clicks). Piper checks itself the same way; if it
fails, the device’s own voice reads. The app says once why the voice changed, and Settings → Voice has a
**Check again** button (useful after an Android or Chrome update). A failed Kokoro model is deleted.

Two fallbacks were measured and rejected: half precision (fp16) on the graphics chip gives silence, and
the processor (WASM, 8-bit) needs 3.5 s per second of speech on a quad-core PC, with or without threads.

The model is stored in the browser’s private file storage (`js/modelstore.js`), because Chrome’s Cache
Storage refuses a 326 MB file; before that it was downloaded again at every start.

## Putting it on the tablet

The app must be served over **https** for installing and offline use. It is plain files with no build
step, so any free static host works (GitHub Pages, Netlify, Cloudflare Pages).

On the tablet: open the address in Chrome → menu → *Add to Home screen / Install app*. After that,
PDFs can be opened from the app or sent to it with Android’s *Share* menu.

To use it on a PC: double-click **Start Paper Reader.cmd** (needs Python). It starts a small local server
and opens http://localhost:8770; keep its window open while reading. Double-clicking `index.html` does
not work: browsers block the app's scripts on `file://` pages.

## Files

| Path | Role |
|---|---|
| `index.html`, `css/app.css` | UI |
| `js/app.js` | controller: library, preparation, views, tracker, highlights, settings |
| `js/extract.js` | pdf.js text → positioned lines (and OCR words → lines, dropping picture noise) |
| `js/layout.js` | layout analysis: headers/footers, footnotes, columns, paragraphs, sections, page labels, citations |
| `js/speechtext.js` | sentences, skip rules, spoken forms of abbreviations (p. → page, e.g. → for example) |
| `js/speech.js`, `js/kokoro-worker.js` | voice engines and the player |
| `js/piper-worker.js` | Piper voices on the processor |
| `js/voicecheck.js`, `js/modelstore.js` | voice self-check; voice model storage on the device |
| `js/cite.js` | reference extraction, lookup, APA / MLA / Chicago, export |
| `js/ocr.js` | text recognition of scanned pages |
| `js/store.js` | IndexedDB storage |
| `sw.js`, `manifest.webmanifest` | offline cache, install, Android share target |
| `serve.py`, `Start Paper Reader.cmd` | local server for use on a PC |
| `vendor/` | pdf.js 5.7.284 (Apache-2.0), kokoro-js 1.2.1 (Apache-2.0), onnxruntime-web 1.20.1 and the piper-phonemize loader (MIT; see `vendor/piper/LICENSE`) |

tesseract.js (OCR) and the Kokoro model weights are fetched on first use from jsDelivr / Hugging Face and
kept on the device. Bump `LAYOUT_VERSION` in `js/app.js` after changing `extract.js` or `ocr.js` so stored pages are
re-extracted; `layout.js` changes apply on the next open.
