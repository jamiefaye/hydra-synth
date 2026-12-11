// A local store of the files sketches load (images, video, models), so a show can run without the
// network and without the cross-origin rules that keep a page from reading files from anywhere.
//
// A sketch goes on naming an asset as it always has, by URL or by a bare file name:
//
//   s0.initImage('https://example.com/cat.jpg')      loadGlb('robot.glb')
//
// Every loader asks the store first (resolve / fetch below). A file the store has comes back as a
// blob of this page's own, which no cross-origin rule applies to; one it does not have is loaded
// from the URL as written, as before. Nothing here ever throws into a loader: show must go on.
//
//   assets.put(key, blob, { name, added, type })   keep a file under the name sketches will use for it
//   assets.addFiles(fileList)           dropped or picked files, each under its own file name
//   assets.list()                       [{ key, name, type, size, added }]
//   assets.remove(key) / assets.clear()
//   assets.resolve(url, kind)           -> a URL to load: the store's blob, or the URL given
//   assets.fetch(url, kind)             -> a Response, from the store or the network
//   assets.uses()                       what loaders asked for: [{ key, kind, found, count }]
//   assets.onChange(fn)                 told when the store or the uses change
//   assets.persist()                    ask the browser not to evict the store
//
// How a name is found: the key as written; else the same file name at the end of another path
// (a file dropped as `cat.jpg` answers for `https://example.com/pics/cat.jpg`, and the other way
// round), the first such when there are several. Query and fragment are not part of a file name.
//
// The store is IndexedDB (`hydra-assets`): blobs of any size, kept on disk by the browser. One
// store an origin, shared by every window and worker on it: a change made in one window is heard
// in the others over a BroadcastChannel (`hydra-assets`) and they read the index again. The
// backend can be swapped (tests).

/** The key of a URL or name as a sketch wrote it: trimmed, nothing else. '' for what is not a name. */
export function keyOf (url) {
  return typeof url === 'string' ? url.trim() : ''
}

