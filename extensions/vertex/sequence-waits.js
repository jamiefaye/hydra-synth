// What a sketch's top-level `yield` means. The host (createHydra's generatorTick) turns each
// yielded value into a wait and asks it every frame whether the sequence may go on:
//
//   yield 2                       two seconds of Hydra time (as before)
//   yield                         a moment (10 ms, as before)
//   yield () => a.fft[0] > 0.8    until the function answers truthy; called each frame with
//                                 (elapsed, time)
//   yield thing                   anything with a ready(time, elapsed) method: until it answers truthy
//
// What ended the wait comes back as the yield's value: `const why = yield thing`. A number gives
// the seconds that really passed. For a promise use `await`, not `yield`: an async generator
// awaits what it yields and the host sees only the settled value, as if that had been yielded.
//
// The show must go on: a value nobody knows, or a test that throws, lets the sequence carry on at
// the next frame with a line in the console, once.
//
// Only the sketch's own top level is read this way. A generator a sketch makes and drives itself
// is plain JavaScript and never comes through here.

const MOMENT = 0.010

/** True for anything carrying a ready() method: a wait made by hand, or (later) a player or a cue. */
export function isWait (value) {
  return value != null && (typeof value === 'object' || typeof value === 'function') && typeof value.ready === 'function'
}

/**
 * Turn a yielded value into { ready(time) -> falsy | what to hand back }.
 * `now` is Hydra time at the yield; `warn(message, err)` is called at most once per wait.
 */
export function makeWait (value, now, warn = () => {}) {
  if (value === undefined || value === null) return timed(MOMENT, now)
  if (typeof value === 'number' && !Number.isNaN(value)) return timed(value, now)   // Infinity holds until the next eval or halt()
  let test
  if (isWait(value)) test = (time) => value.ready(time, time - now)
  else if (typeof value === 'function') test = (time) => value(time - now, time)
  else {
    warn('yield of ' + describe(value) + ' is not a wait; carrying on')
    return { ready: () => true }
  }
  return {
    ready (time) {
      try {
        return test(time)
      } catch (err) {
        warn('a yielded wait threw; carrying on', err)
        return true
      }
    },
  }
}

function timed (seconds, now) {
  const until = now + seconds
  return { ready: (time) => time >= until && Math.max(time - now, Number.MIN_VALUE) }   // never 0: 0 would read as "not yet"
}

function describe (value) {
  if (Array.isArray(value)) return 'an array'
  if (typeof value === 'string') return 'the string ' + JSON.stringify(value.length > 24 ? value.slice(0, 24) + '...' : value)
  return typeof value === 'object' ? 'an object' : 'a ' + typeof value
}

/**
 * any(8, cue(1), () => ...): the first of several waits; what it answered comes back (so after
 * `const why = yield any(8, cue(1))`, why.cue says the key won and a number says the time ran out).
 */
export function any (...things) {
  let waits = null
  return {
    ready (time, elapsed) {
      if (!waits) waits = things.map(t => makeWait(t, time - elapsed))
      for (const w of waits) { const why = w.ready(time); if (why) return why }
      return false
    },
  }
}

/** all(playerA, playerB, 2): every one of several waits; an array of what each answered comes back. */
export function all (...things) {
  let waits = null; let answers = null
  return {
    ready (time, elapsed) {
      if (!waits) { waits = things.map(t => makeWait(t, time - elapsed)); answers = things.map(() => undefined) }
      let left = 0
      waits.forEach((w, i) => { if (answers[i] === undefined) { const why = w.ready(time); if (why) answers[i] = why; else left++ } })
      return left === 0 && answers
    },
  }
}
