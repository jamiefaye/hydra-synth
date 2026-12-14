import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createPlay } from './play.js'
import { makeWait, any, all } from '../vertex/sequence-waits.js'

const rig = () => {
  const clock = { t: 0 }
  const said = []
  const lib = createPlay({ now: () => clock.t, warn: (...a) => said.push(a[0]) })
  const at = (t) => { clock.t = t; lib.tick() }
  return { clock, said, at, ...lib }
}
const near = (a, b, tol = 1e-9) => assert.ok(Math.abs(a - b) <= tol, `${a} is not ${b}`)

test('a series is flat gap, value pairs; stepped; holds its last value', () => {
  const { series } = rig()
  const s = series([0.5, 10, 1, 20, 2, 30])
  assert.equal(s.count, 3)
  assert.equal(s.duration, 3.5)
  assert.equal(s.at(0), 10)        // before the first point: the first value
  assert.equal(s.at(0.5), 10)
  assert.equal(s.at(1.49), 10)
  assert.equal(s.at(1.5), 20)
  assert.equal(s.at(3.5), 30)
  assert.equal(s.at(99), 30)
  assert.deepEqual(s.sample(3.4), [20, false])
  assert.deepEqual(s.sample(3.5), [30, true])
})

test('smooth and ease glide between points; fast and fit give copies', () => {
  const { series } = rig()
  const s = series([0, 0, 4, 1])
  const lin = s.smooth()
  near(lin.at(1), 0.25); near(lin.at(4), 1); near(lin.at(9), 1)
  assert.equal(s.at(1), 0)                                  // the original is untouched
  near(s.ease('easeInQuad').at(2), 0.25)
  near(lin.fast(2).at(1), 0.5); assert.equal(lin.fast(2).duration, 2)
  const f = series([0, 10, 1, 30, 1, 20]).fit(0, 1)
  near(f.at(0), 0); near(f.at(1), 1); near(f.at(2), 0.5)
  near(f.fit(-1, 1).at(2), 0)                               // fit of a fit goes by where the points sit now
  near(series([0, 5, 1, 5]).fit(2, 3).at(1), 2)             // a flat series lands on low
})

test('deltas step from the value before; bad points are left out', () => {
  const { series } = rig()
  const s = series([0, 10, 1, '+5', 1, '-2', 1, 4])
  assert.deepEqual([0, 1, 2, 3].map(t => s.at(t)), [10, 15, 13, 4])
  const b = series([0, 1, 1, 'x', -1, 9, 1, 2, 7])
  assert.equal(b.count, 2); assert.equal(b.at(1), 2)
  assert.equal(series([]).at(0), 0)
  assert.equal(series(new Float64Array([0, 3, 1, 4])).at(1), 4)
})

test('a loop goes back to the second point', () => {
  const { series } = rig()
  const s = series([1, 0, 1, 5, 1, 9]).loop()       // start 0 after a 1 s lead-in; the cycle is 5, 9: two seconds
  assert.deepEqual([0, 1, 2, 3, 3.5, 4, 5, 6, 7].map(t => s.at(t)), [0, 0, 5, 9, 9, 5, 9, 5, 9])
  assert.equal(s.sample(1000)[1], false)
  const twice = series([1, 0, 1, 5, 1, 9]).loop(2)
  assert.deepEqual(twice.sample(4.9), [5, false])
  assert.deepEqual(twice.sample(5), [9, true])
  const ramp = series([0, 0, 4, 1]).smooth().loop()  // one point in the cycle: from the last value to it
  near(ramp.at(2), 0.5); near(ramp.at(6), 1)         // second pass: from 1 to 1
})

