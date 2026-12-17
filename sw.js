// Offline support and the Android share target ("Share → Paper Reader" on a PDF).
const VERSION = 'pr-v6';
const SHELL = [
  './', 'index.html', 'manifest.webmanifest', 'css/app.css',
  'js/app.js', 'js/store.js', 'js/pdf.js', 'js/extract.js', 'js/layout.js', 'js/speechtext.js', 'js/speech.js', 'js/cite.js', 'js/ocr.js', 'js/kokoro-worker.js', 'js/voicecheck.js', 'js/modelstore.js', 'js/piper-worker.js',
  'vendor/pdfjs/pdf.min.mjs', 'vendor/pdfjs/pdf.worker.min.mjs', 'vendor/kokoro/kokoro.web.js', 'vendor/piper/ort.wasm.min.mjs', 'vendor/piper/ort-wasm-simd-threaded.mjs', 'vendor/piper/piper_phonemize.js',
  'icons/icon-192.png', 'icons/icon-512.png',
];
const RUNTIME = 'pr-runtime';

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== VERSION && k !== RUNTIME).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

function openDB() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open('paper-reader', 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore('docs', { keyPath: 'id' });
      d.createObjectStore('files');
      d.createObjectStore('pages');
      d.createObjectStore('highlights', { keyPath: 'id' }).createIndex('doc', 'docId');
      d.createObjectStore('inbox', { autoIncrement: true });
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

async function handleShare(request) {
  const form = await request.formData();
  const files = form.getAll('file').filter((f) => f && f.size);
  if (files.length) {
    const db = await openDB();
    await new Promise((resolve, reject) => {
      const t = db.transaction('inbox', 'readwrite');
      for (const f of files) t.objectStore('inbox').add(f);
      t.oncomplete = resolve; t.onerror = () => reject(t.error);
    });
  }
  return Response.redirect('./?shared=1', 303);
}

const CACHE_HOSTS = ['cdn.jsdelivr.net'];

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method === 'POST' && url.pathname.endsWith('/share-target')) { e.respondWith(handleShare(req)); return; }
  if (req.method !== 'GET') return;

  if (url.origin === location.origin) {
    // App files: the network first, so an updated app is never mixed with old files; the cache when offline.
    e.respondWith(caches.open(VERSION).then(async (c) => {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 5000);
      try {
        // By URL: a navigation Request cannot be re-fetched with options.
        const res = await fetch(req.url, { cache: 'no-cache', signal: ctl.signal });
        if (res.ok) c.put(req, res.clone());
        return res;
      } catch {
        return (await c.match(req, { ignoreSearch: true })) || new Response('Offline', { status: 503 });
      } finally {
        clearTimeout(timer);
      }
    }));
    return;
  }
  // Libraries, OCR data and voice files from the CDN / Hugging Face: cache-first.
  const hfVoice = url.hostname.endsWith('huggingface.co') && url.pathname.includes('/voices/');
  if (CACHE_HOSTS.includes(url.hostname) || hfVoice) {
    e.respondWith(caches.open(RUNTIME).then(async (c) => {
      const hit = await c.match(req);
      if (hit) return hit;
      const res = await fetch(req);
      if (res.ok) c.put(req, res.clone());
      return res;
    }));
  }
});
