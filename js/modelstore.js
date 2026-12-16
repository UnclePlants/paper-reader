// Keeps the voice model's files on the device, in the browser's private file storage (OPFS).
// Chrome's Cache Storage refuses the 326 MB model ("Unexpected internal error"), so without this the model
// was downloaded again at every start and the natural voice never worked offline.
// fileCache() is handed to the voice library as its cache (see kokoro-worker.js); it runs in a worker.
const DIR = 'models';
const fileName = (url) => String(url).replace(/^https?:\/\//, '').replace(/[^\w.-]+/g, '_').slice(-200);
const urlOf = (req) => (typeof req === 'string' ? req : req.url);

async function folder() {
  return (await navigator.storage.getDirectory()).getDirectoryHandle(DIR, { create: true });
}

// Each file is written whole, then a small "<name>.ok" file records its size: a download interrupted
// halfway (the app closed) is never used.
async function writeText(dir, name, text) {
  const h = await (await dir.getFileHandle(name, { create: true })).createSyncAccessHandle();
  try { h.truncate(0); h.write(new TextEncoder().encode(text), { at: 0 }); h.flush(); } finally { h.close(); }
}

// The part of the Cache API the library uses. onHit(url) is told about files read from the device.
export function fileCache(onHit) {
  return {
    async match(req) {
      const url = urlOf(req);
      try {
        const dir = await folder();
        const name = fileName(url);
        const size = (await (await (await dir.getFileHandle(name + '.ok')).getFile()).text()).trim();
        const file = await (await dir.getFileHandle(name)).getFile();
        if (String(file.size) !== size) return undefined;
        onHit?.(url);
        return new Response(file, { headers: { 'content-length': size } });
      } catch {
        return undefined;
      }
    },
    async put(req, res) {
      const dir = await folder();
      const name = fileName(urlOf(req));
      await dir.removeEntry(name + '.ok').catch(() => {});
      const h = await (await dir.getFileHandle(name, { create: true })).createSyncAccessHandle();
      let size = 0;
      try {
        h.truncate(0);
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += h.write(value, { at: size });
        }
        h.flush();
      } finally {
        h.close();
      }
      await writeText(dir, name + '.ok', String(size));
    },
  };
}

// Deletes stored files whose name passes test(name) (used from the page, not only the worker).
export async function deleteFiles(test) {
  try {
    const dir = await folder();
    const names = [];
    for await (const name of dir.keys()) if (test(name)) names.push(name);
    for (const n of names) await dir.removeEntry(n);
  } catch { /* nothing stored */ }
}

// The full-precision model (and its size record).
export const isModelFile = (name) => /_onnx_model\.onnx(\.ok)?$/.test(name);

// Total size of the stored files, in bytes.
export async function storedSize() {
  let total = 0;
  try { for await (const h of (await folder()).values()) if (h.kind === 'file') total += (await h.getFile()).size; } catch { /* none */ }
  return total;
}
