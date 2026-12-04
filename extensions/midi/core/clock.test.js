import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createClockFollower } from './clock.js'

const near = (a, b, tol) => assert.ok(Math.abs(a - b) <= tol, `${a} is not ${b}`)
// pulses at a tempo from time t, n of them; returns the time after the last
const run = (c, t, bpm, n, port = 'A') => { const per = 60000 / (bpm * 24); for (let i = 0; i < n; i++) { c.feed([0xf8], t, port); t += per } return t }

test('tempo from the pulses, the beat from Start', () => {
  const c = createClockFollower(); const seen = []
  c.on(e => seen.push(e.type))
  let t = run(c, 1000, 120, 30)
  near(c.bpm, 120, 0.01); assert.equal(c.running, false); assert.equal(c.following(t), false); assert.equal(c.fresh(t), true)
  c.feed([0xfa], t, 'A'); assert.equal(c.beat(t), 0)
  const t0 = t
  t = run(c, t, 120, 49)                      // the first pulse after Start is beat 0; 48 more is two beats
  const per = 60000 / (120 * 24)
  near(c.beat(t - per), 2, 1e-9); assert.equal(c.following(t), true)
  near(c.beat(t - per / 2), 2 + 0.5 / 24, 1e-6)            // between pulses the beat moves on
  assert.ok(t - t0 > 0); assert.deepEqual(seen.filter(x => x !== 'tempo'), ['start'])
  c.feed([0xfc], t, 'A'); assert.equal(c.following(t), false); assert.equal(seen.at(-1), 'stop')
  t = run(c, t, 90, 60); near(c.bpm, 90, 0.5)               // a new tempo is taken up within two beats
  assert.equal(c.fresh(t + 2000), false, 'the pulses stopped')
})

test('one source at a time; song position moves the count', () => {
  const c = createClockFollower()
  let t = run(c, 0, 120, 30, 'A')
  c.feed([0xfa], t, 'B'); assert.equal(c.running, false, 'another port while the first is alive is not followed')
  c.feed([0xf2, 8, 0], t, 'A'); c.feed([0xfb], t, 'A')      // sixteenth 8 = beat 2, then Continue
  near(c.beat(t), 2, 0.05); assert.equal(c.source, 'A')
  t += 3000; c.feed([0xfa], t, 'B'); assert.equal(c.source, 'B', 'silent for two seconds: another may take over')
  assert.equal(c.feed([0xb0, 1, 2], t, 'B'), false, 'not a clock message')
})
