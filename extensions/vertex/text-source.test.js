import { test } from 'node:test'
import assert from 'node:assert/strict'
import { canvasSize, createTextLib, layout, textSpec } from './text-source.js'

test('the canvas is the output\'s shape, capped', () => {
  assert.deepEqual(canvasSize(1280, 720), [1280, 720])
  assert.deepEqual(canvasSize(4096, 2048), [2048, 1024])
  assert.deepEqual(canvasSize(1000, 4000, 2000), [500, 2000])
  assert.deepEqual(canvasSize(0, NaN), [1, 1])
})

test('a spec: defaults, a number alone is the size, bad values are the defaults', () => {
  const s = textSpec('HELLO', undefined, 1000, 500)
  assert.deepEqual(s.lines, ['HELLO'])
  assert.equal(s.px, 100)                 // 0.2 of the height
  assert.equal(s.css, 'normal bold 100px sans-serif')
  assert.deepEqual([s.x, s.y, s.align, s.color, s.stroke], [500, 250, 'center', 'white', ''])
  assert.equal(textSpec('a', 0.5, 1000, 500).px, 250)
  const bad = textSpec(null, { size: 'big', align: 'sideways', x: NaN, weight: '', style: 'wobbly', color: 7 }, 1000, 500)
  assert.deepEqual(bad.lines, [''])
  assert.deepEqual([bad.px, bad.align, bad.x, bad.weight, bad.style, bad.color], [100, 'center', 500, 'bold', 'normal', 'white'])
})

test('words and options may be functions; the key changes only when the picture does', () => {
  let n = 1; let size = 0.1
  const what = () => `take ${n}`; const opts = { size: () => size, font: 'Georgia', weight: 400, y: 0.9, stroke: 'black' }
  const a = textSpec(what, opts, 800, 400)
  assert.deepEqual(a.lines, ['take 1'])
  assert.equal(a.css, 'normal 400 40px Georgia')
  assert.equal(a.y, 360)
  assert.equal(a.strokePx, 0.06 * 40)
  assert.equal(textSpec(what, opts, 800, 400).key, a.key)
  n = 2; assert.notEqual(textSpec(what, opts, 800, 400).key, a.key)
  n = 1; size = 0.2; assert.notEqual(textSpec(what, opts, 800, 400).key, a.key)
  size = 0.1; assert.notEqual(textSpec(what, opts, 801, 400).key, a.key)
  // a function that throws is as if nothing was given
  assert.deepEqual(textSpec(() => { throw new Error('no') }, () => { throw new Error('no') }, 800, 400).lines, [''])
  // the options as a whole may be a function
  assert.equal(textSpec('x', () => ({ size: 0.5 }), 800, 400).px, 200)
})

test('lines are centred as a block on y', () => {
  const s = textSpec('one\ntwo\nthree', { size: 0.1, lineHeight: 2, y: 0.5, x: 0.25, align: 'left' }, 1000, 1000)
  assert.deepEqual(layout(s), [{ line: 'one', x: 250, y: 300 }, { line: 'two', x: 250, y: 500 }, { line: 'three', x: 250, y: 700 }])
})

// a canvas and a regl that only count what is asked of them
function fakeHost (over = {}) {
  const log = { draws: 0, uploads: 0, made: 0, freed: 0 }
  const ctx = { setTransform () {}, clearRect () {}, fillText () { log.draws++ }, strokeText () {} }
  const regl = { texture () { log.made++; log.uploads++; const t = () => { log.uploads++ }; t.destroy = () => { log.freed++ }; return t } }
  return { log, host: { src: o => o, size: () => [640, 360], regl, device: null, fonts: null, makeCanvas: (w, h) => ({ width: w, height: h, getContext: () => ctx }), idle: 3, ...over } }
}

test('a text is drawn when first asked, again only when it changes, and freed when nobody asks', () => {
  const { log, host } = fakeHost()
  const lib = createTextLib(host)
  let words = 'A'
  const t = lib.text(() => words, 0.3)
  assert.equal(log.made, 0)                         // nothing until a chain asks
  const tex = t.getTexture()
  assert.ok(tex); assert.deepEqual([log.made, log.draws, log.uploads], [1, 1, 1])
  lib.sweep(); t.getTexture()
  assert.deepEqual([log.draws, log.uploads], [1, 1])  // the same words: nothing done
  words = 'B'; t.getTexture()
  assert.deepEqual([log.made, log.draws, log.uploads], [1, 2, 2])  // the texture is kept, drawn on again
  assert.equal(lib.count(), 1)
  for (let i = 0; i < 4; i++) lib.sweep()             // nobody asks for longer than `idle`
  assert.equal(log.freed, 1); assert.equal(lib.count(), 0)
  t.getTexture()                                      // asked again: made again
  assert.equal(log.made, 2); assert.equal(lib.count(), 1)
  lib.destroy(); assert.equal(log.freed, 2)
  assert.equal(t.getTexture(), null)                  // after the Hydra has gone: nothing, and no throw
})

test('a text that cannot be drawn says so once and goes on', () => {
  const said = []; const warn = console.warn; console.warn = (...a) => said.push(a[0])
  try {
    const { host } = fakeHost({ makeCanvas: () => { throw new Error('no canvas') } })
    const lib = createTextLib(host)
    const t = lib.text('A')
    assert.equal(t.getTexture(), null); t.getTexture()
    assert.equal(said.length, 1)
  } finally { console.warn = warn }
})
