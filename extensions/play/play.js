// Time series played into a sketch: the playback side of parm automation. No MIDI, no parm, no
// DOM needed (the key listener is optional), so it runs under createHydra, in a worker, in node
// tests and, with a few lines of glue, on stock Hydra.
//
//   const wob  = series([0, 10, 0.8, 14, 0.2, 15.3, 2.4, 19])   // flat: gap, value, gap, value ... (seconds)
//   const freq = param(10)                                      // a value a sketch reads: osc(freq)
//   play(wob, freq)                       // the series into the param, as captured
//   play(wob.fit(0, 1).fast(2), turn)     // the same data into another, rescaled, twice as fast
//   play(wob, freq, v => v / 2)           // through a function (identity when left out)
//   play(wob, v => console.log(v))        // a plain function is the destination: called on change
//   play(wob, freq).loop()                // loop() | loop(3) | loop('bounce'); .stop()
//   osc(wob) ... wob.fire()               // a series is a function too: it plays into itself
//   cue(1, wob)                           // Alt+1 fires it; cue(2, () => ...) runs anything
//   cue(1, () => { play(a, f); play(b, g) }, { loop: true, beats: 4, quant: 4 })
//                                         // what a cue starts is one phrase, as long as its longest play:
//                                         //   loop   it repeats, every play together; a press while it runs stops it
//                                         //   beats  it is stretched to that many beats, and follows bpm
//                                         //   quant  it starts at the next multiple of that many beats; 'song': it starts
//                                         //          when the song does (song('start'), from a MIDI Start) and stops with it
//                                         //   note, channel   read by the midi extension: that note fires the cue
//   yield play(wob, freq)                 // a player is a wait: it is ready when it ends
//   yield cue(1)                          // and so is a cue: ready at the next press
//
// Three things: a series is data and never changes (fit, fast, smooth, ease, loop give copies that
// share the points); a param is where values land; a player joins them and owns the clock and the
// loop, so one series can be in several places at once.
//
// A value is a number, or a string '+0.1' / '-0.1' for a step from the value before. A loop goes
// back to the second point: the first is the start value and its gap a lead-in. When every point
// of the cycle is a delta the loop climbs instead of repeating.

import easing from '../../src/lib/easing-functions.js'

const isFn = (x) => typeof x === 'function'

// ---- the data ----

function readPoints (points) {
  const T = []; const V = []; const D = []
  let t = 0; let v = 0; let first = true
  const n = points ? points.length - (points.length % 2) : 0
  for (let i = 0; i < n; i += 2) {
    const gap = Number(points[i]); const raw = points[i + 1]
    const delta = typeof raw === 'string' && /^\s*[+-]/.test(raw)
    const num = Number(raw)
    if (!(gap >= 0) || Number.isNaN(num) || raw === null || raw === '') continue   // a bad point is left out
    t += gap
    v = delta && !first ? v + num : num
    T.push(t); V.push(v); D.push(delta && !first)
    first = false
  }
  if (!T.length) { T.push(0); V.push(0); D.push(false) }
  let drift = 0
  if (T.length > 1 && D.slice(1).every(Boolean)) drift = V[V.length - 1] - V[0]
  let min = Infinity; let max = -Infinity
  for (const x of V) { if (x < min) min = x; if (x > max) max = x }
  return { T, V, drift, min, max }
}

// last index in arr[lo..hi] whose value is <= x, or lo - 1
function lastAtOrBefore (arr, x, lo, hi) {
  let a = lo; let b = hi; let found = lo - 1
  while (a <= b) {
    const m = (a + b) >> 1
    if (arr[m] <= x) { found = m; a = m + 1 } else b = m - 1
  }
  return found
}

function between (v0, v1, f, glide) {
  if (!glide) return v0
  return v0 + (v1 - v0) * glide(f < 0 ? 0 : f > 1 ? 1 : f)
}

