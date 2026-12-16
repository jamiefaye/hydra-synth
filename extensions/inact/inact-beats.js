/**
 * Waits counted in beats, for a player of InAct files whose times are in beats (`//+ 16b`).
 * Pure: the host says what beat it is and what the tempo is; timers are setTimeout's or a test's.
 *
 *   const waits = createBeatWaits({ beat: () => clock.beat(now), bpm: () => clock.bpm })
 *   const h = waits.after(16, fn)            // fn when 16 beats have gone by
 *   waits.left(h)                            // beats still to go
 *   waits.cancel(h)
 *
 * A wait is over when the count passes a beat number, not when a timer made of seconds runs
 * out: nothing adds up from one wait to the next, and a tempo that changes on the way is followed.
 * A wait of a whole number of beats ends on a beat (`grid`: 1; 4 would be a bar of four), so a
 * show started anywhere falls onto the beat with its first such scene and stays on it; a wait
 * with a part of a beat in it ends where it ends. `from` is the beat to count from when that
 * is not now (a scene's cues count from where the scene came up).
 *
 * The count may jump: a song starts and it is 0 again, or its position is moved. What a wait
 * had left then is counted on from the new number; nothing is fired late or all at once.
 */
export const onGrid = (beats, grid = 1) => grid > 0 && Math.abs(beats / grid - Math.round(beats / grid)) < 1e-6
export const toGrid = (beat, grid = 1) => (grid > 0 ? Math.round(beat / grid) * grid : beat)

export function createBeatWaits ({ beat, bpm, grid = 1, setTimer = setTimeout, clearTimer = clearTimeout, now = () => Date.now(), look = 250 } = {}) {
  const live = new Set()
  const tempo = () => { const b = Number(typeof bpm === 'function' ? bpm() : bpm); return b > 0 ? b : 0 }
  const step = (h) => {
    h.id = null
    const b = beat(); const t = now()
    const due = Math.max(0, (t - h.t) * tempo() / 60000)        // beats that should have gone by since the last look
    if (b - h.b < -0.05 || b - h.b > due * 2 + 1) {             // the count jumped: go on from the new number
      const left = Math.max(0, h.target - h.b - due)             // as it stands now: the beats since the last look are gone too
      h.target = h.snap ? toGrid(b + left, grid) : b + left
    }
    h.b = b; h.t = t
    if (b >= h.target - 1e-3) { live.delete(h); h.fn(); return }
    const per = tempo() > 0 ? 60000 / tempo() : 0
    h.id = setTimer(() => step(h), per > 0 ? Math.max(1, Math.min(look, (h.target - b) * per)) : look)
  }
  return {
    /** fn after `beats` beats. `snap` (by default: when the wait is whole steps of the grid) ends it on the grid. */
    after (beats, fn, { from, snap = onGrid(beats, grid) } = {}) {
      const b = beat()
      const target = (from === undefined ? b : from) + Math.max(0, beats)
      const h = { fn, snap, target: snap ? toGrid(target, grid) : target, b, t: now(), id: null }
      live.add(h)
      step(h)
      return h
    },
    cancel (h) {
      if (!h) return
      if (h.id !== null) clearTimer(h.id)
      h.id = null
      live.delete(h)
    },
    /** Beats a wait has yet to go (0 when it is over or was called off). */
    left: (h) => (h && live.has(h) ? Math.max(0, h.target - beat()) : 0),
    get count () { return live.size },
  }
}
