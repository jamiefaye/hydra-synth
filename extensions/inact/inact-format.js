/**
 * The InAct file, read and written. Pure text in, entries out and back, so the format lives in
 * one place (hyg's player and this extension's both use it).
 *
 *   //+ 24.5 mark 3 2026-12-04T10:00:00.000Z     a sketch's header: seconds it stays, then any of
 *   //@ cue 1 at 3.42                             `key`, `mark`; the rest is for people
 *   //@ cue 2 at 8.1
 *   osc(10).out()
 *                                                 three or more blank lines (or a ---- line) end a sketch
 *
 * A `//@ cue N at T` line says cue N was pressed T seconds after the sketch came up: the player
 * presses it again then. Such lines belong to the sketch they are in, wherever in it they stand.
 * To a reader that does not know them they are comments in the sketch, so an older player shows
 * the sketch as before and simply plays no cues.
 *
 * A `//@ fx NAME SECONDS` line says how the sketch arrives: by the transition of that name, over
 * that many seconds (`//@ fx cut`, `//@ fx dissolve 0.5`, `//@ fx iris`: the transition's own
 * length). What stands after the seconds is kept as written, for arguments to come. The last such
 * line of a sketch is the one. A host takes a transition only for a `key` scene; an older player
 * reads the line as a comment and cuts.
 *
 * An entry: { dur, mark, key, sketch, cues: [{ n, at }] }, and `fx: { name, dur?, args? }` when it
 * has such a line. dur 0 means "the player's default".
 */
const CUE_RE = /^\/\/@\s*cue\s+(\d+)\s+at\s+(-?\d+(?:\.\d+)?)\s*$/
const FX_RE = /^\/\/@\s*fx\s+([^\s\d][^\s]*)(?:\s+(\d+(?:\.\d+)?))?(?:\s+(\S.*?))?\s*$/

/** `//@ fx ...` as { name, dur?, args? }, or null when the line is not one. */
export function readFx (line) {
  const m = FX_RE.exec(String(line))
  if (!m) return null
  const fx = { name: m[1] }
  if (m[2] !== undefined) fx.dur = Number(m[2])
  if (m[3]) fx.args = m[3]
  return fx
}
/** An entry's fx as the words after `//@ fx `. */
export function fxWords (fx) {
  return [fx.name, fx.dur >= 0 ? String(Math.round(fx.dur * 1000) / 1000) : '', fx.args || ''].filter(Boolean).join(' ')
}

export function parseInAct (text) {
  const out = []
  const lines = String(text).split(/\r\n|\n/)
  const noHead = () => ({ dur: 0, mark: false, key: false })
  let working = []; let cues = []; let fx = null; let runL = 0
  // a //+ line belongs to the sketch below it. head: what the last //+ line said, waiting for
  // that sketch's first line; info: the same for the sketch being gathered
  let head = noHead(); let info = noHead()
  const push = () => {
    const ent = { dur: info.dur, mark: info.mark, key: info.key, sketch: working.join('\n'), cues: cues.sort((a, b) => a.at - b.at) }
    if (fx) ent.fx = fx
    out.push(ent)
    working = []; cues = []; fx = null
  }
  for (const ln of lines) {
    if (ln.trim() === '' || ln.startsWith('----')) { runL++; continue }
    if (ln.startsWith('//+')) {
      let rest = ln.substring(3).trim()
      if (rest.startsWith('dur=')) rest = rest.substring(4).trim()
      const tokens = rest.split(' ')
      head = noHead()
      if (tokens.length > 0) { const dur = Number.parseFloat(tokens[0]); head.dur = isNaN(dur) ? 1.0 : dur }
      for (let i = 1; i < tokens.length; ++i) { if (tokens[i] === 'key') head.key = true; else if (tokens[i] === 'mark') head.mark = true }
      continue
    }
    if (runL >= 3 && working.length > 0) push()
    const cue = CUE_RE.exec(ln)
    if (cue) {   // the sketch's, not part of its text; before any code it still begins the entry
      if (working.length === 0 && cues.length === 0 && !fx) { info = head; head = noHead() }
      cues.push({ n: Number(cue[1]), at: Math.max(0, Number(cue[2])) })
      runL = 0
      continue
    }
    const how = readFx(ln)
    if (how) {   // the sketch's, as a cue line is
      if (working.length === 0 && cues.length === 0 && !fx) { info = head; head = noHead() }
      fx = how
      runL = 0
      continue
    }
    if (working.length === 0 && cues.length === 0 && !fx) { info = head; head = noHead() }
    runL = 0
    working.push(ln)
  }
  if (working.length > 0) push()   // cue lines with no sketch under them belong to nothing
  return out
}

