// A herder gesture as strips on a timeline, and back.
//
// A gesture is knob moves as they were played: `events` of [milliseconds, knob, value] over `len`
// milliseconds, looped. Playback is stepwise: each value is set when its time comes and holds.
// A timeline of strips (~/hydrastuff/strips) wants one track a knob: { id, points: [{ t, v }] }
// in seconds.
//
// Each track is given a point at 0 and one at the gesture's end, both the knob's last value: what
// a loop has there (the last move holds over the join until the first one of the next lap). So a
// strip shows what plays from end to end, and the gesture's length survives an edit that leaves a
// knob's moves short of it. Played, the two add nothing: they set the value the knob already has.

/** events + len -> tracks. `info(knob)` adds what the host knows of a knob ({ min, max, int, label }). */
export function gestureTracks ({ events = [], len = 0 } = {}, info = () => ({})) {
  const by = new Map()
  for (const e of events) {
    if (!Array.isArray(e) || !Number.isFinite(e[0]) || !Number.isFinite(e[2])) continue
    if (!by.has(e[1])) by.set(e[1], [])
    by.get(e[1]).push({ t: Math.max(0, e[0]) / 1000, v: e[2] })
  }
  const end = Math.max(0, len) / 1000
  const tracks = []
  for (const [k, pts] of by) {
    pts.sort((a, b) => a.t - b.t)
    const last = pts[pts.length - 1].v
    if (pts[0].t > 0) pts.unshift({ t: 0, v: last })
    if (pts[pts.length - 1].t < end) pts.push({ t: end, v: last })
    tracks.push({ id: k, label: k, points: pts, glide: 'step', ...info(k) })
  }
  return tracks
}

/** tracks -> { events, len }: every point an event, in time order; the length is the last point's time. */
export function tracksGesture (tracks = []) {
  const events = []
  let len = 0
  for (const tr of tracks) {
    for (const p of tr.points || []) {
      if (!Number.isFinite(p.t) || !Number.isFinite(p.v)) continue
      const t = Math.max(0, Math.round(p.t * 1000))
      events.push([t, tr.id, +p.v.toFixed(5)])
      if (t > len) len = t
    }
  }
  events.sort((a, b) => a[0] - b[0])
  return { events, len }
}
