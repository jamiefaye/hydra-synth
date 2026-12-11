// Zip files, written and read with no dependency, for bundles of assets (asset-pack.js).
//
// Writing stores files as they are (no compression: pictures and video are compressed already) and
// never holds a file in memory: a file's bytes are read once for its checksum and then handed to
// the sink as the Blob itself. Zip64 is used where a size or a place passes 4 GB.
//
//   const zip = createZip(sink)            sink: { write(Uint8Array | Blob) }, may be async
//   await zip.add('assets/cat.jpg', blob, { date })
//   await zip.close()
//   memorySink()  ->  { write, blob() }    a sink that keeps the parts and gives one Blob
//
// Reading takes a Blob (a File) and reads only its directory; a file's bytes are a slice of it:
//
//   const entries = await readZip(file)    [{ name, size, date, dir, blob(type) }]
//   const b = await entries[0].blob('image/jpeg')
//
// Stored and deflated entries are read (deflate through DecompressionStream), so a zip made by a
// file manager opens too. Encrypted and split archives are not read.

const CRC = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0 }
  return t
})()

/** crc32 carried on: crc32(bytes, crc32(earlier)) is the checksum of both. */
export function crc32 (bytes, crc = 0) {
  let c = ~crc >>> 0
  for (let i = 0; i < bytes.length; i++) c = CRC[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8)
  return ~c >>> 0
}

async function crcOfBlob (blob) {
  let crc = 0
  if (blob.stream) {
    const reader = blob.stream().getReader()
    for (;;) { const { done, value } = await reader.read(); if (done) break; crc = crc32(value, crc) }
  } else crc = crc32(new Uint8Array(await blob.arrayBuffer()))
  return crc
}

