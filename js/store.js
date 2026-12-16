// IndexedDB storage: documents, PDF files, per-page layout data, highlights.
const DB_NAME = 'paper-reader';
const DB_VER = 1;
let dbp = null;

function open() {
  if (!dbp) dbp = new Promise((resolve, reject) => {
    const r = indexedDB.open(DB_NAME, DB_VER);
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore('docs', { keyPath: 'id' });
      d.createObjectStore('files');                       // docId -> Blob
      d.createObjectStore('pages');                       // [docId, pageIndex] -> page layout
      const h = d.createObjectStore('highlights', { keyPath: 'id' });
      h.createIndex('doc', 'docId');
      d.createObjectStore('inbox', { autoIncrement: true }); // files shared into the app
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  return dbp;
}

const req = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const done = (t) => new Promise((res, rej) => { t.oncomplete = () => res(); t.onerror = t.onabort = () => rej(t.error); });

export async function get(store, key) {
  const d = await open();
  return req(d.transaction(store).objectStore(store).get(key));
}
export async function put(store, value, key) {
  const d = await open();
  const t = d.transaction(store, 'readwrite');
  key === undefined ? t.objectStore(store).put(value) : t.objectStore(store).put(value, key);
  return done(t);
}
export async function del(store, key) {
  const d = await open();
  const t = d.transaction(store, 'readwrite');
  t.objectStore(store).delete(key);
  return done(t);
}
export async function all(store) {
  const d = await open();
  return req(d.transaction(store).objectStore(store).getAll());
}
export async function byIndex(store, index, key) {
  const d = await open();
  return req(d.transaction(store).objectStore(store).index(index).getAll(key));
}

// ---- per-page layout data ----
export async function getPages(docId) {
  const d = await open();
  const range = IDBKeyRange.bound([docId, 0], [docId, Infinity]);
  return req(d.transaction('pages').objectStore('pages').getAll(range));
}
export async function putPages(docId, pages) {
  const d = await open();
  const t = d.transaction('pages', 'readwrite');
  const s = t.objectStore('pages');
  for (const p of pages) s.put(p, [docId, p.n]);
  return done(t);
}
export async function clearPages(docId) {
  const d = await open();
  const t = d.transaction('pages', 'readwrite');
  t.objectStore('pages').delete(IDBKeyRange.bound([docId, 0], [docId, Infinity]));
  return done(t);
}

export async function deleteDoc(docId) {
  const d = await open();
  const t = d.transaction(['docs', 'files', 'pages', 'highlights'], 'readwrite');
  t.objectStore('docs').delete(docId);
  t.objectStore('files').delete(docId);
  t.objectStore('pages').delete(IDBKeyRange.bound([docId, 0], [docId, Infinity]));
  const idx = t.objectStore('highlights').index('doc');
  idx.openCursor(IDBKeyRange.only(docId)).onsuccess = (e) => { const c = e.target.result; if (c) { c.delete(); c.continue(); } };
  return done(t);
}

// Files shared into the app through the Android share sheet (see sw.js).
export async function takeInbox() {
  const d = await open();
  const t = d.transaction('inbox', 'readwrite');
  const s = t.objectStore('inbox');
  const items = await req(s.getAll());
  s.clear();
  await done(t);
  return items;
}

export async function hashBlob(blob) {
  const buf = await blob.arrayBuffer();
  if (crypto?.subtle) {
    const h = await crypto.subtle.digest('SHA-256', buf);
    return [...new Uint8Array(h)].slice(0, 16).map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  // Fallback when not on https (no crypto.subtle): FNV-1a over a sample of bytes.
  const a = new Uint8Array(buf);
  let h1 = 0x811c9dc5, h2 = 0x01000193 ^ a.length;
  const step = Math.max(1, Math.floor(a.length / 200000));
  for (let i = 0; i < a.length; i += step) { h1 = Math.imul(h1 ^ a[i], 16777619); h2 = Math.imul(h2 ^ a[a.length - 1 - i], 2246822519); }
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0') + a.length.toString(16);
}

// Small values kept apart from the documents (a database of their own, so adding one never upgrades the main one):
// the folder where highlights are saved.
let kvp = null;
function openKV() {
  if (!kvp) kvp = new Promise((resolve, reject) => {
    const r = indexedDB.open('paper-reader-kv', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  return kvp;
}
export async function kvGet(key) {
  const d = await openKV();
  return req(d.transaction('kv').objectStore('kv').get(key));
}
export async function kvSet(key, value) {
  const d = await openKV();
  const t = d.transaction('kv', 'readwrite');
  value === undefined ? t.objectStore('kv').delete(key) : t.objectStore('kv').put(value, key);
  return done(t);
}
