/**
 * MIDI clock, followed: tempo from the pulses (24 a beat), the beat from Start, and the song's
 * start and stop as events. Pure: bytes and times in, numbers out; the adapter feeds it every
 * realtime message from every input.
 *
 *   const clock = createClockFollower()
 *   clock.feed([0xf8], timeMs, 'IAC Driver Bus 1')
 *   clock.on(ev => ...)        // { type: 'start' | 'continue' | 'stop' | 'tempo', bpm, source }
 *   clock.bpm                  // smoothed; 0 before the first second of pulses
 *   clock.beat(timeMs)         // beats since Start, with the fraction since the last pulse
 *   clock.following(timeMs)    // a song is running and its pulses are arriving
 *
 * Start says the next pulse is beat 0. Song position (0xf2) moves the count: it is in sixteenths.
 * One port is the source: the first to send; another takes over only when that one has been
 * silent for two seconds, so two clocks at once do not fight.
 */
const PPQ = 24
const WINDOW = 48        // pulses the tempo is taken over: two beats
const SILENT = 2000      // ms without a pulse before another port may be the source
const FRESH = 500        // ms without a pulse before the clock counts as gone

export function createClockFollower () {
  const listeners = new Set()
  const times = []         // the last pulses' times
  let source = null
  let last = -Infinity     // time of the last pulse
  let pulses = 0           // since Start
  let primed = false       // Start seen: the next pulse is 0
  let running = false
  let bpm = 0; let told = 0
  const emit = (type) => { for (const fn of [...listeners]) { try { fn({ type, bpm, source }) } catch (e) { console.warn('[midi] clock listener:', e) } } }

  const clock = {
    feed (data, t, port = null) {
      if (!data || !data.length) return false
      const st = data[0]
      if (st !== 0xf8 && st !== 0xfa && st !== 0xfb && st !== 0xfc && st !== 0xf2) return false
      if (source !== null && port !== source && t - last < SILENT) return true   // another clock while ours is alive: not followed
      if (port !== source) { source = port; times.length = 0 }
      if (st === 0xf8) {
        if (times.length && t - last > SILENT) times.length = 0   // it stopped and came back: the old tempo is no guide
        times.push(t); if (times.length > WINDOW + 1) times.shift()
        last = t
        if (primed) { primed = false; pulses = 0 } else if (running) pulses++
        if (times.length > PPQ) {
          const per = (t - times[0]) / (times.length - 1)
          if (per > 0) bpm = 60000 / (per * PPQ)
          if (Math.abs(bpm - told) > 0.05) { told = bpm; emit('tempo') }
        }
      } else if (st === 0xfa) { running = true; primed = true; pulses = 0; emit('start') }
      else if (st === 0xfb) { running = true; emit('continue') }
      else if (st === 0xfc) { running = false; primed = false; emit('stop') }
      else if (st === 0xf2 && data.length >= 3) pulses = ((data[1] & 0x7f) | ((data[2] & 0x7f) << 7)) * 6
      return true
    },
    get bpm () { return bpm },
    get running () { return running },
    get source () { return source },
    /** Pulses are arriving (whether or not a song is running): the tempo can be trusted. */
    fresh: (t) => t - last < FRESH && bpm > 0,
    following: (t) => running && !primed && t - last < FRESH,
    beat (t) {
      if (primed) return 0
      const per = bpm > 0 ? 60000 / (bpm * PPQ) : 0
      const part = running && per > 0 ? Math.min(1, Math.max(0, (t - last) / per)) : 0
      return (pulses + part) / PPQ
    },
    on (fn) { listeners.add(fn); return () => listeners.delete(fn) },
  }
  return clock
}