test('a loop of deltas climbs; bounce goes there and back', () => {
  const { series } = rig()
  const up = series([0, 0, 1, '+1', 1, '+1']).loop()
  assert.deepEqual([0, 1, 2, 3, 4, 5].map(t => up.at(t)), [0, 1, 2, 3, 4, 5])
  assert.deepEqual(series([0, 0, 1, '+1', 1, '+1']).loop(2).sample(4), [4, true])
  const b = series([0, 0, 2, 1]).smooth().loop('bounce')
  near(b.at(1), 0.5); near(b.at(2), 1); near(b.at(3), 0.5); near(b.at(4), 0); near(b.at(5), 0.5)
})

test('play puts a series into a param on the instance clock', () => {
  const { series, param, play, at, players, clock } = rig()
  const wob = series([0, 10, 1, 20, 1, 30]); const freq = param(3)
  clock.t = 100
  const p = play(wob, freq)
  assert.equal(freq(), 10)                 // at once
  at(100.5); assert.equal(freq(), 10)
  at(101); assert.equal(freq(), 20)
  assert.equal(p.ready(), false)
  at(102); assert.equal(freq(), 30)
  assert.equal(p.ready(), p); assert.equal(players.size, 0)
  at(110); assert.equal(freq(), 30)        // held
  freq.set(7); at(111); assert.equal(freq(), 7)   // and the param is free again
})

test('one series into two params at once, through a function, on separate clocks', () => {
  const { series, param, play, at } = rig()
  const wob = series([0, 10, 1, 20]); const a = param(); const b = param()
  play(wob, a)
  at(0.5)
  const seen = []
  play(wob.fit(0, 1), b, (v, t, player) => { seen.push([v, t]); return v * 100 })
  assert.equal(b(), 0)
  at(1); assert.equal(a(), 20); assert.equal(b(), 0)
  at(1.5); assert.equal(b(), 100)
  assert.deepEqual(seen, [[0, 0], [0, 0.5], [1, 1]])
})

test('a function as the destination is called on change only', () => {
  const { series, play, at } = rig()
  const got = []
  play(series([0, 1, 1, 2, 1, 2, 1, 3]), (v) => got.push(v))
  for (let t = 0.25; t <= 4; t += 0.25) at(t)
  assert.deepEqual(got, [1, 2, 3])
})

test('a new play into a param takes it over; a player loops and stops', () => {
  const { series, param, play, at, players } = rig()
  const a = param()
  const first = play(series([0, 1, 5, 2]), a)
  at(1)
  const second = play(series([0, 50, 1, 60]), a).loop()
  assert.equal(first.stopped, true); assert.ok(first.ready())
  assert.equal(players.size, 1)
  at(2); assert.equal(a(), 60)
  at(2.5); assert.equal(a(), 60)
  at(3); assert.equal(a(), 60)       // the cycle is the one point, 60
  assert.equal(second.ready(), false)
  second.stop(); a.set(0); at(4); assert.equal(a(), 0)
  assert.equal(play(series([0, 0, 1, 1]), a).loop(2).how, 2)
})

test('a series is a function: it plays into itself when fired', () => {
  const { series, at, clock } = rig()
  const wob = series([0, 10, 1, 20])
  assert.equal(wob(), 10)            // at rest: the first value
  at(5); assert.equal(wob(), 10)
  clock.t = 5; const p = wob.fire()
  at(6); assert.equal(wob(), 20)
  assert.ok(p.ready())
  wob.fire(); assert.equal(wob(), 10)   // again from the top
  wob.loop().fire()                     // a copy has its own value
  at(9); assert.equal(wob(), 20)
})

test('errors do not stop the show', () => {
  const { series, param, play, at, said } = rig()
  const a = param()
  play(series([0, 1, 1, 2]), a, () => { throw new Error('boom') })
  at(1); assert.equal(a(), 2)
  play(series([0, 1, 1, 2]), () => { throw new Error('bang') }); at(3)
  play(series([0, 1]), 'nowhere')
  assert.equal(said.length, 3)
  assert.equal(series([0, 0, 1, 1]).ease('nope').at(0.5), 0.5)
})

