import { test } from 'node:test'
import assert from 'node:assert/strict'
import { baseOf, createAssets, keyOf, memoryBackend } from './assets.js'

let tick = 1000
const rig = (backend = memoryBackend()) => {
  let n = 0; const dropped = []; const fetched = []
  const a = createAssets({
    backend,
    makeUrl: () => `blob:${++n}`,
    dropUrl: u => dropped.push(u),
    netFetch: async (u) => { fetched.push(u); return { ok: true, url: u } },
    log: () => {},
    now: () => ++tick,
    channel: null,
  })
  return { a, dropped, fetched, backend }
}
const file = (name, size = 3, type = 'image/jpeg') => ({ name, size, type })

test('names: the key is the text as written; the file name ends a path', () => {
  assert.equal(keyOf('  cat.jpg '), 'cat.jpg')
  assert.equal(keyOf(undefined), '')
  assert.equal(baseOf('https://example.com/pics/cat.jpg?v=2#x'), 'cat.jpg')
  assert.equal(baseOf('my%20cat.jpg'), 'my cat.jpg')
  assert.equal(baseOf('cat.jpg'), 'cat.jpg')
  assert.equal(baseOf('https://example.com/'), 'example.com')
})

test('a stored file answers for its name; anything else is the URL as written', async () => {
  const { a } = rig()
  assert.equal(await a.resolve('https://example.com/cat.jpg', 'image'), 'https://example.com/cat.jpg')
  await a.addFiles([file('cat.jpg')])
  assert.equal(await a.resolve('cat.jpg', 'image'), 'blob:1')
  assert.equal(await a.resolve('cat.jpg'), 'blob:1')                              // one URL a file
  assert.equal(await a.resolve('https://example.com/pics/cat.jpg?v=2'), 'blob:1') // the same file name
  assert.equal(await a.resolve('dog.jpg'), 'dog.jpg')
  assert.equal(await a.resolve('blob:xyz'), 'blob:xyz')
  assert.equal(await a.resolve('data:image/png;base64,AAAA'), 'data:image/png;base64,AAAA')
  assert.equal(await a.resolve(''), '')
  assert.deepEqual((await a.list()).map(m => [m.key, m.size, m.type]), [['cat.jpg', 3, 'image/jpeg']])
})

test('a file kept under a URL answers for the bare name too', async () => {
  const { a } = rig()
  await a.put('https://example.com/models/robot.glb', { size: 9, type: 'model/gltf-binary' })
  assert.equal(await a.resolve('robot.glb'), 'blob:1')
  assert.equal(await a.has('https://elsewhere.org/robot.glb'), true)
  assert.equal(await a.has('robot.obj'), false)
})

test('what loaders asked for is kept, found or not', async () => {
  const { a } = rig()
  await a.addFiles([file('cat.jpg')])
  await a.resolve('cat.jpg', 'image'); await a.resolve('cat.jpg', 'image'); await a.resolve('https://x.org/film.mp4', 'video')
  assert.deepEqual(a.uses(), [
    { key: 'cat.jpg', kind: 'image', found: 'cat.jpg', count: 2 },
    { key: 'https://x.org/film.mp4', kind: 'video', found: null, count: 1 },
  ])
  a.forgetUses(); assert.deepEqual(a.uses(), [])
})

test('fetch goes to the store first', async () => {
  const { a, fetched } = rig()
  await a.addFiles([file('robot.glb')])
  await a.fetch('https://example.com/robot.glb', 'glb'); await a.fetch('https://example.com/other.glb', 'glb')
  assert.deepEqual(fetched, ['blob:1', 'https://example.com/other.glb'])
})

test('replacing and removing a file lets its URL go; the store outlives the page', async () => {
  const { a, dropped, backend } = rig()
  let told = 0; a.onChange(() => told++)
  await a.addFiles([file('cat.jpg')])
  assert.equal(await a.resolve('cat.jpg'), 'blob:1')
  await a.addFiles([file('cat.jpg', 5)])
  assert.deepEqual(dropped, ['blob:1'])
  assert.equal(await a.resolve('cat.jpg'), 'blob:2')
  assert.ok(told > 0)
  const again = rig(backend).a                                                    // another page, the same store
  assert.deepEqual((await again.list()).map(m => [m.key, m.size]), [['cat.jpg', 5]])
  assert.equal(await a.remove('cat.jpg'), true)
  assert.equal(await a.remove('cat.jpg'), false)
  assert.equal(await a.resolve('cat.jpg'), 'cat.jpg')
  await a.addFiles([file('a.png'), file('b.png')]); await a.clear()
  assert.deepEqual(await a.list(), [])
})

test('a store that cannot be read is an empty one: the URL as written, no throw', async () => {
  const warn = console.warn; console.warn = () => {}
  try {
    const bad = { list: async () => { throw new Error('refused') } }
    const { a } = rig(bad)
    assert.equal(await a.resolve('cat.jpg'), 'cat.jpg')
    assert.deepEqual(await a.list(), [])
  } finally { console.warn = warn }
})

test('a change made in another window is read again: a replaced file has a new URL', async () => {
  const backend = memoryBackend()
  const here = rig(backend); const there = rig(backend)
  await there.a.list()                                                            // its index is read: empty
  await here.a.addFiles([file('cat.jpg')])
  assert.equal(await there.a.resolve('cat.jpg'), 'cat.jpg')
  await there.a.reread()
  assert.equal(await there.a.resolve('cat.jpg'), 'blob:1')
  await here.a.addFiles([file('cat.jpg', 7)]); await there.a.reread()
  assert.deepEqual(there.dropped, ['blob:1'])
  assert.equal(await there.a.resolve('cat.jpg'), 'blob:2')
  await here.a.remove('cat.jpg'); await there.a.reread()
  assert.equal(await there.a.resolve('cat.jpg'), 'cat.jpg')
})
