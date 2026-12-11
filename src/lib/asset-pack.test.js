import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createAssets, memoryBackend } from './assets.js'
import { exportAssets, fileFor, importAssets, importLine, readPack, typeOf } from './asset-pack.js'
import { createZip, memorySink, readZip } from './zip.js'

let tick = 5000
const store = () => createAssets({ backend: memoryBackend(), makeUrl: () => 'blob:x', dropUrl: () => {}, log: () => {}, now: () => ++tick, channel: null })
const blob = (text, type = 'image/jpeg') => new Blob([text], { type })
const text = async (a, key) => (await a.get(key)).text()

test('names in the zip are safe and never collide', () => {
  assert.equal(fileFor('https://example.com/pics/un chat é.jpg?v=2', 0), 'assets/0001-un chat _.jpg')
  assert.equal(fileFor('cat.jpg', 11), 'assets/0012-cat.jpg')
  assert.equal(typeOf('a/B.GLB'), 'model/gltf-binary'); assert.equal(typeOf('notes.txt'), '')
})

test('a library moved: exported, taken in elsewhere, the same names and times', async () => {
  const a = store()
  await a.put('cat.jpg', blob('CAT')); await a.put('https://example.com/models/robot.glb', blob('ROBOT', 'model/gltf-binary'))
  const sink = memorySink()
  const done = await exportAssets(a, sink)
  assert.equal(done.files, 2); assert.deepEqual(done.left, [])
  const zip = sink.blob()
  assert.deepEqual((await readZip(zip)).map(e => e.name), ['assets/0001-cat.jpg', 'assets/0002-robot.glb', 'hydra-assets.json'])
  const b = store()
  const r = await importAssets(b, zip)
  assert.deepEqual([r.added.sort(), r.replaced, r.same, r.older, r.failed, r.show], [['cat.jpg', 'https://example.com/models/robot.glb'], [], [], [], [], null])
  assert.equal(await text(b, 'cat.jpg'), 'CAT')
  assert.equal(await text(b, 'robot.glb'), 'ROBOT')                               // by its file name, as ever
  assert.deepEqual((await b.list()).map(m => [m.key, m.type, m.added]), (await a.list()).map(m => [m.key, m.type, m.added]))
  assert.equal(importLine(r), '2 added')
  // again: nothing to do
  const again = await importAssets(b, zip)
  assert.equal(importLine(again), '2 already here')
})

test('a name on both sides: the newer file stays', async () => {
  const a = store(); await a.put('cat.jpg', blob('OLD CAT'))
  const old = memorySink(); await exportAssets(a, old)
  await a.put('cat.jpg', blob('NEW CAT!'))
  const fresh = memorySink(); await exportAssets(a, fresh)
  const b = store(); await importAssets(b, old.blob())
  const up = await importAssets(b, fresh.blob())
  assert.deepEqual([up.replaced, await text(b, 'cat.jpg')], [['cat.jpg'], 'NEW CAT!'])
  const down = await importAssets(b, old.blob())
  assert.deepEqual([down.older, await text(b, 'cat.jpg')], [['cat.jpg'], 'NEW CAT!'])
  assert.equal(importLine(down), '1 older than what is here, left out')
})

test('some of the library, and a show with it', async () => {
  const a = store(); await a.put('cat.jpg', blob('CAT')); await a.put('dog.jpg', blob('DOG'))
  const sink = memorySink()
  await exportAssets(a, sink, { keys: ['dog.jpg'], show: '//+ 5\nosc().out()\n' })
  const pack = await readPack(sink.blob())
  assert.deepEqual([pack.manifest, pack.assets.map(x => x.key)], [true, ['dog.jpg']])
  const b = store(); const r = await importAssets(b, sink.blob())
  assert.deepEqual([r.added, r.show], [['dog.jpg'], '//+ 5\nosc().out()\n'])
})

test('a plain zip of pictures is taken in under the files\' names', async () => {
  const sink = memorySink(); const zip = createZip(sink)
  await zip.add('holiday/cat.jpg', new Blob(['CAT'])); await zip.add('holiday/notes.txt', new Blob(['hi']))
  await zip.add('__MACOSX/holiday/._cat.jpg', new Blob(['junk'])); await zip.add('film.mp4', new Blob(['FILM']))
  await zip.close()
  const b = store(); const r = await importAssets(b, sink.blob())
  assert.deepEqual(r.added.sort(), ['cat.jpg', 'film.mp4'])
  assert.deepEqual((await b.list()).map(m => [m.key, m.type]), [['cat.jpg', 'image/jpeg'], ['film.mp4', 'video/mp4']])
  assert.equal(importLine({ added: [], replaced: [], same: [], older: [], failed: [] }), 'nothing in it to take in')
})