/**
 * Sketches from somewhere else, as entries: what a paste into a show is read with. It takes
 *   InAct text (headers, cue lines, several sketches three blank lines apart),
 *   a bare sketch (one entry, on the player's default time),
 *   Hydra links, one or many (`https://hydra.ojack.xyz/?code=...`: the sketch is in the link),
 *   the archive form, a line of JSON per sketch with its text in `code` as base64.
 * What cannot be read is passed over; nothing readable gives [].
 */
export function readPasted (text) {
  const src = String(text || '')
  const plain = (code) => {
    try { return decodeURIComponent(atob(code.replace(/ /g, '+'))) } catch (e) { return null }
  }
  const entry = sketch => ({ dur: 0, mark: false, key: false, sketch: sketch.replace(/\s+$/, ''), cues: [] })
  const lines = src.split(/\r\n|\n/).map(l => l.trim()).filter(Boolean)
  if (lines.length && lines.every(l => l.startsWith('{'))) {
    const out = []
    for (const l of lines) {
      try { const code = JSON.parse(l).code; const s = typeof code === 'string' ? plain(code) : null; if (s && s.trim()) out.push(entry(s)) } catch (e) { /* not a line of the archive */ }
    }
    if (out.length) return out
  }
  const words = src.split(/\s+/).filter(Boolean)
  if (words.length && words.every(w => /^https?:\/\//.test(w))) {
    const out = []
    for (const w of words) {
      try { const code = new URL(w).searchParams.get('code'); const s = code ? plain(code) : null; if (s && s.trim()) out.push(entry(s)) } catch (e) { /* not a link */ }
    }
    return out
  }
  return parseInAct(src)
}

const secs = (t) => String(Math.round(t * 1000) / 1000)

/**
 * Entries as text. An entry may carry `timeStamp` (ms, a recording): its time is then the gap to
 * the next entry's (0 for the last), and the header ends with its number and the date, as it always has.
 */
export function writeInAct (entries) {
  const buf = []
  entries.forEach((ent, i) => {
    let dT
    if (ent.timeStamp) {
      dT = i < entries.length - 1 ? Math.max(0, entries[i + 1].timeStamp - ent.timeStamp) / 1000 : 0
    } else dT = ent.dur > 0 ? ent.dur : 0   // 0: the player's default, as it was read
    let head = '//+ ' + dT
    if (ent.key) head += ' key'
    if (ent.mark) head += ' mark'
    head += ' ' + i
    if (ent.timeStamp) head += ' ' + new Date(ent.timeStamp).toISOString()
    buf.push(head + '\n')
    if (ent.fx && ent.fx.name) buf.push(`//@ fx ${fxWords(ent.fx)}\n`)
    for (const c of ent.cues || []) buf.push(`//@ cue ${c.n} at ${secs(c.at)}\n`)
    buf.push(ent.sketch)
    buf.push('\n\n\n\n')
  })
  return buf.join('')
}

/**
 * The cues of one entry, played: schedule(entry, press) sets a timer for each and returns the way
 * to call them off (the next sketch came up, or the player stopped). setTimer / clearTimer are the
 * host's (setTimeout by default), so a test can stand in for them.
 */
export function scheduleCues (entry, press, { setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  const timers = (entry && entry.cues ? entry.cues : []).map(c => setTimer(() => { try { press(c.n, c) } catch (e) { console.warn('[inact] cue', c.n, e) } }, c.at * 1000))
  return () => { for (const t of timers) clearTimer(t) }
}
