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
