import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createCueNotes } from './cue-notes.js'

test('a note-on on the cue channel is a cue; nothing else is', () => {
  const c = createCueNotes(); const got = []
  c.on((n, from) => got.push([n, from.port]))
  assert.equal(c.feed([0x9f, 36, 100], 'IAC'), 1)       // channel 16, note 36
  assert.equal(c.feed([0x9f, 45, 1], 'IAC'), 10)
  assert.equal(c.feed([0x9f, 55, 127], 'pads'), 20)
  assert.equal(c.feed([0x9f, 36, 0]), 0, 'velocity 0 is a note-off')
  assert.equal(c.feed([0x8f, 36, 64]), 0, 'a note-off')
  assert.equal(c.feed([0x90, 36, 100]), 0, 'another channel')
  assert.equal(c.feed([0x9f, 35, 100]), 0); assert.equal(c.feed([0x9f, 56, 100]), 0)   // outside the cues
  assert.equal(c.feed([0xbf, 36, 100]), 0, 'a cc')
  assert.deepEqual(got, [[1, 'IAC'], [10, 'IAC'], [20, 'pads']])
  c.channel = 1; c.base = 60
  assert.equal(c.feed([0x90, 61, 90]), 2)
  c.channel = 0; assert.equal(c.feed([0x90, 61, 90]), 0, 'off')
})

test('a cue bound to a note of its own; learning the next note', () => {
  const c = createCueNotes(); const got = []
  c.on(n => got.push(n))
  c.bind((ch, note) => (ch === 10 && note === 36 ? [3, 7] : ch === 16 && note === 37 ? [5] : []))
  const off = c.bind((ch, note) => (ch === 10 && note === 36 ? [7, 9] : []))   // a second host: its cues too, none twice
  assert.equal(c.feed([0x99, 36, 100]), 3); assert.deepEqual(got.splice(0), [3, 7, 9]); off()
  assert.equal(c.feed([0x99, 36, 100]), 3)              // the kick on channel 10: both cues bound there
  assert.equal(c.feed([0x9f, 37, 100]), 5, 'a bound note fires its cue, not the default one')
  assert.equal(c.feed([0x9f, 36, 100]), 1, 'unbound: the default')
  assert.deepEqual(got, [3, 7, 5, 1])
  let learnt = null
  c.learn(f => { learnt = f }); assert.equal(c.learning, true)
  assert.equal(c.feed([0x92, 60, 80], 'Deluge'), 0); assert.deepEqual(got, [3, 7, 5, 1], 'the learnt note fires nothing')
  assert.deepEqual(learnt, { note: 60, channel: 3, velocity: 80, port: 'Deluge' }); assert.equal(c.learning, false)
})