test('cues: a key fires a series or a function, and is a wait', () => {
  const { series, cue, press, onKey, at, reset } = rig()
  const wob = series([0, 10, 1, 20])
  const hits = []
  cue(1, wob); cue(12, (n) => hits.push(n))
  const key = (code, more = {}) => { const e = { code, altKey: true, prevented: false, preventDefault () { this.prevented = true }, ...more }; return [onKey(e), e.prevented] }
  at(4)
  assert.deepEqual(key('Digit1'), [true, true])
  at(5); assert.equal(wob(), 20)
  assert.deepEqual(key('Digit2', { shiftKey: true }), [true, true]); assert.deepEqual(hits, [12])
  assert.deepEqual(key('Digit3'), [false, false])                    // nobody listens: the key passes through
  assert.deepEqual(key('Digit1', { altKey: false }), [false, false])
  assert.deepEqual(key('Digit1', { metaKey: true }), [false, false])
  assert.deepEqual(key('KeyQ'), [false, false])
  cue(10); assert.deepEqual(key('Digit0'), [false, false])           // 0 is cue 0, and nobody listens there yet
  assert.deepEqual(key('Digit0', { shiftKey: true }), [true, true])  // ten is Shift + 0
  const zero = []; cue(0, (n) => zero.push(n)); assert.deepEqual(key('Digit0'), [true, true]); assert.deepEqual(zero, [0])
  const w = cue(1)
  assert.equal(w.ready(), false)
  press(1); assert.deepEqual(w.ready(), { cue: 1 })
  cue(1, () => hits.push('new')); press(1); assert.deepEqual(hits, [12, 'new'])   // a cue is replaced, not stacked
  reset(); assert.equal(press(1), false)
})

test('players and cues are waits for yield; any and all', () => {
  const { series, param, play, cue, press, at, clock } = rig()
  const p = play(series([0, 0, 2, 1]), param())
  const w = makeWait(p, 0)
  at(1); assert.equal(w.ready(1), false)
  at(2); assert.equal(w.ready(2), p)

  clock.t = 10
  const first = makeWait(any(8, cue(1)), 10)
  assert.equal(first.ready(11), false)
  press(1); assert.deepEqual(first.ready(12), { cue: 1 })
  const timed = makeWait(any(8, cue(2)), 10)
  assert.equal(timed.ready(17.9), false); assert.equal(timed.ready(18.5), 8.5)

  const both = makeWait(all(1, cue(3)), 20)
  assert.equal(both.ready(22), false)
  press(3); assert.deepEqual(both.ready(23), [2, { cue: 3 }])
})

test('a cue phrase: loop keeps plays of different lengths together; a press stops it', () => {
  const { series, param, play, cue, press, state, at } = rig()
  const a = param(0); const b = param(0)
  // a moves at 1 s and 2 s; b only at 0.5 s: the phrase is 2 s long
  cue(1, () => { play(series([1, 10, 1, 20]), a); play(series([0.5, 5]), b) }, { loop: true })
  press(1); assert.equal(state(1), 'playing')
  at(0.6); assert.deepEqual([a(), b()], [10, 5])
  at(1.5); assert.deepEqual([a(), b()], [10, 5])
  at(2.2); assert.deepEqual([a(), b()], [20, 5])     // second pass, before a's first point: the value the pass ended on
  at(3.2); assert.deepEqual([a(), b()], [10, 5])     // a's first point again, a phrase later
  at(4.1); assert.equal(a(), 20)
  press(1); assert.equal(state(1), false)            // the press stops it
  at(5.2); assert.equal(a(), 20, 'stopped: nothing moves')
  press(1); at(6.3); assert.equal(a(), 10); assert.equal(state(1), 'playing')   // and the next starts it again
})

