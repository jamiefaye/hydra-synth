import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseInAct, readPasted, writeInAct, scheduleCues } from './inact-format.js'

test('headers and sketches, as before', () => {
  const a = parseInAct('//+ 10\nosc(1).out()\n\n\n\n//+ 20 mark\nosc(2).out()\n\n\n\n//+ dur=30 key\n// a comment first\nosc(3).out()\n\n\n\nosc(4).out()\n')
  assert.deepEqual(a.map(p => [p.dur, p.mark, p.key]), [[10, false, false], [20, true, false], [30, false, true], [0, false, false]])
  assert.equal(a[2].sketch, '// a comment first\nosc(3).out()')
  assert.deepEqual(a.map(p => p.cues), [[], [], [], []])
})

test('cue lines are the sketch\'s, not its text', () => {
  const a = parseInAct('//+ 12 mark\n//@ cue 2 at 8.1\n//@ cue 1 at 3.42\nosc(p).out()\n// kept\n//@ cue 1 at 9\nnoise().out(o1)\n\n\n\n//+ 5\n//@ cue 3 at 0\nosc(2).out()\n')
  assert.equal(a.length, 2)
  assert.equal(a[0].sketch, 'osc(p).out()\n// kept\nnoise().out(o1)')
  assert.deepEqual(a[0].cues, [{ n: 1, at: 3.42 }, { n: 2, at: 8.1 }, { n: 1, at: 9 }], 'in time order')
  assert.deepEqual([a[0].dur, a[0].mark], [12, true])
  assert.deepEqual([a[1].dur, a[1].sketch, a[1].cues], [5, 'osc(2).out()', [{ n: 3, at: 0 }]])
  assert.equal(parseInAct('// @ cue me later\n//@ cueball\nosc().out()')[0].sketch, '// @ cue me later\n//@ cueball\nosc().out()', 'only the exact form')
})

test('written and read back', () => {
  const rec = [
    { timeStamp: 1000, sketch: 'osc(1).out()', cues: [{ n: 1, at: 0.5 }, { n: 2, at: 2.25 }] },
    { timeStamp: 6000, sketch: 'osc(2).out()', mark: true },
    { timeStamp: 8500, sketch: 'osc(3).out()', cues: [{ n: 1, at: 1.23456 }] },
  ]
  const text = writeInAct(rec)
  assert.match(text, /^\/\/\+ 5 0 1970-01-01T00:00:01.000Z\n\/\/@ cue 1 at 0.5\n\/\/@ cue 2 at 2.25\nosc\(1\)\.out\(\)\n/)
  const back = parseInAct(text)
  assert.deepEqual(back.map(p => [p.sketch, p.dur, p.mark, p.cues]), [
    ['osc(1).out()', 5, false, [{ n: 1, at: 0.5 }, { n: 2, at: 2.25 }]],
    ['osc(2).out()', 2.5, true, []],
    ['osc(3).out()', 0, false, [{ n: 1, at: 1.235 }]],
  ])
  assert.deepEqual(parseInAct(writeInAct(back)).map(p => p.cues), back.map(p => p.cues), 'a played file written again keeps its cues')
})

test('cues are pressed at their times and called off with the sketch', () => {
  const timers = []; const pressed = []
  const off = scheduleCues({ cues: [{ n: 1, at: 0.5 }, { n: 2, at: 2 }] }, n => pressed.push(n), { setTimer: (fn, ms) => { timers.push({ fn, ms, on: true }); return timers.length - 1 }, clearTimer: i => { timers[i].on = false } })
  assert.deepEqual(timers.map(t => t.ms), [500, 2000])
  timers[0].fn(); assert.deepEqual(pressed, [1])
  off(); assert.deepEqual(timers.map(t => t.on), [false, false])
  assert.doesNotThrow(() => scheduleCues({}, () => {})())
})

test('a list read and written again is the same list: a sketch on the default time stays on it', () => {
  const a = parseInAct('//+ 10 mark\n//@ cue 1 at 2\nosc(1).out()\n\n\n\nosc(2).out()\n\n\n\n//+ 3.5 key\nosc(3).out()\n')
  assert.deepEqual(parseInAct(writeInAct(a)), a)
  assert.equal(a[1].dur, 0)
})