/** The file name at the end of a URL or path, without query or fragment, percent-decoded. */
export function baseOf (key) {
  let s = String(key || '').replace(/[?#].*$/, '').replace(/\/+$/, '')
  s = s.slice(s.lastIndexOf('/') + 1)
  try { s = decodeURIComponent(s) } catch (e) { /* as written */ }
  return s
}

/** Not something to look up: a blob or data URL is already the bytes. */
const inline = key => /^(blob|data):/i.test(key)

/** A backend in memory (tests, and a page where IndexedDB is refused). */
export function memoryBackend () {
  const files = new Map()
  return {
    async list () { return [...files.values()].map(({ blob, ...meta }) => meta) },
    async get (key) { return files.get(key) || null },
    async put (rec) { files.set(rec.key, rec) },
    async remove (key) { files.delete(key) },
    async clear () { files.clear() },
  }
}

/** The backend in IndexedDB. Opening is put off until first use. */
export function idbBackend (name = 'hydra-assets') {
  let db = null
  const open = () => db || (db = new Promise((resolve, reject) => {
    const req = indexedDB.open(name, 1)
    req.onupgradeneeded = () => { req.result.createObjectStore('files', { keyPath: 'key' }) }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => { db = null; reject(req.error) }
  }))
  const run = async (mode, fn) => {
    const d = await open()
    return new Promise((resolve, reject) => {
      const tx = d.transaction('files', mode); const req = fn(tx.objectStore('files'))
      tx.oncomplete = () => resolve(req && req.result)
      tx.onerror = tx.onabort = () => reject(tx.error)
    })
  }
  return {
    async list () { return ((await run('readonly', s => s.getAll())) || []).map(({ blob, ...meta }) => meta) },
    async get (key) { return (await run('readonly', s => s.get(key))) || null },
    async put (rec) { await run('readwrite', s => s.put(rec)) },
    async remove (key) { await run('readwrite', s => s.delete(key)) },
    async clear () { await run('readwrite', s => s.clear()) },
  }
}

export function createAssets ({
  backend = null,
  makeUrl = blob => URL.createObjectURL(blob),
  dropUrl = url => URL.revokeObjectURL(url),
  netFetch = (...a) => fetch(...a),
  log = (...a) => console.log('asset:', ...a),
  now = () => Date.now(),
  channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('hydra-assets'),
} = {}) {
  let store = backend
  const index = new Map()      // key -> { key, name, type, size, added }
  const urls = new Map()       // key -> blob URL, made once and kept while the file is
  const used = new Map()       // key as asked -> { key, kind, found, count }
  const watchers = new Set()
  const changed = () => { for (const fn of watchers) { try { fn() } catch (e) { console.warn('[assets] onChange', e) } } }

  // the index is read once; a store that cannot be opened is an empty one (and says so once)
  let ready = null
  const load = () => ready || (ready = (async () => {
    try {
      if (!store) store = typeof indexedDB === 'undefined' ? memoryBackend() : idbBackend()
      for (const meta of await store.list()) index.set(meta.key, meta)
    } catch (e) {
      console.warn('[assets] no local store here, loading everything from the network:', e && e.message)
      store = memoryBackend()
    }
  })())

  // Another window changed the store: the index is read again, and the URL of a file that went or
  // was replaced is let go (a picture already loaded from it stays as it is)
  const tell = () => { if (channel) { try { channel.postMessage('changed') } catch (e) { /* closed */ } } }
  async function reread () {
    try {
      await load()
      const next = new Map((await store.list()).map(m => [m.key, m]))
      for (const [k, u] of [...urls]) {
        const was = index.get(k); const is = next.get(k)
        if (!is || !was || is.added !== was.added) { urls.delete(k); try { dropUrl(u) } catch (e) { /* gone already */ } }
      }
      index.clear(); for (const [k, m] of next) index.set(k, m)
      changed()
    } catch (e) { console.warn('[assets] could not read the store again:', e && e.message) }
  }
  if (channel) { channel.onmessage = () => { reread() }; if (channel.unref) channel.unref() }   // (node: the channel does not keep a test run alive)

  /** The stored key that answers for this one, or null. */
  function find (key) {
    if (index.has(key)) return key
    const base = baseOf(key)
    if (!base) return null
    for (const k of index.keys()) if (baseOf(k) === base) return k
    return null
  }

  function note (key, kind, found) {
    const u = used.get(key)
    if (u) { u.count++; u.found = found; if (kind) u.kind = kind } else used.set(key, { key, kind, found, count: 1 })
    changed()
  }

  async function resolve (url, kind = '') {
    const key = keyOf(url)
    if (!key || inline(key)) return url
    try {
      await load()
      const k = find(key)
      note(key, kind, k)
      if (!k) return url
      let u = urls.get(k)
      if (!u) {
        const rec = await store.get(k)
        if (!rec || !rec.blob) return url
        u = urls.get(k) || makeUrl(rec.blob)   // (two loads of one file at once make one URL)
        urls.set(k, u)
      }
      if (k !== key) log(`${key} answered by ${k}`)
      return u
    } catch (e) {
      console.warn('[assets] resolve failed, using the URL as written:', key, e && e.message)
      return url
    }
  }

  async function fetchAsset (url, kind = '') {
    return netFetch(await resolve(url, kind))
  }

  async function put (key, blob, { name, added, type } = {}) {
    key = keyOf(key)
    if (!key || !blob) return null
    await load()
    const meta = { key, name: name || baseOf(key) || key, type: type || blob.type || '', size: blob.size || 0, added: added || now() }
    await store.put({ ...meta, blob })
    index.set(key, meta)
    const old = urls.get(key); if (old) { urls.delete(key); try { dropUrl(old) } catch (e) { /* gone already */ } }
    changed(); tell()
    return meta
  }

  async function addFiles (files) {
    const out = []
    for (const f of [...(files || [])]) {
      try { const m = await put(f.name, f, { name: f.name }); if (m) { out.push(m); log(`${m.key} stored (${m.size} bytes)`) } } catch (e) { console.warn('[assets] could not store', f && f.name, e && e.message) }
    }
    return out
  }

  async function remove (key) {
    await load()
    if (!index.has(key)) return false
    await store.remove(key)
    index.delete(key)
    const u = urls.get(key); if (u) { urls.delete(key); try { dropUrl(u) } catch (e) { /* gone already */ } }
    changed(); tell()
    return true
  }

  async function clear () {
    await load()
    await store.clear()
    index.clear()
    for (const u of urls.values()) { try { dropUrl(u) } catch (e) { /* gone already */ } }
    urls.clear()
    changed(); tell()
  }

  return {
    resolve,
    fetch: fetchAsset,
    put,
    addFiles,
    remove,
    clear,
    async list () { await load(); return [...index.values()].sort((a, b) => a.key.localeCompare(b.key)) },
    async has (url) { await load(); return find(keyOf(url)) !== null },
    /** The stored name that answers for this one, or null. */
    async keyFor (url) { await load(); return find(keyOf(url)) },
    async get (url) { await load(); const k = find(keyOf(url)); const rec = k && await store.get(k); return rec ? rec.blob : null },
    uses () { return [...used.values()].map(u => ({ ...u })) },
    forgetUses () { used.clear(); changed() },
    reread,
    onChange (fn) { watchers.add(fn); return () => watchers.delete(fn) },
    /** Ask the browser to keep the store when it is short of room. true when it will. */
    async persist () {
      try { return !!(navigator.storage && navigator.storage.persist && await navigator.storage.persist()) } catch (e) { return false }
    },
  }
}

// One store a page, whichever bundles are on it (hyg, the vertex extension loaded beside it)
const g = typeof globalThis !== 'undefined' ? globalThis : {}
export const assets = g.__hydraAssets || (g.__hydraAssets = createAssets())
export default assets
