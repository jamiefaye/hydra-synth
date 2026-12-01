import { test } from 'node:test'
import assert from 'node:assert/strict'
import { makeWait, isWait } from './sequence-waits.js'

test('a number waits that many seconds of Hydra time and hands back what passed', () => {
  const w = makeWait(2, 10)
  assert.equal(w.ready(10), false)
  assert.equal(w.ready(11.99), false)
  assert.equal(w.ready(12), 2)
  assert.equal(w.ready(12.5), 2.5)
})

test('a bare yield is a moment; yield 0 goes on at once and still reads as ready', () => {
  const w = makeWait(undefined, 5)
  assert.equal(w.ready(5.005), false)
  assert.ok(w.ready(5.011))
  assert.ok(makeWait(null, 5).ready(5.011))
  assert.ok(makeWait(0, 5).ready(5))
})

test('Infinity holds; NaN is not a wait', () => {
  assert.equal(makeWait(Infinity, 0).ready(1e9), false)
  const said = []
  assert.equal(makeWait(NaN, 0, (m) => said.push(m)).ready(0), true)
  assert.equal(said.length, 1)
})

test('a function is asked each frame with (elapsed, time); its truthy answer comes back', () => {
  const seen = []
  const w = makeWait((elapsed, time) => { seen.push([elapsed, time]); return elapsed >= 1 && 'go' }, 3)
  assert.equal(w.ready(3.5), false)
  assert.equal(w.ready(4), 'go')
  assert.deepEqual(seen, [[0.5, 3.5], [1, 4]])
})

test('anything with ready(time, elapsed) is a wait, called as a method', () => {
  const cue = { fired: false, ready (time, elapsed) { return this.fired && { cue: 1, time, elapsed } } }
  assert.ok(isWait(cue))
  const w = makeWait(cue, 2)
  assert.equal(w.ready(3), false)
  cue.fired = true
  assert.deepEqual(w.ready(4), { cue: 1, time: 4, elapsed: 2 })
  const fn = () => false          // a function carrying ready(): ready() wins
  fn.ready = () => 'mine'
  assert.equal(makeWait(fn, 0).ready(0), 'mine')
})

test('the show goes on: unknown values and throwing tests carry on, saying so', () => {
  for (const v of ['2', [1, 2], { a: 1 }, true]) {
    const said = []
    assert.equal(makeWait(v, 0, (m) => said.push(m)).ready(0), true)
    assert.equal(said.length, 1, String(v))
  }
  const said = []
  const w = makeWait(() => { throw new Error('boom') }, 0, (m, err) => said.push(err.message))
  assert.equal(w.ready(1), true)
  assert.deepEqual(said, ['boom'])
  assert.equal(isWait(null), false)
  assert.equal(isWait(3), false)
})
