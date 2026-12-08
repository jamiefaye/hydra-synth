import test from 'node:test'
import assert from 'node:assert/strict'
import { gestureTracks, tracksGesture } from './gesture-tracks.js'

const G = { len: 4000, events: [[500, 'CAMA.ROT', 10], [1000, 'CAMB.ZOOM', 1.1], [1500, 'CAMA.ROT', 20], [3000, 'CAMA.ROT', 30], [3500, 'CAMB.ZOOM', 1.3]] }

test('a track a knob, in seconds, each from 0 to the gesture\'s end holding its last value over the join', () => {
  const tr = gestureTracks(G)
  assert.deepEqual(tr.map(t => t.id), ['CAMA.ROT', 'CAMB.ZOOM'])
  assert.deepEqual(tr[0].points, [{ t: 0, v: 30 }, { t: 0.5, v: 10 }, { t: 1.5, v: 20 }, { t: 3, v: 30 }, { t: 4, v: 30 }])
  assert.deepEqual(tr[1].points, [{ t: 0, v: 1.3 }, { t: 1, v: 1.1 }, { t: 3.5, v: 1.3 }, { t: 4, v: 1.3 }])
  assert.equal(tr[0].glide, 'step')
})

test('what the host knows of a knob goes on its track', () => {
  const tr = gestureTracks(G, k => ({ min: 0, max: k === 'CAMA.ROT' ? 360 : 2 }))
  assert.equal(tr[0].max, 360)
  assert.equal(tr[1].max, 2)
})

test('there and back: the length is kept and the moves are where they were', () => {
  const back = tracksGesture(gestureTracks(G))
  assert.equal(back.len, 4000)
  for (const e of G.events) assert.ok(back.events.some(b => b[0] === e[0] && b[1] === e[1] && b[2] === e[2]), `kept ${e}`)
  assert.deepEqual(back.events.map(e => e[0]), back.events.map(e => e[0]).slice().sort((a, b) => a - b))
  // a second trip adds nothing more
  assert.deepEqual(tracksGesture(gestureTracks(back)), back)
})

test('a gesture trimmed on the timeline is as long as what is left', () => {
  const tr = gestureTracks(G).map(t => ({ ...t, points: t.points.filter(p => p.t <= 2) }))
  const g = tracksGesture(tr)
  assert.equal(g.len, 1500)
  assert.equal(g.events.length, 5)
})

test('rubbish in, nothing out: no throw', () => {
  assert.deepEqual(gestureTracks({ events: [[NaN, 'x', 1], 'no', [10, 'x', NaN]], len: 100 }), [])
  assert.deepEqual(gestureTracks(), [])
  assert.deepEqual(tracksGesture([{ id: 'x', points: [{ t: NaN, v: 1 }] }, { id: 'y' }]), { events: [], len: 0 })
})