test('a paste is read whatever it is: InAct text, a bare sketch, Hydra links, the archive', () => {
  assert.deepEqual(readPasted('osc(1)\n  .out()\n'), [{ dur: 0, mark: false, key: false, sketch: 'osc(1)\n  .out()', cues: [] }])
  assert.deepEqual(readPasted('//+ 4 mark\nosc(1).out()\n\n\n\nosc(2).out()').map(e => [e.dur, e.mark, e.sketch]), [[4, true, 'osc(1).out()'], [0, false, 'osc(2).out()']])
  const b64 = t => btoa(encodeURIComponent(t))
  const link = t => 'https://hydra.ojack.xyz/?sketch_id=x&code=' + encodeURIComponent(b64(t))
  assert.deepEqual(readPasted(link('osc(3).out()') + '\n' + link('noise(4).out()\n')).map(e => e.sketch), ['osc(3).out()', 'noise(4).out()'])
  assert.deepEqual(readPasted('https://example.com/nothing'), [])
  assert.deepEqual(readPasted(`{"code":"${b64('osc(5).out()')}"}\n{"code":"${b64('osc(6).out()')}"}`).map(e => e.sketch), ['osc(5).out()', 'osc(6).out()'])
  // an object literal on its own lines is a sketch, not the archive
  assert.equal(readPasted('{ a: 1 }').length, 1)
  assert.deepEqual(readPasted(''), [])
})

test('an fx line says how a sketch arrives, and comes back as written', async () => {
  const { readFx } = await import('./inact-format.js')
  const text = '//+ 12 key\n//@ fx iris 2\n//@ cue 1 at 3\nosc(1).out()\n\n\n\n//+ 5 key\nosc(2).out()\n//@ fx cut\n\n\n\n//+ 5\nosc(3).out()\n\n\n\n//+ 8 key\n//@ fx wipe 1.5 from=right soft=0.1\nosc(4).out()\n'
  const a = parseInAct(text)
  assert.deepEqual(a.map(p => p.fx), [{ name: 'iris', dur: 2 }, { name: 'cut' }, undefined, { name: 'wipe', dur: 1.5, args: 'from=right soft=0.1' }])
  assert.deepEqual(a.map(p => p.sketch), ['osc(1).out()', 'osc(2).out()', 'osc(3).out()', 'osc(4).out()'])   // never part of the sketch
  assert.deepEqual(a.map(p => [p.dur, p.key]), [[12, true], [5, true], [5, false], [8, true]])
  assert.deepEqual(a[0].cues, [{ n: 1, at: 3 }])
  assert.ok(!('fx' in a[2]))                                  // a sketch with no such line has no fx at all
  const again = parseInAct(writeInAct(a))
  assert.deepEqual(again, a)
  assert.match(writeInAct(a), /\/\/\+ 12 key 0\n\/\/@ fx iris 2\n\/\/@ cue 1 at 3\nosc\(1\)/)
  assert.deepEqual(readFx('//@ fx dissolve'), { name: 'dissolve' })
  assert.equal(readFx('//@ fx'), null)
  assert.equal(readFx('//@ fx 2'), null)                      // a length with no name is nothing
  assert.equal(readFx('// @fx iris'), null)
  assert.deepEqual(parseInAct('//@ fx iris\n//@ fx dissolve 3\nosc().out()')[0].fx, { name: 'dissolve', dur: 3 })   // the last one
})

