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
  if (!loop || n < 2 || !(L > 0)) {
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

export function createPlay ({ now, warn = (...a) => console.warn('[play]', ...a) } = {}) {
  if (!isFn(now)) throw new Error('createPlay needs now(): the clock, in seconds')
  const players = new Set()
  const cues = new Map()   // number -> { presses, handler }

  function param (value = 0) {
    const p = () => p.value
    p.value = value
    p.set = (v) => { p.value = v; return p }
    p.isParam = true
    return p
  }

  function makeSeries (st) {
    let own = null   // where it lands when used as a function: made on first use
    const s = () => s.param.value
    Object.defineProperty(s, 'param', { get: () => own || (own = param(sample(st, 0, false)[0])) })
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
    const t = now() - p.start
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
      series: s, dest, fn: isFn(fn) ? fn : null, start: now(), how: s.loops(), done: false, stopped: false, value: undefined, last: undefined, warned: false,
      loop (how = true) { p.how = how; if (p.done && !p.stopped) { p.done = false; players.add(p) } return p },
      stop () { p.stopped = p.done = true; players.delete(p); return p },
      ready: () => p.done && p,
    }
    // one player to a param: a new play takes it over (so firing again starts again)
    if (dest.isParam) for (const q of players) if (q.dest === dest) q.stop()
    players.add(p)
    step(p)
    return p
  }

  /** Step every player to now. Call once a frame, before the sketch's sequence is stepped. */
  function tick () {
    for (const p of [...players]) if (!p.done) step(p)
  }

  /** cue(n, thing): thing a series (fired), a function (called), or nothing. The result is a wait: ready at the next press. */
  function cue (n, thing) {
    let c = cues.get(n)
    if (!c) cues.set(n, c = { presses: 0, handler: null })
    if (thing !== undefined) c.handler = thing
    const seen = c.presses
    return { cue: n, ready: () => c.presses > seen && { cue: n } }
  }

  /** A cue pressed, from a key or from anywhere (a pad, a script). False when nothing listens for n. */
  function press (n) {
    const c = cues.get(n)
    if (!c) return false
    c.presses++
    const h = c.handler
    try {
      if (h && h.isSeries) h.fire()
      else if (isFn(h)) h(n)
    } catch (err) { warn('cue ' + n + ' threw', err) }
    return true
  }

  /** Alt+1..9, 0 are cues 1..10 (Shift: 11..20), by the physical key. A key no cue listens for passes through. */
  function onKey (e) {
    if (!e.altKey || e.ctrlKey || e.metaKey || e.repeat) return false
    const m = /^Digit(\d)$/.exec(e.code || '')
    if (!m) return false
    const n = (+m[1] || 10) + (e.shiftKey ? 10 : 0)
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

  function stopAll () { for (const p of [...players]) p.stop() }
  /** A new sketch: nothing playing, no cues. */
  function reset () { stopAll(); cues.clear() }

  return { series, param, play, cue, press, onKey, attachKeys, tick, stopAll, reset, players, cues }
}