test('a cue phrase stretched to beats follows the tempo', () => {
  const clock = { t: 0, bpm: 60 }
  const lib = createPlay({ now: () => clock.t, bpm: () => clock.bpm })
  const at = (t) => { clock.t = t; lib.tick() }
  const a = lib.param(0)
  // 2 s of data over 4 beats: at 60 bpm that is 4 s, so everything is at half speed
  lib.cue(1, () => { lib.play(lib.series([0, 0, 1, 10, 1, 20]), a) }, { beats: 4 })
  lib.press(1)
  at(1.9); assert.equal(a(), 0)
  at(2.1); assert.equal(a(), 10)
  at(3.9); assert.equal(a(), 10)
  at(4.1); assert.equal(a(), 20); assert.equal(lib.state(1), false, 'a one-shot ends with its phrase')
  lib.press(1); clock.bpm = 120                      // 4 beats are now 2 s: as recorded
  at(4.1 + 0.9); assert.equal(a(), 0)
  at(4.1 + 1.1); assert.equal(a(), 10)
})

test('a quantised cue waits for its beat', () => {
  const clock = { t: 0 }
  const lib = createPlay({ now: () => clock.t, bpm: () => 120 })   // a beat is 0.5 s
  const at = (t) => { clock.t = t; lib.tick() }
  const hits = []
  lib.cue(1, () => hits.push(clock.t), { quant: 4 })               // multiples of 4 beats: every 2 s
  const w = lib.cue(1)
  at(0.7); lib.press(1); assert.equal(lib.state(1), 'waiting'); assert.equal(w.ready(), false)
  at(1.9); assert.deepEqual(hits, [])
  at(2.01); assert.deepEqual(hits, [2.01]); assert.deepEqual(w.ready(), { cue: 1 })
  at(4); lib.press(1); assert.deepEqual(hits, [2.01, 4], 'on the beat: at once')
  lib.cue(2, () => { lib.play(lib.series([0, 1, 1, 2]), lib.param(0)) }, { loop: true, quant: 4 })
  at(4.5); lib.press(2); assert.equal(lib.state(2), 'waiting'); lib.press(2); assert.equal(lib.state(2), false, 'a second press calls the start off')
})

test('a cue set to the song starts with it and stops with it', () => {
  const { series, param, play, cue, press, song, state, at } = rig()
  const a = param(0); const b = param(0)
  cue(1, () => { play(series([0, 1, 1, 2, 1, 2]), a) }, { loop: true, quant: 'song' })
  cue(2, () => { play(series([0, 5, 1, 6]), b) })
  song('start'); assert.equal(state(1), 'playing'); assert.equal(state(2), false, 'only the cues that ask')
  at(1.5); assert.equal(a(), 2); at(2.1); assert.equal(a(), 1)       // going round
  song('start'); at(2.2); assert.equal(a(), 1); at(3.25); assert.equal(a(), 2)   // the song again: from the top
  song('stop'); assert.equal(state(1), false)
  press(1); assert.equal(state(1), 'playing', 'by hand it still plays at once')
})

test('a watcher hears every cue start and stop; a recorded press starts at once', () => {
  const clock = { t: 0 }
  const lib = createPlay({ now: () => clock.t, bpm: () => 120 })
  const at = (t) => { clock.t = t; lib.tick() }
  const heard = []
  lib.onCue((n, what) => heard.push([n, what, clock.t]))
  lib.cue(1, () => { lib.play(lib.series([0, 1, 1, 2, 1, 3]), lib.param(0)) }, { loop: true, quant: 4 })
  lib.cue(2, () => {})
  at(0.7); lib.press(1); assert.deepEqual(heard, [], 'waiting for its beat is not a start')
  at(2.01); assert.deepEqual(heard, [[1, 'start', 2.01]])
  at(3); lib.press(1); lib.press(2)
  assert.deepEqual(heard.slice(1), [[1, 'stop', 3], [2, 'start', 3]])
  at(3.3); lib.press(1, { immediate: true }); assert.equal(lib.state(1), 'playing'); assert.deepEqual(heard.at(-1), [1, 'start', 3.3])
  lib.reset(); lib.cue(5, () => {}); lib.press(5); assert.deepEqual(heard.at(-1), [5, 'start', 3.3], 'watchers outlive a new sketch')
})

