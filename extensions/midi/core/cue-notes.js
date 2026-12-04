/**
 * Cues from MIDI notes: a note-on on one channel fires a cue, so pads, a sequencer track or
 * anything else that sends notes can do what Alt+digit does. Pure: bytes in, cue numbers out.
 *
 *   const cues = createCueNotes()            // channel 16, note 36 is cue 1, twenty cues
 *   cues.on(n => playLib.press(n))
 *   cues.feed([0x9f, 36, 100], 'IAC Driver Bus 1')
 *   cues.channel = 10; cues.base = 60        // changed while running
 *   cues.channel = 0                         // off
 *
 * A cue can be bound to a note of its own, on any channel, so it can go with something already in
 * the song (the kick, a chord change): a host answers (channel, note) with the cue
 * numbers bound there (several hosts may: a page with more than one Hydra). A bound note fires those cues and not the default one.
 *
 *   cues.bind((channel, note) => [3])        // a host's bindings (createHydra: a cue's { note, channel } options); returns the way to take it away
 *   cues.learn(({ channel, note, port }) => ...)   // the next note-on, from anywhere, is handed over and fires nothing
 *
 * A note-on fires and the note-off is ignored (a looping cue is stopped by its note again, as by
 * its key). The message is not taken from whoever else reads it: on its channel it is a cue too.
 */
export function createCueNotes ({ channel = 16, base = 36, count = 20 } = {}) {
  const listeners = new Set()
  let learning = null
  const finders = new Set()
  const fire = (n, from) => { for (const fn of [...listeners]) { try { fn(n, from) } catch (e) { console.warn('[midi] cue listener:', e) } } }
  const cues = {
    channel, base, count,
    /** Returns the cue fired (the first, when a note is bound to several), or 0. */
    feed (data, port = null) {
      if (!data || data.length < 3 || (data[0] & 0xf0) !== 0x90 || !(data[2] > 0)) return 0
      const ch = (data[0] & 0x0f) + 1; const note = data[1]
      const from = { note, channel: ch, velocity: data[2], port }
      if (learning) { const fn = learning; learning = null; try { fn(from) } catch (e) { console.warn('[midi] cue learn:', e) } return 0 }
      const bound = []
      for (const find of [...finders]) { try { for (const n of find(ch, note) || []) if (!bound.includes(n)) bound.push(n) } catch (e) { /* a host that cannot say has none */ } }
      if (bound.length) { for (const n of bound) fire(n, from); return bound[0] }
      if (!cues.channel || ch !== cues.channel) return 0
      const n = note - cues.base + 1
      if (n < 1 || n > cues.count) return 0
      fire(n, from)
      return n
    },
    bind (fn) { finders.add(fn); return () => finders.delete(fn) },
    /** Hand the next note-on to fn instead of firing anything; learn(null) calls it off. */
    learn (fn) { learning = typeof fn === 'function' ? fn : null },
    get learning () { return !!learning },
    on (fn) { listeners.add(fn); return () => listeners.delete(fn) },
  }
  return cues
}
