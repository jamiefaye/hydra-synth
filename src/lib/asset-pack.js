// Assets in a zip: a library moved to another machine, a pack handed to someone, a show with the
// files it loads. One format for all three (zip.js writes and reads it):
//
//   hydra-assets.json      the manifest: { format: 'hydra-assets', version: 1, made, show?, assets: [
//                            { key, file, name, type, size, added } ] }
//   assets/0001-cat.jpg    the files, stored as they are
//   show.txt               a show (InAct text), when there is one
//
// `key` is the name sketches load a file by (assets.js); `file` is where it is in the zip.
//
//   await exportAssets(assets, sink, { keys, show })   -> { files, bytes, left }
//   await importAssets(assets, file)                   -> { added, replaced, same, older, failed, show }
//
// An import adds to what the store has. A name on both sides: the same file (size and time) is
// passed over, a newer one takes the older one's place, an older one is left out. A zip with no
// manifest (a folder of pictures someone zipped) is read too, each file under its own name.

import { createZip, readZip } from './zip.js'
import { baseOf } from './assets.js'

export const MANIFEST = 'hydra-assets.json'
const TYPES = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', svg: 'image/svg+xml', bmp: 'image/bmp',
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', ogv: 'video/ogg',
  glb: 'model/gltf-binary', gltf: 'model/gltf+json', obj: 'model/obj', mtl: 'model/mtl' }
/** The type a file name says it is, '' when it says nothing. */
export const typeOf = name => TYPES[(/\.([a-z0-9]+)$/i.exec(String(name)) || [])[1]?.toLowerCase()] || ''

/** A file name for the zip made from a key: its own name, safe on any disk, numbered so none collide. */
export function fileFor (key, i) {
  const base = (baseOf(key) || 'file').replace(/[^A-Za-z0-9._ -]+/g, '_').slice(-80)
  return `assets/${String(i + 1).padStart(4, '0')}-${base}`
}

export async function exportAssets (assets, sink, { keys = null, show = null, onProgress = null } = {}) {
  const all = await assets.list()
  const want = keys ? all.filter(m => keys.includes(m.key)) : all
  const zip = createZip(sink)
  const listed = []; const left = []
  for (const [i, meta] of want.entries()) {
    const blob = await assets.get(meta.key)
    if (!blob) { left.push(meta.key); continue }
    const file = fileFor(meta.key, i)
    await zip.add(file, blob, { date: new Date(meta.added || Date.now()) })
    listed.push({ key: meta.key, file, name: meta.name, type: meta.type, size: blob.size, added: meta.added })
    if (onProgress) onProgress(i + 1, want.length, meta.key)
  }
  const manifest = { format: 'hydra-assets', version: 1, made: new Date().toISOString(), assets: listed }
  if (typeof show === 'string') { manifest.show = 'show.txt'; await zip.add('show.txt', new Blob([show], { type: 'text/plain' })) }
  await zip.add(MANIFEST, new Blob([JSON.stringify(manifest, null, 1)], { type: 'application/json' }))
  const done = await zip.close()
  return { files: listed.length, bytes: done.bytes, left }
}

/** What a zip holds, without taking it in: { manifest: bool, assets: [{ key, name, type, size, added, entry }], show: entry | null } */
export async function readPack (file) {
  const entries = (await readZip(file)).filter(e => !e.dir && !/(^|\/)(__MACOSX\/|\.DS_Store$|\._)/.test(e.name))
  const byName = new Map(entries.map(e => [e.name, e]))
  const m = byName.get(MANIFEST)
  if (m) {
    let manifest = null
    try { manifest = JSON.parse(await (await m.blob()).text()) } catch (e) { /* read as a plain zip below */ }
    if (manifest && Array.isArray(manifest.assets)) {
      const assets = []
      for (const a of manifest.assets) {
        const entry = a && byName.get(a.file)
        if (!entry || typeof a.key !== 'string' || !a.key) continue
        assets.push({ key: a.key, name: a.name || baseOf(a.key), type: a.type || typeOf(a.key), size: entry.size, added: a.added || entry.date.getTime(), entry })
      }
      return { manifest: true, assets, show: (manifest.show && byName.get(manifest.show)) || null }
    }
  }
  // no manifest: every file a sketch could load, under its own name (the later of two alike wins)
  const seen = new Map()
  for (const e of entries) {
    const name = baseOf(e.name); const type = typeOf(name)
    if (!type && !/\.(bin)$/i.test(name)) continue
    seen.set(name, { key: name, name, type, size: e.size, added: e.date.getTime(), entry: e })
  }
  return { manifest: false, assets: [...seen.values()], show: null }
}

export async function importAssets (assets, file, { onProgress = null } = {}) {
  const pack = await readPack(file)
  const have = new Map((await assets.list()).map(m => [m.key, m]))
  const out = { added: [], replaced: [], same: [], older: [], failed: [], show: null }
  for (const [i, a] of pack.assets.entries()) {
    const was = have.get(a.key)
    if (was && was.size === a.size && was.added === a.added) out.same.push(a.key)
    else if (was && was.added > a.added) out.older.push(a.key)
    else {
      try {
        await assets.put(a.key, await a.entry.blob(a.type), { name: a.name, added: a.added, type: a.type })
        ;(was ? out.replaced : out.added).push(a.key)
      } catch (e) { out.failed.push(a.key); console.warn('[assets] could not take in', a.key, e && e.message) }
    }
    if (onProgress) onProgress(i + 1, pack.assets.length, a.key)
  }
  if (pack.show) { try { out.show = await (await pack.show.blob()).text() } catch (e) { console.warn('[assets] the show in the zip could not be read', e && e.message) } }
  return out
}

/** What an import did, in a line. */
export function importLine (r) {
  const n = (list, one, many) => (list.length ? [`${list.length} ${list.length === 1 ? one : many}`] : [])
  const parts = [...n(r.added, 'added', 'added'), ...n(r.replaced, 'replaced by a newer one', 'replaced by newer ones'), ...n(r.same, 'already here', 'already here'), ...n(r.older, 'older than what is here, left out', 'older than what is here, left out'), ...n(r.failed, 'could not be read', 'could not be read')]
  return parts.length ? parts.join(', ') : 'nothing in it to take in'
}