test('a time may be in beats: a b after the number, on a header, a cue and an fx line', async () => {
  const { readFx, readLength, lengthWord, inSeconds } = await import('./inact-format.js')
  const text = '//+ 16b key\n//@ fx dissolve 2b\n//@ cue 1 at 4b\n//@ cue 2 at 1.5\nosc(1).out()\n\n\n\n//+ 8\n//@ fx wipe 2bars soft\nosc(2).out()\n\n\n\n//+ 2.5b\nosc(3).out()\n'
  const a = parseInAct(text)
  assert.deepEqual(a.map(p => [p.dur, p.unit]), [[16, 'b'], [8, undefined], [2.5, 'b']])
  assert.deepEqual(a[0].fx, { name: 'dissolve', dur: 2, unit: 'b' })
  assert.deepEqual(a[0].cues, [{ n: 2, at: 1.5 }, { n: 1, at: 4, unit: 'b' }])
  assert.ok(!('unit' in a[1]), 'seconds have no unit at all')
  assert.deepEqual(a[1].fx, { name: 'wipe', args: '2bars soft' }, 'only a bare b is beats: anything else is the words after')
  assert.deepEqual(parseInAct(writeInAct(a)), a)
  assert.match(writeInAct(a), /^\/\/\+ 16b key 0\n\/\/@ fx dissolve 2b\n\/\/@ cue 2 at 1.5\n\/\/@ cue 1 at 4b\n/)
  assert.deepEqual(readFx('//@ fx iris 0.5b from=left'), { name: 'iris', dur: 0.5, unit: 'b', args: 'from=left' })
  assert.deepEqual([readLength('16b'), readLength(' 2.5 '), readLength('4 b'), readLength('b'), readLength('1.2.0'), readLength('')], [{ v: 16, unit: 'b' }, { v: 2.5 }, { v: 4, unit: 'b' }, null, null, null])
  assert.deepEqual([lengthWord(16, 'b'), lengthWord(2.50004), inSeconds(8, 'b', 120), inSeconds(8, undefined, 120), inSeconds(2, 'b', 0)], ['16b', '2.5', 4, 8, 1])
  assert.equal(parseInAct('//+ 0b\nosc().out()')[0].unit, undefined, 'no beats of nothing: the default time')
})

test('a cue in beats goes to the host\'s beat timer, or is seconds at a tempo when there is none', () => {
  const secs = []; const beats = []; const off = []
  const entry = { cues: [{ n: 1, at: 2 }, { n: 2, at: 4, unit: 'b' }] }
  const stop = scheduleCues(entry, () => {}, { setTimer: (fn, ms) => { secs.push(ms); return 's' }, clearTimer: t => off.push(t), setBeatTimer: (fn, b) => { beats.push(b); return 'b' }, clearBeatTimer: t => off.push(t) })
  assert.deepEqual([secs, beats], [[2000], [4]])
  stop(); assert.deepEqual(off, ['s', 'b'])
  const plain = []
  scheduleCues(entry, () => {}, { setTimer: (fn, ms) => { plain.push(ms); return 0 }, clearTimer: () => {}, bpm: 60 })
  assert.deepEqual(plain, [2000, 4000])
})

test('an entry\'s times to beats at a tempo and back', async () => {
  const { entryInBeats, entryInSeconds } = await import('./inact-format.js')
  const ent = { dur: 7.9, mark: false, key: true, sketch: 'osc().out()', cues: [{ n: 1, at: 1.02 }, { n: 2, at: 3, unit: 'b' }], fx: { name: 'dissolve', dur: 0.5 } }
  const b = entryInBeats(ent, 120)
  assert.deepEqual([b.dur, b.unit, b.cues, b.fx], [16, 'b', [{ n: 1, at: 2, unit: 'b' }, { n: 2, at: 3, unit: 'b' }], { name: 'dissolve', dur: 1, unit: 'b' }])
  assert.equal(ent.unit, undefined, 'the entry given is left alone')
  assert.equal(entryInBeats(b, 120), b, 'nothing to change: the same entry')
  assert.equal(entryInBeats({ dur: 0.1, sketch: 'x', cues: [] }, 60).dur, 1, 'never less than a beat')
  const rest = { dur: 0, sketch: 'x', cues: [] }
  assert.equal(entryInBeats(rest, 120), rest, 'the default time is not a number of beats')
  const s = entryInSeconds(b, 120)
  assert.deepEqual(s, { dur: 8, mark: false, key: true, sketch: 'osc().out()', cues: [{ n: 1, at: 1 }, { n: 2, at: 1.5 }], fx: { name: 'dissolve', dur: 0.5 } })
  assert.equal(entryInSeconds(s, 120), s)
  assert.equal(entryInBeats(ent, 0), ent, 'no tempo, no change')
})