const enc = new TextEncoder()
const dosTime = (d) => {
  const y = Math.max(1980, d.getFullYear())
  return { time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1), date: ((y - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate() }
}
const fromDos = (date, time) => new Date(1980 + (date >> 9), ((date >> 5) & 15) - 1, date & 31, time >> 11, (time >> 5) & 63, (time & 31) * 2)
const MAX32 = 0xFFFFFFFF

// a little-endian record, built field by field
function record (size) {
  const buf = new Uint8Array(size); const dv = new DataView(buf.buffer); let at = 0
  const api = {
    u16 (v) { dv.setUint16(at, v, true); at += 2; return api },
    u32 (v) { dv.setUint32(at, v >>> 0, true); at += 4; return api },
    u64 (v) { dv.setBigUint64(at, BigInt(v), true); at += 8; return api },
    bytes (b) { buf.set(b, at); at += b.length; return api },
    done () { return buf },
  }
  return api
}

export function memorySink () {
  const parts = []
  return { write (chunk) { parts.push(chunk) }, blob (type = 'application/zip') { return new Blob(parts, { type }) } }
}

export function createZip (sink, { zip64 = false } = {}) {
  const entries = []; let offset = 0
  const put = async (chunk) => { await sink.write(chunk); offset += chunk.size !== undefined ? chunk.size : chunk.length }

  async function add (name, blob, { date = new Date() } = {}) {
    const nameBytes = enc.encode(name)
    const size = blob.size; const crc = await crcOfBlob(blob)
    const big = zip64 || size >= MAX32
    const { time, date: day } = dosTime(date)
    const at = offset
    const extra = big ? record(20).u16(1).u16(16).u64(size).u64(size).done() : new Uint8Array(0)
    await put(record(30 + nameBytes.length + extra.length)
      .u32(0x04034b50).u16(big ? 45 : 20).u16(0x0800).u16(0).u16(time).u16(day).u32(crc)
      .u32(big ? MAX32 : size).u32(big ? MAX32 : size).u16(nameBytes.length).u16(extra.length)
      .bytes(nameBytes).bytes(extra).done())
    if (size) await put(blob)
    entries.push({ nameBytes, size, crc, time, day, at })
  }

  async function close () {
    const start = offset
    for (const e of entries) {
      const big = zip64 || e.size >= MAX32 || e.at >= MAX32
      const extra = big ? record(28).u16(1).u16(24).u64(e.size).u64(e.size).u64(e.at).done() : new Uint8Array(0)
      await put(record(46 + e.nameBytes.length + extra.length)
        .u32(0x02014b50).u16(big ? 45 : 20).u16(big ? 45 : 20).u16(0x0800).u16(0).u16(e.time).u16(e.day).u32(e.crc)
        .u32(big ? MAX32 : e.size).u32(big ? MAX32 : e.size).u16(e.nameBytes.length).u16(extra.length).u16(0).u16(0).u16(0).u32(0)
        .u32(big ? MAX32 : e.at).bytes(e.nameBytes).bytes(extra).done())
    }
    const size = offset - start; const n = entries.length
    const big = zip64 || n >= 0xFFFF || size >= MAX32 || start >= MAX32
    if (big) {
      const at = offset
      await put(record(56).u32(0x06064b50).u64(44).u16(45).u16(45).u32(0).u32(0).u64(n).u64(n).u64(size).u64(start).done())
      await put(record(20).u32(0x07064b50).u32(0).u64(at).u32(1).done())
    }
    await put(record(22).u32(0x06054b50).u16(0).u16(0).u16(big ? 0xFFFF : n).u16(big ? 0xFFFF : n).u32(big ? MAX32 : size).u32(big ? MAX32 : start).u16(0).done())
    return { files: n, bytes: offset }
  }

  return { add, close, get bytes () { return offset } }
}

const view = async (blob, from, to) => new DataView(await blob.slice(from, to).arrayBuffer())
const dec = new TextDecoder()
const latin = new TextDecoder('latin1')

/** The entries of a zip in a Blob. Throws when it is not a zip this reads. */
export async function readZip (file) {
  const len = file.size
  if (len < 22) throw new Error('not a zip file')
  // the end record is the last thing in the file, before at most 64 kB of comment
  const tailAt = Math.max(0, len - 22 - 0xFFFF)
  const tail = await view(file, tailAt, len)
  let e = -1
  for (let i = tail.byteLength - 22; i >= 0; i--) if (tail.getUint32(i, true) === 0x06054b50) { e = i; break }
  if (e < 0) throw new Error('not a zip file')
  let n = tail.getUint16(e + 10, true); let size = tail.getUint32(e + 12, true); let start = tail.getUint32(e + 16, true)
  if (n === 0xFFFF || size === MAX32 || start === MAX32) {   // zip64: the real numbers are in the record its locator points to
    const loc = e - 20
    if (loc < 0 || tail.getUint32(loc, true) !== 0x07064b50) throw new Error('a zip64 file with no locator')
    const at = Number(tail.getBigUint64(loc + 8, true))
    const r = await view(file, at, at + 56)
    if (r.getUint32(0, true) !== 0x06064b50) throw new Error('a zip64 file with no end record')
    n = Number(r.getBigUint64(32, true)); size = Number(r.getBigUint64(40, true)); start = Number(r.getBigUint64(48, true))
  }
  const dir = await view(file, start, start + size)
  const out = []; let p = 0
  for (let i = 0; i < n; i++) {
    if (p + 46 > dir.byteLength || dir.getUint32(p, true) !== 0x02014b50) throw new Error('a damaged zip directory')
    const flags = dir.getUint16(p + 8, true); const method = dir.getUint16(p + 10, true)
    const time = dir.getUint16(p + 12, true); const day = dir.getUint16(p + 14, true)
    let packed = dir.getUint32(p + 20, true); let full = dir.getUint32(p + 24, true)
    const nameLen = dir.getUint16(p + 28, true); const extraLen = dir.getUint16(p + 30, true); const commentLen = dir.getUint16(p + 32, true)
    let at = dir.getUint32(p + 42, true)
    const nameBytes = new Uint8Array(dir.buffer, dir.byteOffset + p + 46, nameLen)
    const name = (flags & 0x0800 ? dec : latin).decode(nameBytes)
    // the zip64 extra field holds, in this order, whichever of the three did not fit
    let x = p + 46 + nameLen; const xEnd = x + extraLen
    while (x + 4 <= xEnd) {
      const id = dir.getUint16(x, true); const sz = dir.getUint16(x + 2, true); let q = x + 4
      if (id === 1) {
        if (full === MAX32) { full = Number(dir.getBigUint64(q, true)); q += 8 }
        if (packed === MAX32) { packed = Number(dir.getBigUint64(q, true)); q += 8 }
        if (at === MAX32) { at = Number(dir.getBigUint64(q, true)); q += 8 }
      }
      x += 4 + sz
    }
    p = xEnd + commentLen
    const entry = { name, size: full, date: fromDos(day, time), dir: name.endsWith('/'), method, encrypted: !!(flags & 1) }
    entry.blob = async (type = '') => {
      if (entry.encrypted) throw new Error(`${name} is encrypted`)
      const h = await view(file, at, at + 30)
      if (h.getUint32(0, true) !== 0x04034b50) throw new Error(`${name}: no file where the directory says`)
      const from = at + 30 + h.getUint16(26, true) + h.getUint16(28, true)
      const raw = file.slice(from, from + packed, type)
      if (method === 0) return raw
      if (method !== 8) throw new Error(`${name}: a compression this does not read (${method})`)
      return new Response(raw.stream().pipeThrough(new DecompressionStream('deflate-raw')), { headers: type ? { 'Content-Type': type } : {} }).blob()
    }
    out.push(entry)
  }
  return out
}