// The value t seconds after the start. loop: false | true | a count | 'bounce'. Returns [value, done].
function sample (st, seconds, loop) {
  const { T, V, drift } = st.data
  const n = T.length; const t0 = T[0]; const end = T[n - 1]; const L = end - t0
  const t = seconds * st.rate
  const once = (x) => {
    if (x < t0) return V[0]
    const i = lastAtOrBefore(T, x, 0, n - 1)
    if (i >= n - 1) return V[n - 1]
    return between(V[i], V[i + 1], (x - T[i]) / (T[i + 1] - T[i]), st.glide)
  }
  let v; let done = false
  if (loop && loop.span > 0) {
    // a phrase: the whole of 0..span goes round, lead-in included, so plays of different lengths
    // stay together. Before a pass's first point the value is the one the pass before ended on.
    const S = Math.max(loop.span * st.rate, end)
    const k = Math.floor(t / S); const p = t - k * S
    if (loop.count && k >= loop.count) { v = V[n - 1]; done = true }
    else if (k > 0 && p < t0) v = between(V[n - 1], V[0], t0 > 0 ? p / t0 : 1, st.glide)
    else v = once(p)
  } else if (!loop || n < 2 || !(L > 0)) {
    v = once(t); done = t >= end
  } else if (loop === 'bounce') {
    if (t <= t0) v = V[0]
    else { const p = (t - t0) % (2 * L); v = once(t0 + (p <= L ? p : 2 * L - p)) }
  } else if (t < end) {
    v = once(t)
  } else {
    const k = Math.floor((t - t0) / L)                    // passes behind us, 1 or more
    if (loop !== true && k >= loop) {
      v = V[n - 1] + drift * (loop - 1); done = true
    } else {
      const p = (t - t0) - k * L                          // place in this pass; points 1..n-1 sit at T[i] - t0
      const lift = drift * k
      const i = lastAtOrBefore(T, p + t0, 1, n - 1)       // 0 when before the pass's first point
      const fromV = i < 1 ? V[n - 1] + drift * (k - 1) : V[i] + lift
      const fromT = i < 1 ? 0 : T[i] - t0
      if (i >= n - 1) v = fromV
      else v = between(fromV, V[i + 1] + lift, (p - fromT) / (T[i + 1] - t0 - fromT), st.glide)
    }
  }
  return [st.a * v + st.b, done]
}

// ---- the instance: one clock, its players and its cues ----

