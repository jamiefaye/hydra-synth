import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createBeatWaits, onGrid, toGrid } from './inact-beats.js'

// a clock a test turns by hand: time in ms, a tempo, a beat count that follows both
function rig (bpm0 = 120, beat0 = 0) {
  const r = { t: 0, bpm: bpm0, beat: beat0, timers: [], id: 0 }
  r.run = (ms) => {
    const end = r.t + ms
    for (;;) {
      const next = r.timers.filter(x => x.at <= end).sort((a, b) => a.at - b.at)[0]
      const to = next ? next.at : end
      r.beat += (to - r.t) * r.bpm / 60000; r.t = to
      if (!next) break
      r.timers.splice(r.timers.indexOf(next), 1); next.fn()
    }
  }
  r.waits = (opts = {}) => createBeatWaits({ beat: () => r.beat, bpm: () => r.bpm, now: () => r.t, setTimer: (fn, ms) => { const x = { fn, at: r.t + ms, id: ++r.id }; r.timers.push(x); return x.id }, clearTimer: (id) => { r.timers = r.timers.filter(x => x.id !== id) }, ...opts })
  return r
}

test('the grid', () => {
  assert.deepEqual([onGrid(16), onGrid(2.5), onGrid(8, 4), onGrid(6, 4), onGrid(3, 0)], [true, false, true, false, false])
  assert.deepEqual([toGrid(19.37), toGrid(19.6), toGrid(18.1, 4), toGrid(2.3, 0)], [19, 20, 20, 2.3])
})

test('a wait ends when the beats have gone by, at the tempo there is', () => {
  const r = rig(120); const w = r.waits(); const done = []
  w.after(4, () => done.push(r.t))
  r.run(1990); assert.deepEqual(done, [])
  r.run(20); assert.equal(done.length, 1)
  assert.ok(Math.abs(done[0] - 2000) < 5, `at ${done[0]} ms`)
  assert.equal(w.count, 0)
})

test('a tempo that changes on the way is followed', () => {
  const r = rig(120); const w = r.waits(); const done = []
  w.after(8, () => done.push(r.t))
  r.run(2000)            // 4 beats gone
  r.bpm = 60             // the other 4 take 4 s now
  r.run(3900); assert.deepEqual(done, [])
  r.run(400); assert.equal(done.length, 1)
  assert.ok(Math.abs(done[0] - 6000) < 260, `at ${done[0]} ms`)
})

test('whole beats end on a beat wherever they began; a part of a beat ends where it ends', () => {
  const r = rig(60, 3.37); const w = r.waits(); const done = []
  w.after(16, () => done.push(['whole', r.beat]))
  w.after(2.5, () => done.push(['part', r.beat]))
  r.run(20000)
  assert.equal(done[0][0], 'part'); assert.ok(Math.abs(done[0][1] - 5.87) < 0.01, String(done[0][1]))
  assert.equal(done[1][0], 'whole'); assert.ok(Math.abs(done[1][1] - 19) < 0.01, String(done[1][1]))
  // a grid of four: bars
  const r4 = rig(60, 5); const got = []
  r4.waits({ grid: 4 }).after(8, () => got.push(r4.beat))
  r4.run(20000); assert.ok(Math.abs(got[0] - 12) < 0.01, String(got[0]))
})

test('counted from a beat that is not now, as a scene\'s cues are', () => {
  const r = rig(60, 10.4); const w = r.waits(); const done = []
  w.after(4, () => done.push(r.beat), { from: 10 })
  w.after(0, () => done.push('at once'), { from: 10 })
  assert.deepEqual(done, ['at once'])
  r.run(10000); assert.ok(Math.abs(done[1] - 14) < 0.01, String(done[1]))
})

test('called off, and how much is left', () => {
  const r = rig(60); const w = r.waits(); const done = []
  const h = w.after(8, () => done.push(1))
  r.run(3000); assert.ok(Math.abs(w.left(h) - 5) < 0.01)
  w.cancel(h); r.run(10000)
  assert.deepEqual(done, []); assert.equal(w.left(h), 0); assert.equal(r.timers.length, 0)
  assert.doesNotThrow(() => w.cancel(null))
})

test('the count jumps (a song starts): what was left is counted on from the new number', () => {
  const r = rig(60, 100.2); const w = r.waits(); const done = []
  w.after(8, () => done.push(r.beat))      // to end on 108
  r.run(3000)                              // 5 left
  r.beat = 0.3                             // Start
  r.run(4000); assert.deepEqual(done, [])
  r.run(1500); assert.equal(done.length, 1)
  assert.ok(Math.abs(done[0] - 5) < 0.3, String(done[0]))   // 0.3 + 5 left, onto the beat
  // forward too
  const r2 = rig(60, 0); const got = []
  r2.waits().after(8, () => got.push(r2.beat))
  r2.run(1000); r2.beat = 64; r2.run(6000); assert.deepEqual(got, [])
  r2.run(1500); assert.equal(got.length, 1)
})

test('no tempo: it waits and looks again, and goes on when the beats come', () => {
  const r = rig(0); const w = r.waits(); const done = []
  w.after(2, () => done.push(r.t))
  r.run(5000); assert.deepEqual(done, [])
  r.bpm = 120; r.run(1300); assert.equal(done.length, 1)
})