test('a cue number defined again stops what the old one had going', () => {
  const { at, cue, play, series, param, press, state, onCue } = rig()
  const heard = []; onCue((n, what) => heard.push([n, what]))
  const a = param(0); const b = param(0)
  cue(1, () => { play(series([0, 1, 1, 2, 1, 3]), a) }, { loop: true })
  at(0); press(1); at(1.5); assert.equal(state(1), 'playing')
  const held = a()
  cue(1, () => { play(series([0, 10, 1, 20]), b) })
  assert.equal(state(1), false); assert.deepEqual(heard, [[1, 'start'], [1, 'stop']])
  at(2.4); assert.equal(a(), held, 'the old loop no longer moves its param')
  press(1); at(3.5); assert.equal(b(), 20); assert.equal(a(), held)
  // asking after a cue (no thing given) changes nothing
  cue(1); assert.deepEqual(heard.slice(2), [[1, 'start']])
})

test('players and cues live while their evaluation has a picture, and go when it is replaced', () => {
  const { at, cue, play, series, param, press, begin, owner, sweep, reset, players, cues } = rig()
  const loop = () => series([0, 1, 1, 2, 1, 3]).loop()
  // sketch A draws, plays a loop, has cue 1 and cue 2
  const A = begin(); const a = param(0)
  play(loop(), a); cue(1, () => { play(series([0, 5, 1, 6]), a) }); cue(2, () => {})
  at(0.5); sweep(new Set()); assert.equal(players.size, 1, 'the latest evaluation needs no picture yet')
  sweep(new Set([A]))
  // A evaluated again: until the new chains are in, the old copy plays on; then only the new one does
  const A2 = begin(); const a2 = param(0)
  play(loop(), a2); cue(1, () => { play(series([0, 7, 1, 8]), a2) })
  at(1); sweep(new Set([A])); assert.equal(players.size, 2)
  at(1.1); sweep(new Set([A2]))
  assert.equal(players.size, 1); assert.equal([...players][0].dest, a2)
  assert.equal(cues.has(2), false, "A's cue 2 went with A"); assert.equal(cues.get(1).owner, A2)
  // a fragment B writes another output: A2 still holds its own, so its loop and its cue stay; what the cue starts is A2's
  const B = begin(); const b = param(0); play(loop(), b)
  at(2); sweep(new Set([A2, B])); assert.equal(players.size, 2)
  press(1); assert.equal(owner(), B); assert.equal([...players].find(p => p.dest === a2).owner, A2)
  // an evaluation that draws nothing keeps what it made only while it is the latest
  begin(); cue(9, () => {})
  at(2.2); sweep(new Set([A2, B])); assert.equal(cues.has(9), true)
  begin(); at(2.4); sweep(new Set([A2, B])); assert.equal(cues.has(9), false)
  // B's chain is written over: its loop goes, what A2's cue started does not
  at(2.6); sweep(new Set([A2])); assert.deepEqual([...players].map(p => p.owner), [A2])
  // the full clear takes everything
  reset(); assert.equal(players.size, 0); assert.equal(cues.size, 0)
})

test('a param and a series do arithmetic inside a function', () => {
  const { param, series, play, at } = rig()
  const p = param(0.5)
  assert.equal(p * 2, 1)
  assert.equal(p + 1, 1.5)
  p.set(2)
  assert.equal(p * 1.5, 3)
  assert.equal(p(), 2)              // and is still the function a chain is given
  assert.ok(p > 1)
  const s = series([0, 10, 1, 20])
  play(s)
  at(1.5)
  assert.equal(s * 2, 40)
})