export function createPlay ({ now, bpm = () => 60, beat = null, warn = (...a) => console.warn('[play]', ...a) } = {}) {
  if (!isFn(now)) throw new Error('createPlay needs now(): the clock, in seconds')
  const players = new Set()
  const cues = new Map()   // number -> { presses, handler, opts, live: [players], due: beat | null }
  const tempo = () => { const b = Number(bpm()); return b > 0 ? b : 60 }
  const beatNow = () => (isFn(beat) ? beat() : now() * tempo() / 60)   // where the host's beat grid is
  let making = null        // the players a cue's handler is starting, while it runs
  // Whose a player or a cue is: the evaluation that made it (see begin and sweep below).
  let evaluation = 0       // the latest evaluation's number
  let acting = null        // while a cue's handler runs: the evaluation the cue belongs to
  const cueWatchers = new Set()   // told of every cue that starts or is stopped by a press (a recorder); they outlive reset()
  const tellCue = (n, what) => { for (const fn of [...cueWatchers]) { try { fn(n, what) } catch (err) { warn('a cue watcher threw', err) } } }

  function param (value = 0) {
    const p = () => p.value
    p.value = value
    p.set = (v) => { p.value = v; return p }
    p.valueOf = () => p.value   // so a param does arithmetic inside a function: osc(() => p * 2)
    p.isParam = true
    return p
  }

  function makeSeries (st) {
    let own = null   // where it lands when used as a function: made on first use
    const s = () => s.param.value
    Object.defineProperty(s, 'param', { get: () => own || (own = param(sample(st, 0, false)[0])) })
    s.valueOf = () => s.param.value   // as a param: osc(() => wob * 2)
    s.isSeries = true
    s.at = (seconds, loop = st.loop) => sample(st, seconds, loop)[0]
    s.sample = (seconds, loop = st.loop) => sample(st, seconds, loop)     // [value, done]
    s.loops = () => st.loop
    s.duration = (st.data.T[st.data.T.length - 1]) / st.rate            // one pass, lead-in included
    s.count = st.data.T.length                                            // points (a function's own length cannot be set)
    const copy = (change) => makeSeries({ ...st, ...change })
    s.fast = (n = 1) => (n > 0 ? copy({ rate: st.rate * n }) : s)
    s.smooth = () => copy({ glide: easing.linear })
    s.ease = (e = 'linear') => {
      const f = isFn(e) ? e : easing[e]
      if (!f) { warn('no easing called ' + e + '; using linear') }
      return copy({ glide: f || easing.linear })
    }
    s.step = () => copy({ glide: null })
    s.loop = (how = true) => copy({ loop: how })
    s.fit = (low = 0, high = 1) => {
      const { min, max } = st.data
      const lo = st.a * min + st.b; const hi = st.a * max + st.b          // where the points sit now
      const k = hi === lo ? 0 : (high - low) / (hi - lo)
      return copy({ a: st.a * k, b: (st.b - lo) * k + low })
    }
    s.fire = (fn) => play(s, s.param, fn)
    s.stop = () => { for (const p of players) if (p.dest === s.param) p.stop(); return s }
    return s
  }

  function series (points, options = {}) {
    if (points && points.isSeries) return points
    let s = makeSeries({ data: readPoints(points), rate: 1, glide: null, loop: false, a: 1, b: 0 })
    if (options.loop) s = s.loop(options.loop)
    if (options.glide && options.glide !== 'step') s = s.ease(options.glide)
    return s
  }

  function step (p) {
    let t = now() - p.start
    if (p.phrase && p.phrase.beats) {   // stretched to beats: the place moves on at today's tempo, so a change of bpm bends it without a jump
      const n = now()
      p.pos += (n - p.at) * p.phrase.span / (p.phrase.beats * 60 / tempo()); p.at = n
      t = p.pos
    }
    const [raw, done] = p.series.sample(t, p.how)
    let out = raw
    if (p.fn) {
      try { out = p.fn(raw, t, p) } catch (err) { if (!p.warned) { p.warned = true; warn('a play function threw; passing the value through', err) } }
    }
    p.value = out
    if (p.dest.isParam) p.dest.set(out)
    else if (out !== p.last) {
      try { p.dest(out, t, p) } catch (err) { if (!p.warned) { p.warned = true; warn('a play destination threw', err) } }
    }
    p.last = out
    if (done) { p.done = true; players.delete(p) }
  }

  /** play(series, destination, fn): destination a param, a series (its own value), a function, or nothing (the series itself). */
  function play (source, dest, fn) {
    const s = series(source)
    if (dest === undefined || dest === null) dest = s.param
    else if (dest.isSeries) dest = dest.param
    else if (!isFn(dest)) { warn('play: the destination is not a param or a function; playing into the series itself'); dest = s.param }
    const p = {
      owner: acting ?? evaluation,
      series: s, dest, fn: isFn(fn) ? fn : null, start: now(), at: now(), pos: 0, phrase: null, how: s.loops(), done: false, stopped: false, value: undefined, last: undefined, warned: false,
      loop (how = true) { p.how = how; if (p.done && !p.stopped) { p.done = false; players.add(p) } return p },
      stop () { p.stopped = p.done = true; players.delete(p); return p },
      ready: () => p.done && p,
    }
    // one player to a param: a new play takes it over (so firing again starts again)
    if (dest.isParam) for (const q of players) if (q.dest === dest) q.stop()
    players.add(p)
    if (making) making.push(p)   // a cue's phrase: stepped when the cue has set it up
    else step(p)
    return p
  }

  /** Step every player to now, and start the cues that were waiting for their beat. Call once a frame, before the sketch's sequence is stepped. */
  function tick () {
    for (const [n, c] of cues) if (c.due !== null && beatNow() >= c.due) { c.due = null; launch(n, c) }
    for (const p of [...players]) if (!p.done) step(p)
  }

  /**
   * cue(n, thing, options): thing a series (fired), a function (called), or nothing. The result is a
   * wait: ready when the cue next starts. options { loop, beats, quant } make what it starts a phrase
   * (see the top of this file). A number defined again belongs to the new thing, and what the old
   * one had going stops: the key means one thing, and a press must not start the new phrase over
   * an old loop that no press could then reach.
   */
  function cue (n, thing, options) {
    let c = cues.get(n)
    if (!c) cues.set(n, c = { presses: 0, handler: null, opts: {}, live: [], due: null, owner: acting ?? evaluation })
    if (thing !== undefined) {
      c.owner = acting ?? evaluation
      const was = c.live.some(p => !p.done)
      for (const p of c.live) p.stop()
      c.live = []
      if (was) tellCue(n, 'stop')
      c.handler = thing; c.opts = (options && typeof options === 'object') ? options : {}; c.due = null
    }
    const seen = c.presses
    return { cue: n, ready: () => c.presses > seen && { cue: n } }
  }

  // The cue starts: its handler runs, and the players it makes become one phrase when the cue asks for one.
  function launch (n, c) {
    c.presses++
    const h = c.handler; const o = c.opts
    const made = making = []
    const was = acting; acting = c.owner   // what the handler starts (players, a chain it puts on an output) is its evaluation's
    try {
      if (h && h.isSeries) h.fire()
      else if (isFn(h)) h(n)
    } catch (err) { warn('cue ' + n + ' threw', err) }
    acting = was
    making = null
    const span = Math.max(0, ...made.map(p => p.series.duration))
    const beats = o.beats > 0 ? o.beats : 0
    if (span > 0 && (o.loop || beats)) {
      for (const p of made) {
        p.phrase = { span, beats }
        if (o.loop) p.how = { span, count: o.loop === true ? 0 : Number(o.loop) || 0 }
        else if (beats) p.how = { span, count: 1 }   // a one-shot holds to the end of the phrase, so every play ends together
      }
    }
    c.live = made
    for (const p of made) if (!p.done) step(p)
    tellCue(n, 'start')
  }

  /**
   * A cue pressed, from a key or from anywhere (a pad, a script). False when nothing listens for n.
   * { immediate: true } starts it now whatever its quant says: a recorded press, played back at
   * the moment the cue started.
   */
  function press (n, { immediate = false } = {}) {
    const c = cues.get(n)
    if (!c) return false
    const o = c.opts
    // a looping phrase still going: this press stops it (and a start still waiting for its beat is called off)
    if (o.loop && (c.due !== null || c.live.some(p => !p.done))) {
      const was = c.live.some(p => !p.done)
      c.due = null; for (const p of c.live) p.stop(); c.live = []
      if (was) tellCue(n, 'stop')
      return true
    }
    const q = o.quant > 0 && !immediate ? o.quant : 0
    if (q) {
      const b = beatNow()
      const next = Math.ceil(b / q - 1e-6) * q
      if (next > b + 1e-6) { c.due = next; return true }
    }
    launch(n, c)
    return true
  }

  /**
   * The song started or stopped (a MIDI Start or Stop, told by the host). Cues with quant 'song'
   * start, from the top if they were going; at the stop their loops end. A press still plays one by hand.
   */
  function song (what) {
    for (const [n, c] of cues) {
      if (c.opts.quant !== 'song') continue
      const was = c.live.some(p => !p.done)
      for (const p of c.live) p.stop()
      c.live = []; c.due = null
      if (what === 'start') launch(n, c)
      else if (was) tellCue(n, 'stop')
    }
  }

  /** onCue((n, 'start' | 'stop') => ...): told when a cue starts (at its beat, if it waited) and when a press or the song's end stops its loop. Returns the way to stop being told. */
  function onCue (fn) { cueWatchers.add(fn); return () => cueWatchers.delete(fn) }

  /** Is cue n going: 'waiting' for its beat, 'playing' (what it started has not ended), or false. */
  function state (n) {
    const c = cues.get(n)
    if (!c) return false
    return c.due !== null ? 'waiting' : c.live.some(p => !p.done) ? 'playing' : false
  }

  /** Alt+0..9 are cues 0..9 and with Shift 10..19 (Shift+Alt+0 is cue 10), by the physical key. A key no cue listens for passes through. (Until 2026-12-10 Alt+0 was cue 10 and there was no key for cue 0.) */
  function onKey (e) {
    if (!e.altKey || e.ctrlKey || e.metaKey || e.repeat) return false
    const m = /^Digit(\d)$/.exec(e.code || '')
    if (!m) return false
    const n = +m[1] + (e.shiftKey ? 10 : 0)
    if (!press(n)) return false
    if (e.preventDefault) e.preventDefault()
    if (e.stopPropagation) e.stopPropagation()
    return true
  }

  function attachKeys (target) {
    if (!target || !target.addEventListener) return () => {}
    target.addEventListener('keydown', onKey, true)
    return () => target.removeEventListener('keydown', onKey, true)
  }

  function stopAll () { for (const p of [...players]) p.stop(); for (const c of cues.values()) { c.due = null; c.live = [] } }
  /** A new sketch: nothing playing, no cues. */
  function reset () { stopAll(); cues.clear() }

  // ---- how long players and cues live ----
  // They belong to the evaluation that made them, and go when it has nothing left on screen: when
  // it is no longer the latest evaluation and the last chain it put on an output has been replaced.
  // So a sketch evaluated again takes the place of its earlier self (one copy of its series plays,
  // not two), a chain left running on an output nobody has written since keeps what animates it
  // and the cues that play into it, and nothing lingers without a picture. reset() is the host's
  // full clear (hush).
  /** A new evaluation begins: what is made from here on is its own. Returns its number. */
  function begin () { return ++evaluation }
  /** Whose is what is being made right now: the evaluation of the cue whose handler is running, else the latest. A host marks the chains it installs with it. */
  const owner = () => acting ?? evaluation
  /** The host says, once a frame, which evaluations have a chain on an output or one on its way there (`live`, a Set of their numbers). The others, but for the latest, are let go. */
  function sweep (live) {
    const gone = new Set()
    for (const p of players) if (p.owner !== evaluation && !live.has(p.owner)) gone.add(p.owner)
    for (const c of cues.values()) if (c.owner !== evaluation && !live.has(c.owner)) gone.add(c.owner)
    for (const o of gone) retire(o)
  }
  function retire (o) {
    for (const p of [...players]) if (p.owner === o) p.stop()
    for (const [n, c] of [...cues]) {
      if (c.owner !== o) continue
      const was = c.live.some(p => !p.done)
      for (const p of c.live) p.stop()
      cues.delete(n)
      if (was) tellCue(n, 'stop')
    }
  }

  return { series, param, play, cue, press, onCue, song, state, onKey, attachKeys, tick, stopAll, reset, begin, owner, sweep, players, cues, beat: beatNow }
}
