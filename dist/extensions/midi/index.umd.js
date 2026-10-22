(function(global, factory) {
  typeof exports === "object" && typeof module !== "undefined" ? factory(exports) : typeof define === "function" && define.amd ? define(["exports"], factory) : (global = typeof globalThis !== "undefined" ? globalThis : global || self, factory(global.HydraMidiExtension = {}));
})(this, (function(exports2) {
  "use strict";
  const MODES$1 = ["r1", "r2", "abs", "abs14"];
  const CURVES = ["linear", "log", "exp"];
  const PICKUPS = ["jump", "soft", "distance"];
  function decodeRelative(mode, v) {
    if (mode === "r1") return v === 0 ? 0 : v < 64 ? -v : 128 - v;
    if (mode === "r2") return v - 64;
    return 0;
  }
  const clamp01 = (x) => Math.min(Math.max(x, 0), 1);
  function rail(cfg, p) {
    if (cfg.open === true) return p;
    if (cfg.open === "up") return Math.max(p, 0);
    if (cfg.open === "down") return Math.min(p, 1);
    return clamp01(p);
  }
  function key(channel, number) {
    return `${channel == null ? "*" : channel}:${number}`;
  }
  function posToValue(cfg, p) {
    const { min, max, curve } = cfg;
    if (curve === "log") return min * Math.pow(max / min, p);
    if (curve === "exp") return min + (max - min) * p * p;
    return min + (max - min) * p;
  }
  function valueToPos(cfg, v) {
    const { min, max, curve } = cfg;
    if (max === min) return 0;
    if (curve === "log") return rail(cfg, Math.log(v / min) / Math.log(max / min));
    if (curve === "exp") return rail(cfg, Math.sqrt(Math.max(0, (v - min) / (max - min))));
    return rail(cfg, (v - min) / (max - min));
  }
  class MidiState {
    constructor(defaults = {}) {
      defaults = Object.fromEntries(Object.entries(defaults || {}).filter(([, v]) => v !== void 0));
      this.defaults = Object.assign({
        mode: "r2",
        // encoder mode, see above
        channel: null,
        // null = accept any channel
        steps: 64,
        // relative: detents from min to max (EC4 is 36 pulses per turn)
        min: 0,
        max: 1,
        curve: "linear",
        // 'linear' | 'log' (min and max must be > 0) | 'exp'
        wrap: false,
        // relative: wrap around instead of clamping (rotation)
        open: false,
        // relative: no rails; min..max sets the detent size and the value keeps going past either end
        //   ('up': past max only, 'down': past min only; log never reaches 0). Endless encoders only
        fine: 0,
        // relative: divide the step by this while the encoder's push note is held (0 = off)
        snap: true,
        // relative: detents land on the grid of steps (of steps * fine while fine), so ends and round values are reachable
        pickup: "jump",
        // absolute: 'jump' | 'soft' | 'distance', see above
        pickupScale: 1
        // distance: value travel per full control travel
      }, defaults);
      this.controls = /* @__PURE__ */ new Map();
      this.notes = /* @__PURE__ */ new Map();
      this.held = /* @__PURE__ */ new Set();
      this.listeners = /* @__PURE__ */ new Set();
      this.pending14 = /* @__PURE__ */ new Map();
      this.lastEvent = null;
    }
    /**
     * Register a continuous control and get a function returning its value.
     * cc(number, min, max, init) or
     * cc(number, {min, max, init, mode, channel, steps, curve, wrap, fine, fineNote, snap})
     * The returned function also has .value, .set(v), .reset(), .config, .v
     */
    cc(number, a, b, c) {
      const opts = typeof a === "object" && a !== null ? a : { min: a, max: b, init: c };
      const cfg = Object.assign({}, this.defaults, Object.fromEntries(Object.entries(opts).filter(([, v]) => v !== void 0)));
      if (cfg.min === void 0) cfg.min = this.defaults.min;
      if (cfg.max === void 0) cfg.max = this.defaults.max;
      if (cfg.init === void 0 || cfg.init === null) cfg.init = cfg.min;
      if (!MODES$1.includes(cfg.mode)) throw new Error(`midi.cc: unknown mode "${cfg.mode}", use one of ${MODES$1.join(", ")}`);
      if (!CURVES.includes(cfg.curve)) throw new Error(`midi.cc: unknown curve "${cfg.curve}", use one of ${CURVES.join(", ")}`);
      if (cfg.curve === "log" && (cfg.min <= 0 || cfg.max <= 0)) throw new Error("midi.cc: log curve needs min and max > 0");
      if (!PICKUPS.includes(cfg.pickup)) throw new Error(`midi.cc: unknown pickup "${cfg.pickup}", use one of ${PICKUPS.join(", ")}`);
      if (cfg.fineNote === void 0) cfg.fineNote = number;
      const k = key(cfg.channel, number);
      let rec = this.controls.get(k);
      if (!rec) {
        rec = { number, config: cfg, pos: valueToPos(cfg, cfg.init), lastChannel: cfg.channel || 1, aliases: [{ channel: cfg.channel, number }], phys: void 0, caught: cfg.pickup !== "soft" };
        this.controls.set(k, rec);
      } else {
        const value = posToValue(rec.config, rec.pos);
        rec.config = cfg;
        rec.pos = valueToPos(cfg, value);
        if (cfg.pickup !== "soft") rec.caught = true;
      }
      return this._fnFor(rec, number);
    }
    _fnFor(rec, number) {
      const get = () => posToValue(rec.config, rec.pos);
      const fn = () => get();
      fn.value = get;
      fn.set = (v) => {
        rec.pos = valueToPos(rec.config, v);
        this._letGo(rec);
        this._emitSet(rec);
        return get();
      };
      fn.reset = () => fn.set(rec.config.init);
      fn.number = number;
      Object.defineProperty(fn, "config", { get: () => rec.config });
      Object.defineProperty(fn, "v", { get });
      Object.defineProperty(fn, "pos", { get: () => rec.pos });
      Object.defineProperty(fn, "caught", { get: () => rec.caught });
      Object.defineProperty(fn, "phys", { get: () => rec.phys });
      Object.defineProperty(fn, "aliases", { get: () => rec.aliases.slice() });
      Object.defineProperty(fn, "state", { value: this });
      return fn;
    }
    /**
     * Bind a second encoder to an existing control: one value, several positions on the
     * surface. Turning either moves it, both displays follow, a push on either is the fine
     * push. Returns the same kind of getter cc() returns.
     */
    alias(number, ofNumber, opts = {}) {
      const channel = opts.channel === void 0 ? this.defaults.channel : opts.channel;
      const rec = this._find(this.controls, channel, ofNumber);
      if (!rec) throw new Error(`midi.alias: no control on cc ${ofNumber} to alias`);
      const k = key(channel, number);
      const taken = this.controls.get(k);
      if (taken && taken !== rec) throw new Error(`midi.alias: cc ${number} already has a control of its own`);
      if (!taken) {
        this.controls.set(k, rec);
        rec.aliases.push({ channel, number });
      }
      return this._fnFor(rec, number);
    }
    /**
     * Register a note (encoder push or button). Returns a function giving 1 while held
     * (or velocity / 127 if {velocity: true}), or toggling 0/1 on each press if {toggle: true}.
     */
    note(number, opts = {}) {
      const cfg = Object.assign({ channel: this.defaults.channel, toggle: false, velocity: false }, opts);
      const k = key(cfg.channel, number);
      let rec = this.notes.get(k);
      if (!rec) {
        rec = { number, config: cfg, held: 0, velocity: 0, toggled: 0 };
        this.notes.set(k, rec);
      } else {
        rec.config = cfg;
      }
      const fn = () => cfg.toggle ? rec.toggled : cfg.velocity ? rec.velocity / 127 : rec.held;
      fn.set = (v) => {
        rec.toggled = v ? 1 : 0;
        rec.held = v ? 1 : 0;
        return v;
      };
      fn.config = cfg;
      return fn;
    }
    /** Snapshot of every registered control value, keyed "channel:number". */
    snapshot() {
      const out = {};
      for (const [k, rec] of this.controls) if (k === key(rec.aliases[0].channel, rec.number)) out[k] = posToValue(rec.config, rec.pos);
      return out;
    }
    restore(snap) {
      for (const [k, v] of Object.entries(snap || {})) {
        const rec = this.controls.get(k);
        if (rec) {
          rec.pos = valueToPos(rec.config, v);
          this._letGo(rec);
          this._emitSet(rec);
        }
      }
    }
    // A value set from outside: a soft pickup has to catch it again
    _letGo(rec) {
      if (rec.config.pickup === "soft") rec.caught = false;
    }
    /** Every registered control as {channel, number, pos, value}, e.g. to refresh a device display. */
    positions() {
      const out = [];
      for (const [k, rec] of this.controls) {
        if (k !== key(rec.aliases[0].channel, rec.number)) continue;
        for (const a of rec.aliases) out.push({ channel: a.channel || rec.lastChannel, number: a.number, pos: rec.pos, value: posToValue(rec.config, rec.pos), caught: rec.caught, phys: rec.phys });
      }
      return out;
    }
    onEvent(fn) {
      this.listeners.add(fn);
      return () => this.listeners.delete(fn);
    }
    _emit(ev) {
      this.lastEvent = ev;
      for (const fn of this.listeners) fn(ev);
    }
    _emitSet(rec) {
      this._emit({ type: "set", channel: rec.lastChannel, number: rec.number, registered: true, pos: rec.pos, after: posToValue(rec.config, rec.pos), aliases: rec.aliases });
    }
    _find(map, channel, number) {
      return map.get(key(channel, number)) || map.get(key(null, number));
    }
    _isHeld(channel, number) {
      return this.held.has(key(channel, number));
    }
    /**
     * Feed a raw MIDI message. Returns a description of what happened (for monitors),
     * or null if the message was ignored.
     */
    handleMessage(data) {
      if (!data || data.length < 2) return null;
      const status = data[0] & 240;
      const channel = (data[0] & 15) + 1;
      const d1 = data[1];
      const d2 = data.length > 2 ? data[2] : 0;
      if (status === 176) return this._handleCC(channel, d1, d2);
      if (status === 144 && d2 > 0) return this._handleNote(channel, d1, d2, true);
      if (status === 128 || status === 144 && d2 === 0) return this._handleNote(channel, d1, d2, false);
      return null;
    }
    _handleCC(channel, number, value) {
      if (number >= 32 && number < 64) {
        const msbRec = this._find(this.controls, channel, number - 32);
        if (msbRec && msbRec.config.mode === "abs14") {
          const k = key(channel, number - 32);
          const msb = this.pending14.get(k);
          if (msb !== void 0) {
            this.pending14.delete(k);
            const raw = msb << 7 | value;
            return this._applyPos(msbRec, channel, raw, raw / 16383, "abs14");
          }
        }
      }
      const rec = this._find(this.controls, channel, number);
      if (!rec) {
        const ev2 = { type: "cc", channel, number, value, registered: false };
        this._emit(ev2);
        return ev2;
      }
      rec.lastChannel = channel;
      const cfg = rec.config;
      if (cfg.mode === "abs14") {
        this.pending14.set(key(channel, number), value);
        return this._applyPos(rec, channel, value << 7, (value << 7) / 16383, "abs14-msb");
      }
      if (cfg.mode === "abs") return this._applyPos(rec, channel, value, value / 127, "abs");
      let delta = decodeRelative(cfg.mode, value);
      const fine = cfg.fine && (this._isHeld(channel, cfg.fineNote) || rec.aliases.some((a) => this._isHeld(channel, a.number)));
      const n = fine ? cfg.steps * cfg.fine : cfg.steps;
      const before = posToValue(cfg, rec.pos);
      let p;
      if (cfg.snap && delta !== 0) {
        let x = rec.pos * n;
        if (Math.abs(x - Math.round(x)) < 1e-6) x = Math.round(x);
        let k = (delta > 0 ? Math.floor(x) : Math.ceil(x)) + delta;
        if (cfg.wrap) k = (k % n + n) % n;
        p = rail(cfg, k / n);
      } else {
        p = rec.pos + delta / n;
        if (cfg.wrap) p = p - Math.floor(p);
        else p = rail(cfg, p);
      }
      rec.pos = p;
      const ev = { type: "cc", channel, number, value, registered: true, mode: cfg.mode, delta, fine: !!fine, before, after: posToValue(cfg, rec.pos), pos: rec.pos, aliases: rec.aliases };
      this._emit(ev);
      return ev;
    }
    _applyPos(rec, channel, raw, pos, how) {
      const cfg = rec.config;
      const before = posToValue(cfg, rec.pos);
      pos = clamp01(pos);
      const prev = rec.phys;
      rec.phys = pos;
      if (cfg.pickup === "soft" && !rec.caught) {
        const near = Math.abs(pos - rec.pos) < 1 / 127;
        const crossed = prev !== void 0 && (prev - rec.pos) * (pos - rec.pos) <= 0;
        if (!near && !crossed) {
          const ev2 = { type: "cc", channel, number: rec.number, value: raw, registered: true, mode: how, before, after: before, pos: rec.pos, phys: pos, caught: false, aliases: rec.aliases };
          this._emit(ev2);
          return ev2;
        }
        rec.caught = true;
      }
      if (cfg.pickup === "distance") {
        if (prev !== void 0) rec.pos = rail(cfg, rec.pos + (pos - prev) * cfg.pickupScale);
      } else {
        rec.pos = pos;
      }
      const ev = { type: "cc", channel, number: rec.number, value: raw, registered: true, mode: how, before, after: posToValue(cfg, rec.pos), pos: rec.pos, phys: pos, caught: rec.caught, aliases: rec.aliases };
      this._emit(ev);
      return ev;
    }
    _handleNote(channel, number, velocity, on) {
      const k = key(channel, number);
      if (on) this.held.add(k);
      else this.held.delete(k);
      const rec = this._find(this.notes, channel, number);
      if (rec) {
        rec.held = on ? 1 : 0;
        rec.velocity = on ? velocity : 0;
        if (on) rec.toggled = rec.toggled ? 0 : 1;
      }
      const ev = { type: on ? "noteon" : "noteoff", channel, number, value: velocity, registered: !!rec };
      this._emit(ev);
      return ev;
    }
  }
  function describeEvent(ev) {
    if (!ev) return "";
    if (ev.type === "set") return `set ch ${ev.channel} cc ${ev.number} -> ${ev.after.toFixed(3)}`;
    const base = `ch ${ev.channel} ${ev.type} ${ev.number} = ${ev.value}`;
    if (ev.type === "cc" && ev.registered) {
      if (ev.delta !== void 0) return `${base}  (${ev.mode} ${ev.delta >= 0 ? "+" : ""}${ev.delta}${ev.fine ? " fine" : ""}) -> ${ev.after.toFixed(3)}`;
      return `${base}  (${ev.mode}) -> ${ev.after.toFixed(3)}`;
    }
    return ev.registered ? base : `${base}  (unassigned)`;
  }
  const byOffset = (channel) => ({
    encoder: (group, n) => ({ number: (group - 1) * 16 + (n - 1), channel }),
    push: (group, n) => ({ note: (group - 1) * 16 + (n - 1), channel }),
    locate: (number, ch) => number >= 0 && number < 128 && (ch == null || ch === channel) ? [Math.floor(number / 16) + 1, number % 16 + 1] : null
  });
  const ec4 = {
    name: "Faderfox EC4",
    match: /faderfox|ec4/i,
    mode: "r2",
    channel: 1,
    setup: 1,
    groups: 16,
    encodersPerGroup: 16,
    ...byOffset(1),
    layout: [1, 2, 3, 4].map((r) => ({ group: null, row: r, kind: "endless", count: 4, label: `encoders, row ${r}` })),
    names: {}
  };
  const parm = {
    name: "Faderfox EC4 PARM (setup 14)",
    match: /faderfox|ec4/i,
    mode: "r2",
    channel: 14,
    setup: 14,
    groups: 8,
    encodersPerGroup: 16,
    ...byOffset(14),
    layout: [1, 2, 3, 4].map((r) => ({ group: null, row: r, kind: "endless", count: 4, label: `encoders, row ${r}` })),
    names: {}
  };
  const generic = {
    name: "Generic CC controller",
    match: null,
    mode: "abs",
    channel: null,
    encoder: (group, n) => ({ number: n, channel: null }),
    push: (group, n) => ({ note: n, channel: null }),
    names: {}
  };
  const XL3_ROWS = [
    { kind: "endless", first: 13, label: "encoders, top row" },
    { kind: "endless", first: 21, label: "encoders, middle row" },
    { kind: "endless", first: 29, label: "encoders, bottom row" },
    { kind: "bounded", first: 5, label: "faders" },
    { kind: "button", first: 37, label: "buttons, upper row" },
    { kind: "button", first: 45, label: "buttons, lower row", role: "pages" }
  ];
  const XL3_HEAD = [240, 0, 32, 41, 2, 21];
  const xl3Row = (number) => XL3_ROWS.findIndex((r) => number >= r.first && number < r.first + 8);
  const xl3Layout = (closed) => XL3_ROWS.map((r, i) => ({ group: i + 1, kind: r.kind, count: 8, label: r.label, closed: r.kind === "endless" ? closed : void 0, role: r.role }));
  const xl3Buttons = (bytes) => {
    if (!bytes || (bytes[0] & 240) !== 176) return bytes;
    const number = bytes[1];
    if (number < 37 || number > 52) return bytes;
    return [(bytes[2] ? 144 : 128) | bytes[0] & 15, number, bytes[2] ? 100 : 0];
  };
  const xl3Ascii = (s) => Array.from(String(s ?? "").replace(/[^\x20-\x7e]/g, " ").slice(0, 16), (c) => c.charCodeAt(0));
  const xl3TextFrames = (target, lines, opts = {}) => {
    const out = [[...XL3_HEAD, 4, target, lines.length > 2 ? 98 : 97, 247]];
    lines.slice(0, 3).forEach((l, i) => out.push([...XL3_HEAD, 6, target, i, ...xl3Ascii(l), 247]));
    if (opts.show !== false) out.push([...XL3_HEAD, 4, target, 127, 247]);
    return out;
  };
  const xl3 = {
    name: "Novation Launch Control XL 3 (custom mode)",
    id: "xl3",
    match: /LCXL3 \d+ MIDI/i,
    mode: "abs",
    channel: 1,
    pace: 20,
    groups: XL3_ROWS.length,
    encodersPerGroup: 8,
    layout: xl3Layout(true),
    encoder: (group, n) => ({ number: XL3_ROWS[group - 1].first + (n - 1), channel: 1 }),
    push: (group, n) => {
      if (group < 5) throw new Error("midi: the Launch Control XL 3 has no encoder push; its buttons are groups 5 and 6");
      return { note: XL3_ROWS[group - 1].first + (n - 1), channel: 1 };
    },
    locate: (number, ch) => {
      if (ch != null && ch !== 1) return null;
      const g = xl3Row(number);
      return g < 0 ? null : [g + 1, number - XL3_ROWS[g].first + 1];
    },
    translate: xl3Buttons,
    feedback: {
      // value: the default echo, the device takes it
      lamp: (at, level2) => [176, at.number, Math.round(level2 * 127) & 127]
    },
    names: {}
  };
  const xl3daw = {
    name: "Novation Launch Control XL 3 (DAW mode)",
    id: "xl3daw",
    match: /LCXL3 \d+ DAW/i,
    mode: "r2",
    channel: 16,
    pace: 20,
    groups: XL3_ROWS.length,
    encodersPerGroup: 8,
    layout: xl3Layout(false).map((r) => r.kind === "bounded" ? { ...r, mode: "abs" } : r),
    // encoders report on 77..100 (the custom-mode number + 64), faders and buttons on their custom-mode numbers
    encoder: (group, n) => {
      const number = XL3_ROWS[group - 1].first + (n - 1);
      if (group <= 3) return { number: number + 64, channel: 16 };
      if (group === 4) return { number, channel: 16 };
      return { number, channel: 1 };
    },
    // a knob's activity marker (the 'touch' on channel 15) is its push; buttons are their own notes
    push: (group, n) => {
      const number = XL3_ROWS[group - 1].first + (n - 1);
      return group <= 4 ? { note: number, channel: 15 } : { note: number, channel: 1 };
    },
    locate: (number, ch) => {
      if (ch === 16 || ch == null) {
        if (number >= 77 && number <= 100) {
          const g = xl3Row(number - 64);
          return [g + 1, number - 64 - XL3_ROWS[g].first + 1];
        }
        if (number >= 5 && number <= 12) return [4, number - 4];
        if (ch === 16) return null;
      }
      if (ch === 1 || ch == null) {
        const g = xl3Row(number);
        return g >= 4 ? [g + 1, number - XL3_ROWS[g].first + 1] : null;
      }
      return null;
    },
    translate: (bytes) => {
      if (!bytes || (bytes[0] & 240) !== 176) return bytes;
      const ch = (bytes[0] & 15) + 1;
      if (ch === 15) {
        const number = bytes[1] >= 77 ? bytes[1] - 64 : bytes[1];
        return [(bytes[2] ? 144 : 128) | 14, number, bytes[2] ? 100 : 0];
      }
      return ch === 1 ? xl3Buttons(bytes) : bytes;
    },
    // the custom-mode number is what colours and display pages are addressed by
    target: (at) => at.channel === 16 && at.number >= 77 ? at.number - 64 : at.number,
    feedback: {
      value: false,
      colour: (at, index) => [176, xl3daw.target(at), index & 127],
      // a lamp level in the button's own hue: the palette's families run light, full, mid, dim (core/palette.js)
      lamp: (at, level2) => {
        const base = at.colour === void 0 ? 3 : at.colour;
        const family2 = base >= 4 && base < 60 ? base - base % 4 : null;
        const index = level2 <= 0 ? 0 : family2 !== null ? family2 + (level2 > 0.66 ? 1 : level2 > 0.33 ? 2 : 3) : level2 > 0.5 ? base : 1;
        return [176, xl3daw.target(at), index & 127];
      },
      text: (at, lines, opts) => xl3TextFrames(xl3daw.target(at), lines, Object.assign({ show: false }, opts)),
      page: (lines, opts) => xl3TextFrames(53, lines, opts)
    },
    connect: () => [
      [...XL3_HEAD, 2, 127, 247],
      // DAW mode on
      [182, 69, 127],
      [182, 72, 127],
      [182, 73, 127],
      // the three encoder rows relative
      [182, 71, 127],
      // activity ('touch') messages on
      // every LED off: the unit keeps whatever the last host left lit, and a dark knob means 'not a knob'
      ...[...Array(24)].map((_, i) => [176, 13 + i, 0]),
      ...[...Array(16)].map((_, i) => [176, 37 + i, 0])
    ],
    release: () => [[...XL3_HEAD, 2, 0, 247]],
    names: {}
  };
  const NANO_ROWS = [
    { kind: "bounded", first: 16, count: 8, label: "knobs", fill: 1 },
    { kind: "bounded", first: 0, count: 8, label: "faders", fill: 2 },
    { kind: "button", first: 32, count: 8, label: "S buttons" },
    { kind: "button", first: 48, count: 8, label: "M buttons" },
    { kind: "button", first: 64, count: 8, label: "R buttons" },
    { kind: "button", numbers: [58, 59, 46, 43, 44, 42, 41, 45], count: 8, label: "transport: track <, track >, cycle, rewind, forward, stop, play, record", role: "pageStep", step: [1, 2] },
    { kind: "button", numbers: [60, 61, 62], count: 3, label: "marker: set, <, >" }
  ];
  const nanoNumber = (row, n) => row.numbers ? row.numbers[n - 1] : row.first + (n - 1);
  const nanoRowOf = (number) => NANO_ROWS.findIndex((r) => r.numbers ? r.numbers.includes(number) : number >= r.first && number < r.first + r.count);
  const nano = {
    name: "Korg nanoKONTROL2",
    id: "nano",
    match: /nanoKONTROL/i,
    mode: "abs",
    channel: null,
    // the value model takes any channel; lamps go on the learned global channel
    groups: NANO_ROWS.length,
    encodersPerGroup: 8,
    layout: NANO_ROWS.map((r, i) => ({ group: i + 1, kind: r.kind, count: r.count, label: r.label, fill: r.fill, role: r.role, step: r.step })),
    encoder: (group, n) => {
      const row = NANO_ROWS[group - 1];
      if (!row || n < 1 || n > row.count) throw new Error(`midi: no nanoKONTROL2 control at [${group}, ${n}]`);
      return { number: nanoNumber(row, n), channel: null };
    },
    push: (group, n) => {
      const row = NANO_ROWS[group - 1];
      if (!row || row.kind !== "button") throw new Error("midi: the nanoKONTROL2 has no push on its knobs and faders; its buttons are groups 3 to 7");
      return { note: nanoNumber(row, n), channel: null };
    },
    locate: (number) => {
      const g = nanoRowOf(number);
      if (g < 0) return null;
      const row = NANO_ROWS[g];
      return [g + 1, row.numbers ? row.numbers.indexOf(number) + 1 : number - row.first + 1];
    },
    translate: (bytes) => {
      if (!bytes || (bytes[0] & 240) !== 176) return bytes;
      const g = nanoRowOf(bytes[1]);
      if (g < 0 || NANO_ROWS[g].kind !== "button") return bytes;
      return [(bytes[2] ? 144 : 128) | bytes[0] & 15, bytes[1], bytes[2] ? 100 : 0];
    },
    feedback: {
      value: false,
      // a lamp is the button's own number, 127 or 0, on the global channel the handshake learned
      lamp: (at, level2, device) => [176 | (device && device.nano && device.nano.channel || 0) & 15, at.number & 127, level2 > 0 ? 127 : 0]
    },
    names: {}
  };
  const profiles = { ec4, parm, generic, xl3, xl3daw, nano };
  function resolveControl(profile, id) {
    if (typeof id === "number") return { number: id, channel: profile ? profile.channel : null };
    if (Array.isArray(id) && id.length === 2) {
      if (!profile || !profile.encoder) throw new Error(`midi: [group, encoder] ids need a profile (use(profile))`);
      return profile.encoder(id[0], id[1]);
    }
    if (typeof id === "string") {
      if (!profile || !profile.names || !(id in profile.names)) throw new Error(`midi: unknown control name "${id}"`);
      return resolveControl(profile, profile.names[id]);
    }
    throw new Error(`midi: bad control id ${JSON.stringify(id)}`);
  }
  function resolvePush(profile, id) {
    if (typeof id === "number") return { note: id, channel: profile ? profile.channel : null };
    if (Array.isArray(id) && id.length === 2) {
      if (!profile || !profile.push) throw new Error(`midi: [group, encoder] ids need a profile (use(profile))`);
      return profile.push(id[0], id[1]);
    }
    if (typeof id === "string") {
      if (!profile || !profile.names || !(id in profile.names)) throw new Error(`midi: unknown control name "${id}"`);
      return resolvePush(profile, profile.names[id]);
    }
    throw new Error(`midi: bad control id ${JSON.stringify(id)}`);
  }
  const defined$2 = (obj) => Object.fromEntries(Object.entries(obj || {}).filter(([, v]) => v !== void 0));
  const frames = (x) => x == null ? [] : Array.isArray(x[0]) ? x : [x];
  class Device {
    constructor(controller, profile, options = {}) {
      this.controller = controller;
      this.opts = Object.assign({ mode: "r2", channel: null, steps: 64, feedback: true, pace: void 0, match: void 0 }, defined$2(options));
      this._pages = [];
      this.page = 1;
      this._pageListeners = /* @__PURE__ */ new Set();
      this.profile = null;
      this.transport = null;
      this.inputs = [];
      this.outputs = [];
      this._queue = [];
      this._timer = null;
      this._nextAt = 0;
      this._colours = /* @__PURE__ */ new Map();
      this._lamps = /* @__PURE__ */ new Map();
      this._labelListeners = /* @__PURE__ */ new Set();
      this._transportListeners = /* @__PURE__ */ new Set();
      this.stateFor(1);
      this.use(profile || {}, options.extra || {});
      this.id = options.id || this.profile.id || (this.profile.name ? String(this.profile.name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") : "device");
    }
    get state() {
      return this._pages[this.page - 1];
    }
    get pages() {
      return this._pages.length;
    }
    /** The value model of a page (made on first use, with the device's defaults). */
    stateFor(page) {
      while (this._pages.length < page) {
        const st = new MidiState(this._pages[0] ? this._pages[0].defaults : { mode: this.opts.mode, channel: this.opts.channel, steps: this.opts.steps });
        const index = this._pages.length;
        this._pages.push(st);
        st.onEvent((ev) => {
          ev.device = this.id;
          ev.page = index + 1;
          if (index + 1 === this.page && this.opts.feedback && ev.registered && ev.pos !== void 0 && (ev.type === "cc" || ev.type === "set")) {
            for (const a of ev.aliases || [{ channel: ev.channel, number: ev.number }]) this.sendFeedback(a.channel || ev.channel, a.number, ev.pos);
          }
          if (this.controller) this.controller._emit(ev, this);
        });
      }
      return this._pages[page - 1];
    }
    /** Put another page on the surface: its values, colours and names go out; knobs it leaves empty go dark. */
    setPage(page) {
      page = Math.max(1, page | 0);
      if (page === this.page && this._pages[page - 1]) return this.page;
      const before = this.state;
      this.stateFor(page);
      this.page = page;
      const now = this.state;
      const fb = this.profile.feedback || {};
      for (const [k, rec] of before.controls) {
        if (now.controls.has(k)) continue;
        const a = rec.aliases[0];
        if (fb.colour) this.send(fb.colour({ number: a.number, channel: a.channel, ...this._where(a.number, a.channel) }, 0, this), `colour:${a.channel}:${a.number}`);
        if (fb.text) this.send(fb.text({ number: a.number, channel: a.channel, ...this._where(a.number, a.channel) }, [""], { show: false }, this), `text:${a.channel}:${a.number}`);
      }
      this.refresh();
      for (const fn of this._pageListeners) {
        try {
          fn(page);
        } catch (e) {
        }
      }
      return this.page;
    }
    onPage(fn) {
      this._pageListeners.add(fn);
      return () => this._pageListeners.delete(fn);
    }
    get match() {
      return this.opts.match !== void 0 ? this.opts.match : this.profile && this.profile.match || null;
    }
    get pace() {
      return this.opts.pace !== void 0 ? this.opts.pace : this.profile && this.profile.pace || 0;
    }
    get isDefault() {
      return !!this.controller && this.controller.default === this;
    }
    /** Adopt a device profile: defaults for mode/channel plus name and [group, n] addressing. */
    use(profile, extra = {}) {
      this.profile = Object.assign({}, profile, extra, { names: Object.assign({}, profile && profile.names || {}, extra.names || {}) });
      for (const st of this._pages) {
        if (this.profile.mode) st.defaults.mode = this.profile.mode;
        if (this.profile.channel !== void 0) st.defaults.channel = this.profile.channel;
      }
      return this.profile;
    }
    /** Add or replace control names: names({ gain: [1, 1], rot: [1, 2] }) */
    names(map) {
      Object.assign(this.profile.names, map);
      return this.profile.names;
    }
    /** Where a control sits: { number, channel, group, n } (group and n when the profile can say). */
    at(id) {
      const { number, channel } = resolveControl(this.profile, id);
      const where = this.profile.locate ? this.profile.locate(number, channel) : null;
      return { number, channel, group: where ? where[0] : void 0, n: where ? where[1] : void 0 };
    }
    _row(at) {
      if (!this.profile.layout || at.group === void 0) return null;
      return this.profile.layout.find((r) => r.group === at.group) || null;
    }
    /**
     * cc(id, min, max, init) or cc(id, opts); id = number | [group, n] | 'name'.
     * opts.label names the control on a display the device can write (EC4 OLED names, XL3 pages);
     * opts.colour is a palette index for its LED where the device has one. A bounded row (fader,
     * pot) takes soft pickup unless opts.pickup says otherwise.
     */
    cc(id, a, b, c) {
      const at = this.at(id);
      const opts = typeof a === "object" && a !== null ? defined$2(a) : defined$2({ min: a, max: b, init: c });
      if (opts.channel === void 0 && at.channel != null) opts.channel = at.channel;
      const row = this._row(at);
      if (row && row.mode && opts.mode === void 0) opts.mode = row.mode;
      const mode = opts.mode || this.state.defaults.mode;
      if (row && row.kind === "bounded" && opts.pickup === void 0 && mode !== "r1" && mode !== "r2") opts.pickup = "soft";
      const page = opts.page || this.page;
      delete opts.page;
      const st = this.stateFor(page);
      const before = st.controls.get(`${opts.channel == null ? "*" : opts.channel}:${at.number}`);
      const hadLabel = before ? before.config.label : void 0;
      const hadColour = before ? before.config.colour : void 0;
      const fn = st.cc(at.number, opts);
      fn.page = page;
      fn.device = this;
      const live = page === this.page;
      if (opts.label !== void 0 && opts.label !== hadLabel) {
        if (live) this.text(id, [opts.label], { show: false });
        for (const l of this._labelListeners) {
          try {
            l();
          } catch (e) {
          }
        }
        if (this.controller) this.controller._labels(this);
      }
      if (live && opts.colour !== void 0 && opts.colour !== hadColour) this.colour(id, opts.colour);
      return fn;
    }
    /** alias(id, ofId): bind another control to an existing one (one value, two places). */
    alias(id, ofId) {
      const { number, channel } = resolveControl(this.profile, id);
      const of = resolveControl(this.profile, ofId);
      return this.state.alias(number, of.number, { channel: channel == null ? of.channel : channel });
    }
    /**
     * link(id, source, opts): a control here that is a second home of a control on another device
     * (or this one): one value on two surfaces, where alias() is one value on two knobs of the same
     * surface. A turn or a move here sets the source; a move of the source (its own knob, set(), a
     * restored patch) is written here, where a fader lets go of its soft pickup and catches again.
     * Range, curve, wrap and steps come from the source unless opts says otherwise; label, colour and
     * pickup are this device's, and the source's fine push is not copied (this device has its own).
     * Returns this device's fn with .relink(source) (the same fader for another knob, what a focus
     * button does: the fader lets go and catches the new value), .unlink() and .source.
     */
    link(id, source, opts = {}) {
      const isControl = (f) => typeof f === "function" && f.state && Array.isArray(f.aliases) && f.aliases.length;
      if (!isControl(source)) throw new Error("midi.link: the source must be a control from cc()");
      const COPIED = ["min", "max", "curve", "wrap", "steps", "snap"];
      const same = (a, b) => !!a && !!b && a.number === b.number && (a.channel == null || b.channel == null || a.channel === b.channel);
      let src = source, offSrc = null, offMine = null, busy = false;
      const register = () => {
        const o = {};
        for (const k of COPIED) if (src.config[k] !== void 0) o[k] = src.config[k];
        return this.cc(id, Object.assign(o, defined$2(opts), { init: src() }));
      };
      const mine = register();
      const mineHome = mine.aliases[0];
      const follow = (ev) => {
        if (busy || !ev.registered || ev.type !== "cc" && ev.type !== "set" || ev.caught === false || !same(ev.aliases && ev.aliases[0], src.aliases[0])) return;
        if (mine() === ev.after) return;
        busy = true;
        try {
          mine.set(ev.after);
        } finally {
          busy = false;
        }
      };
      const lead = (ev) => {
        if (busy || !ev.registered || ev.type !== "cc" || ev.caught === false || !same(ev.aliases && ev.aliases[0], mineHome)) return;
        busy = true;
        try {
          src.set(ev.after);
        } finally {
          busy = false;
        }
      };
      const attach = () => {
        offSrc = src.state.onEvent(follow);
        offMine = mine.state.onEvent(lead);
      };
      const detach = () => {
        if (offSrc) offSrc();
        if (offMine) offMine();
        offSrc = offMine = null;
      };
      attach();
      mine.relink = (next) => {
        if (!isControl(next)) throw new Error("midi.link: relink wants a control from cc()");
        detach();
        src = next;
        register();
        busy = true;
        try {
          mine.set(src());
        } finally {
          busy = false;
        }
        attach();
        return mine;
      };
      mine.unlink = () => {
        detach();
        return mine;
      };
      Object.defineProperty(mine, "source", { get: () => src });
      return mine;
    }
    /** note(id, opts); id = number | [group, n] | 'name' (a push, a button, a touch) */
    note(id, opts = {}) {
      const { note, channel } = resolvePush(this.profile, id);
      const o = Object.assign({}, opts);
      if (o.channel === void 0 && channel != null) o.channel = channel;
      return this.state.note(note, o);
    }
    snapshot() {
      return this.state.snapshot();
    }
    restore(snap) {
      return this.state.restore(snap);
    }
    handleMessage(bytes) {
      if (bytes && bytes[0] === 240) return this.controller ? this.controller.handleSysex(bytes, this) : { type: "sysex", length: bytes.length };
      const b = this.profile.translate ? this.profile.translate(bytes) : bytes;
      return b ? this.state.handleMessage(b) : null;
    }
    // ---- feedback
    /**
     * Queue bytes for the device, paced by profile.pace. A key coalesces: a newer frame with the
     * same key replaces one still waiting. Frames are handed to the transport a short window ahead
     * with a timestamp each (Web MIDI sends them on time itself), so the pacing survives a page
     * whose timers are throttled; what is beyond the window waits here, where it can still be replaced.
     */
    send(bytes, key2) {
      if (!this.transport || !this.transport.send) return false;
      if (key2 !== void 0) this._queue = this._queue.filter((q) => q.key !== key2);
      for (const f of frames(bytes)) this._queue.push({ bytes: f, key: key2 });
      this._drain();
      return true;
    }
    _now() {
      return typeof performance !== "undefined" && performance.now ? performance.now() : Date.now();
    }
    _drain() {
      const pace = this.pace;
      if (!pace) {
        while (this._queue.length) this._put(this._queue.shift().bytes);
        return;
      }
      const now = this._now();
      if (!(this._nextAt > now)) this._nextAt = now;
      const horizon = now + Math.max(pace * 4, 100);
      while (this._queue.length && this._nextAt <= horizon) {
        this._put(this._queue.shift().bytes, this._nextAt);
        this._nextAt += pace;
      }
      if (this._queue.length && !this._timer) {
        this._timer = setTimeout(() => {
          this._timer = null;
          this._drain();
        }, Math.max(1, Math.round((horizon - now) / 2)));
      }
    }
    _put(bytes, at) {
      try {
        this.transport.send(bytes, at);
      } catch (e) {
      }
    }
    /** Send everything waiting now, unpaced (before a release, on close). */
    flush() {
      if (this._timer) {
        clearTimeout(this._timer);
        this._timer = null;
      }
      while (this._queue.length) this._put(this._queue.shift().bytes);
    }
    /** Echo a control's 0..1 position to the device (a display, a ring, a written encoder value). */
    sendFeedback(channel, number, pos) {
      if (!this.opts.feedback || !this.transport || !this.transport.send) return;
      const fb = this.profile.feedback || {};
      if (fb.value === false) return;
      const shown = Math.min(Math.max(pos, 0), 1);
      const at = { number, channel, ...this._where(number, channel) };
      const bytes = fb.value ? fb.value(at, shown, this) : [176 | (channel || 1) - 1, number & 127, Math.round(shown * 127) & 127];
      if (bytes) this.send(bytes, `value:${channel}:${number}`);
    }
    _where(number, channel) {
      const w = this.profile.locate ? this.profile.locate(number, channel) : null;
      return w ? { group: w[0], n: w[1] } : {};
    }
    /** LED colour of a control, a palette index (devices with RGB LEDs). */
    colour(id, index) {
      const fb = this.profile.feedback || {};
      if (!fb.colour) return false;
      const at = this.at(id);
      this._colours.set(`${at.channel}:${at.number}`, index | 0);
      return this.send(fb.colour(at, index | 0, this), `colour:${at.channel}:${at.number}`);
    }
    /** A button lamp, 0..1 (off, dim, bright as the device allows), in the colour the button was given. */
    lamp(id, level2 = 1) {
      const fb = this.profile.feedback || {};
      if (!fb.lamp) return false;
      const at = this.at(id);
      at.colour = this._colours.get(`${at.channel}:${at.number}`);
      const lv = Math.min(Math.max(+level2 || 0, 0), 1);
      this._lamps.set(`${at.channel}:${at.number}`, { id, level: lv });
      return this.send(fb.lamp(at, lv, this), `lamp:${at.channel}:${at.number}`);
    }
    /** A control's own display page: lines of text (devices with a per-control display). */
    text(id, lines, opts = {}) {
      const fb = this.profile.feedback || {};
      if (!fb.text) return false;
      const at = this.at(id);
      return this.send(fb.text(at, [].concat(lines), opts, this), `text:${at.channel}:${at.number}`);
    }
    /** The device's static display (the feedback hook is still called `page`). */
    screen(lines, opts = {}) {
      const fb = this.profile.feedback || {};
      if (!fb.page) return false;
      return this.send(fb.page([].concat(lines), opts, this), "page");
    }
    /** Resend every control value (and colour) to the device. */
    refresh() {
      for (const p of this.state.positions()) this.sendFeedback(p.channel, p.number, p.pos);
      for (const [, rec] of this.state.controls) {
        if (rec.config.colour !== void 0) this.colour(rec.number, rec.config.colour);
        if (rec.config.label !== void 0) this.text(rec.number, [rec.config.label], { show: false });
      }
      for (const { id, level: level2 } of this._lamps.values()) this.lamp(id, level2);
    }
    // ---- transport
    onLabels(fn) {
      this._labelListeners.add(fn);
      return () => this._labelListeners.delete(fn);
    }
    onTransport(fn) {
      this._transportListeners.add(fn);
      return () => this._transportListeners.delete(fn);
    }
    /** Called by an adapter once this device's ports are open (and again when they change). */
    attachTransport(transport) {
      this.transport = transport;
      this.inputs = transport.inputs || [];
      this.outputs = transport.outputs || [];
      if (this.profile.connect) this.send(this.profile.connect(this));
      this.refresh();
      for (const fn of this._transportListeners) {
        try {
          fn(transport);
        } catch (e) {
        }
      }
      if (this.controller) this.controller._transportChanged(this);
    }
    /** Say goodbye to the device (DAW mode off, lamps as they were) without closing the ports. */
    release() {
      if (this.profile.release && this.transport) {
        this.send(this.profile.release(this));
        this.flush();
      }
    }
    close() {
      this.release();
      if (this.transport && this.transport.close) {
        try {
          this.transport.close();
        } catch (e) {
        }
      }
      this.transport = null;
    }
  }
  const defined$1 = (obj) => Object.fromEntries(Object.entries(obj || {}).filter(([, v]) => v !== void 0));
  class Controller {
    constructor(options = {}) {
      this.opts = Object.assign({
        mode: "r2",
        channel: null,
        steps: 64,
        log: false,
        feedback: true,
        profile: null
      }, defined$1(options));
      this.devices = /* @__PURE__ */ new Map();
      this._order = [];
      this.ready = Promise.resolve(this);
      this.onInputsChanged = null;
      this.lastEvent = null;
      this._listeners = /* @__PURE__ */ new Set();
      this._sysexListeners = /* @__PURE__ */ new Set();
      this._transportListeners = /* @__PURE__ */ new Set();
      this._labelListeners = /* @__PURE__ */ new Set();
      this._logging = !!this.opts.log;
      this.add(this.opts.profile, { mode: this.opts.mode, channel: this.opts.channel, steps: this.opts.steps, feedback: this.opts.feedback });
    }
    /** Add a device: add(profile, { id, match, pace, mode, channel, steps, feedback, extra }). The first added is the default. */
    add(profile, options = {}) {
      const dev = new Device(this, profile, Object.assign({ feedback: this.opts.feedback }, options));
      let id = dev.id;
      let i = 2;
      while (this.devices.has(id)) id = `${dev.id}-${i++}`;
      dev.id = id;
      this.devices.set(id, dev);
      this._order.push(dev);
      return dev;
    }
    /** A device by id (or the device itself); undefined when there is none. */
    device(id) {
      return id instanceof Device ? id : this.devices.get(id);
    }
    get default() {
      return this._order[0];
    }
    // ---- the default device's face, as before there were several
    get state() {
      return this.default.state;
    }
    get profile() {
      return this.default.profile;
    }
    set profile(p) {
      this.default.profile = p;
    }
    get transport() {
      return this.default.transport;
    }
    get inputs() {
      return this._order.flatMap((d) => d.inputs);
    }
    get outputs() {
      return this._order.flatMap((d) => d.outputs);
    }
    get last() {
      return this.lastEvent;
    }
    use(profile, extra) {
      return this.default.use(profile, extra);
    }
    names(map) {
      if (!this.profile) throw new Error("midi.names: call use(profile) first");
      return this.default.names(map);
    }
    cc(id, a, b, c) {
      return this.default.cc(id, a, b, c);
    }
    alias(id, ofId) {
      return this.default.alias(id, ofId);
    }
    link(id, source, opts) {
      return this.default.link(id, source, opts);
    }
    note(id, opts) {
      return this.default.note(id, opts);
    }
    snapshot() {
      return this.default.snapshot();
    }
    restore(snap) {
      return this.default.restore(snap);
    }
    sendFeedback(channel, number, pos) {
      return this.default.sendFeedback(channel, number, pos);
    }
    colour(id, index) {
      return this.default.colour(id, index);
    }
    lamp(id, level2) {
      return this.default.lamp(id, level2);
    }
    text(id, lines, opts) {
      return this.default.text(id, lines, opts);
    }
    screen(lines, opts) {
      return this.default.screen(lines, opts);
    }
    /** Resend every device's control values. */
    refresh() {
      for (const d of this._order) d.refresh();
    }
    /** Feed a message: to the device named in meta ({ device: id | Device }), else the default. */
    handleMessage(bytes, meta) {
      const dev = meta && meta.device && this.device(meta.device) || this.default;
      return dev.handleMessage(bytes);
    }
    /** System exclusive messages go to onSysex listeners (bytes, device), not to the value model. */
    handleSysex(bytes, device = this.default) {
      for (const fn of this._sysexListeners) fn(bytes, device);
      return { type: "sysex", length: bytes.length, device: device && device.id };
    }
    onSysex(fn) {
      this._sysexListeners.add(fn);
      return () => this._sysexListeners.delete(fn);
    }
    /** Every event from every device (ev.device says which). */
    onEvent(fn) {
      this._listeners.add(fn);
      return () => this._listeners.delete(fn);
    }
    /** Called after the default device's ports opened or changed (legacy; device.onTransport for others). */
    onTransport(fn) {
      this._transportListeners.add(fn);
      return () => this._transportListeners.delete(fn);
    }
    /** Called whenever a control on the default device is registered with a label. */
    onLabels(fn) {
      this._labelListeners.add(fn);
      return () => this._labelListeners.delete(fn);
    }
    _emit(ev, device) {
      this.lastEvent = ev;
      if (this._logging) console.log(`[midi${this._order.length > 1 ? " " + device.id : ""}]`, describeEvent(ev));
      for (const fn of this._listeners) fn(ev);
    }
    _labels(device) {
      if (device !== this.default) return;
      for (const l of this._labelListeners) {
        try {
          l();
        } catch (e) {
        }
      }
    }
    _transportChanged(device) {
      if (this.onInputsChanged) this.onInputsChanged(this.inputs);
      if (device !== this.default) return;
      for (const fn of this._transportListeners) {
        try {
          fn(device.transport);
        } catch (e) {
        }
      }
    }
    learn(on = true) {
      this._logging = !!on;
      console.log(`[midi] learn ${this._logging ? "on" : "off"}`);
      return this._logging;
    }
    /** A legacy single-port adapter attaches to the default device. */
    attachTransport(transport) {
      this.default.attachTransport(transport);
    }
    /** Release every device (DAW modes off) and close their ports. */
    close() {
      for (const d of this._order) d.close();
    }
  }
  const KORG = 66;
  const NANO_KONTROL2 = [19, 1];
  const INQUIRY = [240, 126, 127, 6, 1, 247];
  const SCENE_BYTES = 339;
  const GLOBAL_CHANNEL = 0;
  const LED_MODE = 2;
  const INTERNAL = 0;
  const EXTERNAL = 1;
  function channelOf(frame) {
    if (!frame || frame.length < 8 || frame[0] !== 240 || frame[1] !== 126) return null;
    if (frame[3] !== 6 || frame[4] !== 2 || frame[5] !== KORG || frame[6] !== NANO_KONTROL2[0] || frame[7] !== NANO_KONTROL2[1]) return null;
    return frame[2] & 15;
  }
  const head = (channel) => [240, KORG, 64 | channel & 15, 0, 1, 19, 0, 127, 127, 2, 3, 5, 64];
  function sceneRequest(channel) {
    return [240, KORG, 64 | channel & 15, 0, 1, 19, 0, 31, 16, 0, 247];
  }
  function pack(data) {
    const out = [];
    for (let i = 0; i < data.length; i += 7) {
      const group = data.slice(i, i + 7);
      out.push(group.reduce((top, byte, j) => top | byte >> 7 << j, 0));
      for (const byte of group) out.push(byte & 127);
    }
    return out;
  }
  function unpack(wire) {
    const out = [];
    for (let i = 0; i < wire.length; i += 8) {
      const top = wire[i];
      for (let j = 1; j < 8 && i + j < wire.length; j++) out.push(wire[i + j] & 127 | (top >> j - 1 & 1) << 7);
    }
    return out;
  }
  const packedLength = (len) => len + Math.ceil(len / 7);
  function sceneIn(channel, frame) {
    const h = head(channel);
    if (!frame || frame.length !== h.length + packedLength(SCENE_BYTES) + 1 || frame[frame.length - 1] !== 247) return null;
    for (let i = 0; i < h.length; i++) if (frame[i] !== h[i]) return null;
    const scene = unpack(frame.slice(h.length, frame.length - 1));
    return scene.length === SCENE_BYTES ? scene : null;
  }
  function sceneDump(channel, scene) {
    if (!scene || scene.length !== SCENE_BYTES) throw new Error(`nano: a scene is ${SCENE_BYTES} bytes`);
    return [...head(channel), ...pack(scene), 247];
  }
  function ackIn(channel, frame) {
    const h = [240, KORG, 64 | channel & 15, 0, 1, 19, 0, 95];
    if (!frame || frame.length !== 11 || frame[9] !== 0 || frame[10] !== 247) return null;
    for (let i = 0; i < h.length; i++) if (frame[i] !== h[i]) return null;
    return frame[8] === 35 ? true : frame[8] === 36 ? false : null;
  }
  const REPLY_MS = 1500;
  function nanoTools(controller, device) {
    const st = { channel: null, taken: false, restore: null, step: null, listeners: /* @__PURE__ */ new Set() };
    device.nano = st;
    let timer = null;
    const say = (what) => console.warn(`[midi ${device.id}] ${what}`);
    const done = (taken, why) => {
      st.step = "done";
      st.taken = taken;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (why) say(why);
      if (taken) device.refresh();
      for (const fn of st.listeners) {
        try {
          fn(st);
        } catch (e) {
        }
      }
    };
    const expect = (step) => {
      st.step = step;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => done(false, `no answer to the ${step === "inquiry" ? "device inquiry" : step === "scene" ? "scene request" : "scene"}; its buttons light only while held`), REPLY_MS);
    };
    device.onTransport((t) => {
      if (!t || !t.sysex) {
        say("no sysex access: its buttons light only while held");
        return;
      }
      st.channel = null;
      st.taken = false;
      expect("inquiry");
      device.send(INQUIRY);
    });
    controller.onSysex((bytes, dev) => {
      if (dev !== device) return;
      if (st.step === "inquiry") {
        const c = channelOf(bytes);
        if (c === null) return;
        st.channel = c;
        expect("scene");
        device.send(sceneRequest(c));
      } else if (st.step === "scene") {
        const scene = sceneIn(st.channel, bytes);
        if (!scene) return;
        if (scene[GLOBAL_CHANNEL] !== st.channel) return done(false, `its scene reads channel ${scene[GLOBAL_CHANNEL] + 1} where it answered on ${st.channel + 1}`);
        if (scene[LED_MODE] === EXTERNAL) return done(true);
        st.restore = scene.slice();
        st.restore[LED_MODE] = INTERNAL;
        const flipped = scene.slice();
        flipped[LED_MODE] = EXTERNAL;
        expect("ack");
        device.send(sceneDump(st.channel, flipped));
      } else if (st.step === "ack") {
        const ok = ackIn(st.channel, bytes);
        if (ok === null) return;
        done(ok, ok ? null : "the surface refused the scene; its buttons light only while held");
      }
    });
    device.profile.release = () => st.restore && st.channel !== null ? [sceneDump(st.channel, st.restore)] : [];
    st.onReady = (fn) => {
      st.listeners.add(fn);
      return () => st.listeners.delete(fn);
    };
    return st;
  }
  const palette = [
    "#616161",
    "#b3b3b3",
    "#dddddd",
    "#ffffff",
    "#ffb3b3",
    "#ff6161",
    "#dd6161",
    "#b36161",
    // 0..7
    "#fff3d5",
    "#ffb361",
    "#dd8c61",
    "#b37661",
    "#ffeea1",
    "#ffff61",
    "#dddd61",
    "#b3b361",
    // 8..15
    "#ddffa1",
    "#c2ff61",
    "#a1dd61",
    "#81b361",
    "#c2ffb3",
    "#61ff61",
    "#61dd61",
    "#61b361",
    // 16..23
    "#c2ffc2",
    "#61ff8c",
    "#61dd76",
    "#61b36b",
    "#c2ffcc",
    "#61ffcc",
    "#61dda1",
    "#61b381",
    // 24..31
    "#c2fff3",
    "#61ffe9",
    "#61ddc2",
    "#61b396",
    "#c2f3ff",
    "#61eeff",
    "#61c7dd",
    "#61a1b3",
    // 32..39
    "#c2ddff",
    "#61c7ff",
    "#61a1dd",
    "#6181b3",
    "#a18cff",
    "#6161ff",
    "#6161dd",
    "#6161b3",
    // 40..47
    "#ccb3ff",
    "#a161ff",
    "#8161dd",
    "#7661b3",
    "#ffb3ff",
    "#ff61ff",
    "#dd61dd",
    "#b361b3",
    // 48..55
    "#ffb3d5",
    "#ff61c2",
    "#dd61a1",
    "#b3618c",
    "#ff7661",
    "#e9b361",
    "#ddc261",
    "#a1a161",
    // 56..63
    "#61b361",
    "#61b38c",
    "#618cd5",
    "#6161ff",
    "#61b3b3",
    "#8c61f3",
    "#ccb3c2",
    "#8c7681",
    // 64..71
    "#ff6161",
    "#f3ffa1",
    "#eefc61",
    "#ccff61",
    "#76dd61",
    "#61ffcc",
    "#61e9ff",
    "#61a1ff",
    // 72..79
    "#8c61ff",
    "#cc61fc",
    "#ee8cdd",
    "#a17661",
    "#ffa161",
    "#ddf961",
    "#d5ff8c",
    "#61ff61",
    // 80..87
    "#b3ffa1",
    "#ccfcd5",
    "#b3fff6",
    "#cce4ff",
    "#a1c2f6",
    "#d5c2f9",
    "#f98cff",
    "#ff61cc",
    // 88..95
    "#ffc261",
    "#f3ee61",
    "#e4ff61",
    "#ddcc61",
    "#b3a161",
    "#61ba76",
    "#76c28c",
    "#8181a1",
    // 96..103
    "#818ccc",
    "#ccaa81",
    "#dd6161",
    "#f9b3a1",
    "#f9ba76",
    "#fff38c",
    "#e9f9a1",
    "#d5ee76",
    // 104..111
    "#8181a1",
    "#f9f9d5",
    "#ddfce4",
    "#e9e9ff",
    "#e4d5ff",
    "#b3b3b3",
    "#d5d5d5",
    "#f9ffff",
    // 112..119
    "#e96161",
    "#aa6161",
    "#81f661",
    "#61b361",
    "#f3ee61",
    "#b3a161",
    "#eec261",
    "#c27661"
    // 120..127
  ];
  const families = {
    red: 4,
    orange: 8,
    yellow: 12,
    lime: 16,
    green: 20,
    spring: 24,
    turquoise: 28,
    cyan: 32,
    sky: 36,
    blue: 40,
    indigo: 44,
    purple: 48,
    magenta: 52,
    pink: 56
  };
  const LEVEL = { light: 0, full: 1, mid: 2, dim: 3 };
  const OFF = 0;
  const WHITE = 3;
  function hue(family2, lvl = LEVEL.full) {
    const base = typeof family2 === "string" ? families[family2] : family2;
    if (base === void 0 || base < 4 || base > 56 || base % 4) throw new Error(`palette.hue: unknown family ${family2}`);
    return base + Math.max(0, Math.min(3, lvl | 0));
  }
  function level(index) {
    return index >= 4 && index < 60 ? index % 4 : null;
  }
  function family(index) {
    return index >= 4 && index < 60 ? [0, 1, 2, 3].map((l) => index - index % 4 + l) : null;
  }
  const rgbOf = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const rgbs = palette.map(rgbOf);
  function nearest(hex) {
    const [r, g, b] = rgbOf(hex.startsWith("#") ? hex : "#" + hex);
    if (r + g + b === 0) return OFF;
    let best = 1, bestD = Infinity;
    for (let i = 1; i < 128; i++) {
      const [pr, pg, pb] = rgbs[i];
      const d = (pr - r) ** 2 + (pg - g) ** 2 + (pb - b) ** 2;
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    return best;
  }
  const ableton = { off: 0, white: 3, whiteHalf: 1, green: 21, greenHalf: 27, red: 5, redHalf: 7, blue: 41, blueHalf: 43, orange: 96, orangeHalf: 83, yellow: 97, purple: 53, turquoise: 39, darkBlue: 47 };
  const palette$1 = /* @__PURE__ */ Object.freeze(/* @__PURE__ */ Object.defineProperty({
    __proto__: null,
    LEVEL,
    OFF,
    WHITE,
    ableton,
    families,
    family,
    hue,
    level,
    nearest,
    palette
  }, Symbol.toStringTag, { value: "Module" }));
  const matcher = (filter) => (name) => {
    if (!filter) return true;
    if (filter instanceof RegExp) return filter.test(name);
    return name.toLowerCase().includes(String(filter).toLowerCase());
  };
  const defined = (obj) => Object.fromEntries(Object.entries(obj || {}).filter(([, v]) => v !== void 0));
  async function connectWebMidi(controller, options = {}) {
    const opts = Object.assign({
      inputFilter: null,
      outputFilter: controller.profile && controller.profile.match || null,
      sysex: false,
      log: true
    }, defined(options));
    if (opts.outputFilter === null && controller.opts.feedback) {
      console.warn("[midi] feedback with no outputFilter: sending to every output, including loopbacks");
    }
    if (typeof navigator === "undefined" || !navigator.requestMIDIAccess) {
      console.warn("[midi] Web MIDI is not available here; controls keep their initial values");
      return controller;
    }
    let access;
    try {
      access = await navigator.requestMIDIAccess({ sysex: opts.sysex });
    } catch (e) {
      if (opts.sysex) {
        console.warn("[midi] no sysex access (" + e.message + "); carrying on without it");
        opts.sysex = false;
        try {
          access = await navigator.requestMIDIAccess({ sysex: false });
        } catch (e2) {
          access = null;
        }
      }
      if (!access) {
        console.warn("[midi] MIDI access refused:", e.message);
        return controller;
      }
    }
    const wired = [];
    let lastKey = null;
    const plan = () => {
      const ins = [...access.inputs.values()];
      const outs = [...access.outputs.values()];
      const claimedIn = /* @__PURE__ */ new Set();
      const claimedOut = /* @__PURE__ */ new Set();
      const devices = [...controller._order.filter((d) => d !== controller.default), controller.default];
      return devices.map((dev) => {
        const isDefault = dev === controller.default;
        const m = isDefault ? matcher(opts.inputFilter) : matcher(dev.match);
        const mo = isDefault ? matcher(opts.outputFilter) : matcher(dev.match);
        const feedback = controller.opts.feedback && dev.opts.feedback !== false;
        const inputs = ins.filter((i) => !claimedIn.has(i.id) && m(i.name));
        const outputs = feedback ? outs.filter((o) => !claimedOut.has(o.id) && mo(o.name)) : [];
        for (const i of inputs) claimedIn.add(i.id);
        for (const o of outputs) claimedOut.add(o.id);
        return { dev, inputs, outputs };
      });
    };
    const attach = () => {
      const p = plan();
      const key2 = p.map(({ dev, inputs, outputs }) => `${dev.id}:${inputs.map((i) => i.id).join("|")}#${outputs.map((o) => o.id).join("|")}`).join(";");
      if (key2 === lastKey) return;
      lastKey = key2;
      for (const input of wired) input.onmidimessage = null;
      wired.length = 0;
      for (const { dev, inputs, outputs } of p) {
        for (const input of inputs) {
          input.onmidimessage = (msg) => dev.handleMessage(msg.data);
          wired.push(input);
        }
        const transport = {
          name: "web-midi",
          sysex: !!opts.sysex,
          access,
          inputs: inputs.map((i) => i.name),
          outputs: outputs.map((o) => o.name),
          // `at` is a DOMHighResTimeStamp: Web MIDI holds the message until then (paced feedback)
          send: (bytes, at) => {
            for (const o of outputs) at ? o.send(bytes, at) : o.send(bytes);
          },
          close: () => {
            for (const input of inputs) input.onmidimessage = null;
            access.onstatechange = null;
          }
        };
        if (opts.log) {
          const who = controller._order.length > 1 ? ` ${dev.id}` : "";
          console.log(`[midi${who}] listening on: ${transport.inputs.join(", ") || "(no inputs)"}` + (controller.opts.feedback ? `; feedback to: ${transport.outputs.join(", ") || "(no outputs)"}` : ""));
        }
        dev.attachTransport(transport);
      }
    };
    attach();
    access.onstatechange = attach;
    return controller;
  }
  function connectVirtual(controller, { name = "virtual" } = {}) {
    const transport = {
      name,
      inputs: [name],
      outputs: [name],
      sent: [],
      at: [],
      // the timestamp each frame was scheduled for (undefined = now)
      send: (bytes, at) => {
        transport.sent.push(Array.from(bytes));
        transport.at.push(at);
      },
      close: () => {
      }
    };
    controller.attachTransport(transport);
    return transport;
  }
  const MEMORY_OFFSET = 2816;
  const MEMORY_SIZE = 62720;
  const DEVICE_ID_EC4 = 11;
  const PAGE = 64;
  const ADDR = {
    key1: 2816 - MEMORY_OFFSET,
    // push mode(1) + push number(7), 16 bytes per group
    setupNames: 7104 - MEMORY_OFFSET,
    // 16 x 4 chars
    groupNames: 7168 - MEMORY_OFFSET,
    // 16 setups x 16 groups x 4 chars
    setupData: 8192 - MEMORY_OFFSET,
    // 192 bytes per group (see FIELD)
    key2: 57344 - MEMORY_OFFSET
    // push display/lower, link/upper, 32 bytes per group
  };
  const GROUP_BYTES = 192;
  const KEY1_GROUP_BYTES = 16;
  const KEY2_GROUP_BYTES = 32;
  const FIELD = {
    typeChannel: 0,
    // type bits 4..7, channel-1 bits 0..3
    linkNumber: 16,
    // link bit 7, command number bits 0..6
    numberHigh: 32,
    // NRPN MSB
    lower: 48,
    upper: 64,
    modeScale: 80,
    // mode bits 4..7, display scale bits 0..3
    msbs: 96,
    // upper msb bits 4..7, lower msb bits 0..3 (14-bit ranges)
    pushTypeChannel: 112,
    names: 128
    // 16 x 4 chars
  };
  const TYPES = ["CCR1", "CCR2", "CCab", "PrgC", "CCAh", "PBnd", "AftT", "Note", "NRPN"];
  const MODES = ["Div8", "Div4", "Div2", "Acc0", "Acc1", "Acc2", "Acc3", "LSp2", "LSp4", "LSp6"];
  const SCALES = ["off", "127", "100", "1000", "+-63", "+-50", "+-500", "ONOF", "9999"];
  const PUSH_TYPES = ["Off", "Note", "CC", "PrgC", "PBnd", "AftT", "Grp", "Set", "Acc0", "Acc3", "LSp6", "Min", "Max"];
  const NAME_OK = /^[0-9A-Za-z .\/-]*$/;
  function normalizeName(name) {
    const s = String(name ?? "").slice(0, 4);
    if (!NAME_OK.test(s)) throw new Error(`EC4 name "${name}": only 0-9 A-Z a-z space . / - allowed`);
    return s.padEnd(4, " ");
  }
  const enumIndex = (list, v, what) => {
    if (typeof v === "number") return v;
    const i = list.indexOf(v);
    if (i < 0) throw new Error(`EC4 ${what} "${v}": use one of ${list.join(", ")}`);
    return i;
  };
  class Ec4Image {
    /** @param {Uint8Array} [data] a MEMORY_SIZE image; empty (zeroed, blank names) when omitted */
    constructor(data = null) {
      this.data = data ? Uint8Array.from(data) : new Uint8Array(MEMORY_SIZE);
      if (this.data.length !== MEMORY_SIZE) throw new Error(`EC4 image must be ${MEMORY_SIZE} bytes, got ${this.data.length}`);
      this.version = null;
    }
    static blank() {
      const img = new Ec4Image();
      for (let s = 1; s <= 16; s++) {
        img.setSetupName(s, `SE${String(s).padStart(2, "0")}`);
        for (let g = 1; g <= 16; g++) {
          img.setGroupName(s, g, `GR${String(g).padStart(2, "0")}`);
          for (let e = 1; e <= 16; e++) {
            img.setEncoder(s, g, e, { type: "CCab", channel: 1, number: e - 1, lower: 0, upper: 127, mode: "Acc0", scale: "127", name: `EC${String(e).padStart(2, "0")}` });
          }
        }
      }
      return img;
    }
    _check(s, g, e) {
      if (s < 1 || s > 16) throw new Error(`EC4 setup ${s} out of range 1..16`);
      if (g !== void 0 && (g < 1 || g > 16)) throw new Error(`EC4 group ${g} out of range 1..16`);
      if (e !== void 0 && (e < 1 || e > 16)) throw new Error(`EC4 encoder ${e} out of range 1..16`);
    }
    _groupBase(s, g) {
      return ADDR.setupData + ((s - 1) * 16 + (g - 1)) * GROUP_BYTES;
    }
    _key1Base(s, g) {
      return ADDR.key1 + ((s - 1) * 16 + (g - 1)) * KEY1_GROUP_BYTES;
    }
    _key2Base(s, g) {
      return ADDR.key2 + ((s - 1) * 16 + (g - 1)) * KEY2_GROUP_BYTES;
    }
    _str(addr) {
      return String.fromCharCode(...this.data.subarray(addr, addr + 4));
    }
    _putStr(addr, name) {
      const n = normalizeName(name);
      for (let i = 0; i < 4; i++) this.data[addr + i] = n.charCodeAt(i);
    }
    getSetupName(s) {
      this._check(s);
      return this._str(ADDR.setupNames + (s - 1) * 4);
    }
    setSetupName(s, name) {
      this._check(s);
      this._putStr(ADDR.setupNames + (s - 1) * 4, name);
      return this;
    }
    getGroupName(s, g) {
      this._check(s, g);
      return this._str(ADDR.groupNames + (s - 1) * 64 + (g - 1) * 4);
    }
    setGroupName(s, g, name) {
      this._check(s, g);
      this._putStr(ADDR.groupNames + (s - 1) * 64 + (g - 1) * 4, name);
      return this;
    }
    getEncoderName(s, g, e) {
      this._check(s, g, e);
      return this._str(this._groupBase(s, g) + FIELD.names + (e - 1) * 4);
    }
    setEncoderName(s, g, e, name) {
      this._check(s, g, e);
      this._putStr(this._groupBase(s, g) + FIELD.names + (e - 1) * 4, name);
      return this;
    }
    /** All settings of one encoder, with enum names. */
    getEncoder(s, g, e) {
      this._check(s, g, e);
      const d = this.data, b = this._groupBase(s, g), i = e - 1;
      const k1 = this._key1Base(s, g), k2 = this._key2Base(s, g);
      return {
        type: TYPES[d[b + FIELD.typeChannel + i] >> 4] ?? d[b + FIELD.typeChannel + i] >> 4,
        channel: (d[b + FIELD.typeChannel + i] & 15) + 1,
        number: d[b + FIELD.linkNumber + i] & 127,
        link: !!(d[b + FIELD.linkNumber + i] & 128),
        numberHigh: d[b + FIELD.numberHigh + i],
        lower: d[b + FIELD.lower + i] + ((d[b + FIELD.msbs + i] & 15) << 8),
        upper: d[b + FIELD.upper + i] + (d[b + FIELD.msbs + i] >> 4 << 8),
        mode: MODES[d[b + FIELD.modeScale + i] >> 4] ?? d[b + FIELD.modeScale + i] >> 4,
        scale: SCALES[d[b + FIELD.modeScale + i] & 15] ?? d[b + FIELD.modeScale + i] & 15,
        name: this.getEncoderName(s, g, e),
        push: {
          type: PUSH_TYPES[d[b + FIELD.pushTypeChannel + i] >> 4] ?? d[b + FIELD.pushTypeChannel + i] >> 4,
          channel: (d[b + FIELD.pushTypeChannel + i] & 15) + 1,
          mode: d[k1 + i] >> 7,
          number: d[k1 + i] & 127,
          display: d[k2 + i] >> 7,
          lower: d[k2 + i] & 127,
          link: d[k2 + 16 + i] >> 7,
          upper: d[k2 + 16 + i] & 127
        }
      };
    }
    /** Set any subset of an encoder's settings; enum names or raw numbers accepted. */
    setEncoder(s, g, e, v = {}) {
      this._check(s, g, e);
      const d = this.data, b = this._groupBase(s, g), i = e - 1;
      const k1 = this._key1Base(s, g), k2 = this._key2Base(s, g);
      const setHi = (addr, hi) => {
        d[addr] = d[addr] & 15 | (hi & 15) << 4;
      };
      const setLo = (addr, lo) => {
        d[addr] = d[addr] & 240 | lo & 15;
      };
      if (v.type !== void 0) setHi(b + FIELD.typeChannel + i, enumIndex(TYPES, v.type, "type"));
      if (v.channel !== void 0) setLo(b + FIELD.typeChannel + i, v.channel - 1);
      if (v.number !== void 0) d[b + FIELD.linkNumber + i] = d[b + FIELD.linkNumber + i] & 128 | v.number & 127;
      if (v.link !== void 0) d[b + FIELD.linkNumber + i] = d[b + FIELD.linkNumber + i] & 127 | (v.link ? 128 : 0);
      if (v.numberHigh !== void 0) d[b + FIELD.numberHigh + i] = v.numberHigh & 255;
      if (v.lower !== void 0) {
        d[b + FIELD.lower + i] = v.lower & 255;
        setLo(b + FIELD.msbs + i, v.lower >> 8);
      }
      if (v.upper !== void 0) {
        d[b + FIELD.upper + i] = v.upper & 255;
        setHi(b + FIELD.msbs + i, v.upper >> 8);
      }
      if (v.mode !== void 0) setHi(b + FIELD.modeScale + i, enumIndex(MODES, v.mode, "mode"));
      if (v.scale !== void 0) setLo(b + FIELD.modeScale + i, enumIndex(SCALES, v.scale, "scale"));
      if (v.name !== void 0) this.setEncoderName(s, g, e, v.name);
      const p = v.push || {};
      if (p.type !== void 0) setHi(b + FIELD.pushTypeChannel + i, enumIndex(PUSH_TYPES, p.type, "push type"));
      if (p.channel !== void 0) setLo(b + FIELD.pushTypeChannel + i, p.channel - 1);
      if (p.mode !== void 0) d[k1 + i] = d[k1 + i] & 127 | (p.mode ? 128 : 0);
      if (p.number !== void 0) d[k1 + i] = d[k1 + i] & 128 | p.number & 127;
      if (p.display !== void 0) d[k2 + i] = d[k2 + i] & 127 | (p.display ? 128 : 0);
      if (p.lower !== void 0) d[k2 + i] = d[k2 + i] & 128 | p.lower & 127;
      if (p.link !== void 0) d[k2 + 16 + i] = d[k2 + 16 + i] & 127 | (p.link ? 128 : 0);
      if (p.upper !== void 0) d[k2 + 16 + i] = d[k2 + 16 + i] & 128 | p.upper & 127;
      return this;
    }
    /** Apply { [encoder]: name } or { [encoder]: {settings} } to one group. */
    labelGroup(s, g, map) {
      for (const [e, v] of Object.entries(map)) {
        if (typeof v === "string") this.setEncoderName(s, g, Number(e), v);
        else this.setEncoder(s, g, Number(e), v);
      }
      return this;
    }
    /** Human summary of one group. */
    describeGroup(s, g) {
      const lines = [`Setup ${s} "${this.getSetupName(s)}"  group ${g} "${this.getGroupName(s, g)}"`];
      for (let e = 1; e <= 16; e++) {
        const x = this.getEncoder(s, g, e);
        lines.push(`  ${String(e).padStart(2)} "${x.name}" ${x.type} ch${x.channel} #${x.number} ${x.mode} disp ${x.scale} ${x.lower}..${x.upper}  push ${x.push.type}`);
      }
      return lines.join("\n");
    }
  }
  const hilo = (v) => [32 | v >> 4 & 15, 16 | v & 15];
  function encodeDump(image, { version = [2, 4] } = {}) {
    const data = image instanceof Ec4Image ? image.data : image;
    if (data.length !== MEMORY_SIZE) throw new Error(`EC4 image must be ${MEMORY_SIZE} bytes`);
    const out = [
      240,
      0,
      0,
      0,
      65,
      ...hilo(DEVICE_ID_EC4),
      // download start, device id
      66,
      ...hilo(3),
      // type: all setups
      67,
      ...hilo(version[0]),
      // app id high
      68,
      ...hilo(version[1])
    ];
    const pages = data.length / PAGE;
    for (let p = 0; p < pages; p++) {
      const pos = p * PAGE;
      const addr = pos + MEMORY_OFFSET;
      out.push(73, ...hilo(addr >> 8), 74, ...hilo(addr & 255));
      let crc = 0;
      for (let i = 0; i < PAGE; i++) {
        out.push(77, ...hilo(data[pos + i]));
        crc += data[pos + i];
      }
      crc &= 65535;
      out.push(75, ...hilo(crc >> 8), 76, ...hilo(crc & 255));
      for (let i = 0; i < 30; i++) out.push(0);
    }
    out.push(79, ...hilo(DEVICE_ID_EC4), 247);
    return Uint8Array.from(out);
  }
  function parseDump(bytes) {
    if (!bytes || bytes.length < 4 || bytes[0] !== 240) throw new Error("EC4 sysex: not a sysex dump");
    if (bytes[1] | bytes[2] | bytes[3]) throw new Error("EC4 sysex: wrong manufacturer id");
    const img = new Ec4Image();
    let ix = 4, version = 0, addr = 0, page = new Uint8Array(PAGE), pi = 0, crc = 0, done = false, pagesSeen = 0;
    while (!done) {
      while (ix < bytes.length && bytes[ix] === 0) ix++;
      if (ix > bytes.length - 3) throw new Error("EC4 sysex: data incomplete");
      const cmd = bytes[ix], val = (bytes[ix + 1] & 15) << 4 | bytes[ix + 2] & 15;
      ix += 3;
      switch (cmd) {
        case 65:
          if (val !== DEVICE_ID_EC4) throw new Error(`EC4 sysex: dump is for device id ${val}, not the EC4`);
          break;
        case 66:
          if (val !== 3) throw new Error(`EC4 sysex: download type ${val} (only "all setups" = 3 supported)`);
          break;
        case 67:
          version += val;
          break;
        case 68:
          version += val / 10;
          break;
        case 73:
          addr = val << 8;
          break;
        case 74:
          addr |= val;
          break;
        case 77:
          if (pi < PAGE) {
            page[pi++] = val;
            crc += val;
          }
          break;
        case 75:
          crc = crc & 65535;
          if (crc >> 8 !== val) throw new Error(`EC4 sysex: CRC high mismatch at page ${addr.toString(16)}`);
          break;
        case 76: {
          if ((crc & 255) !== val) throw new Error(`EC4 sysex: CRC low mismatch at page ${addr.toString(16)}`);
          const off = addr - MEMORY_OFFSET;
          if (off >= 0 && off + pi <= MEMORY_SIZE) img.data.set(page.subarray(0, pi), off);
          pagesSeen++;
          page = new Uint8Array(PAGE);
          pi = 0;
          crc = 0;
          break;
        }
        case 79:
          done = true;
          break;
        case 247:
          done = true;
          break;
      }
    }
    img.version = version;
    img.pages = pagesSeen;
    return img;
  }
  const EC4_HEAD = [240, 0, 0, 0, 78, 44, 27];
  const NAME_WIDTH = 4;
  const NAMES_PER_GROUP = 16;
  const ROW_WIDTH = 20;
  const ROWS = 4;
  const BLANK_NAME = "----";
  const nib = (v) => [32 | v >> 4 & 15, 16 | v & 15];
  const chars = (text) => Array.from(text, (c) => [77, ...nib(c.charCodeAt(0))]).flat();
  function fit(text, width) {
    const s = String(text ?? "").replace(/[^\x20-\x7e]/g, " ");
    return s.length >= width ? s.slice(0, width) : s.padEnd(width, " ");
  }
  function normalizeNames(names) {
    const out = Array(NAMES_PER_GROUP).fill(BLANK_NAME);
    const put = (i, n) => {
      if (i >= 0 && i < NAMES_PER_GROUP && n != null) out[i] = fit(n, NAME_WIDTH);
    };
    if (Array.isArray(names)) names.forEach((n, i) => put(i, n));
    else if (names && typeof names === "object") for (const [e, n] of Object.entries(names)) put(Number(e) - 1, n);
    return out;
  }
  function namesBytes(names) {
    return [...EC4_HEAD, 78, 34, 16, 74, ...nib(0), ...chars(normalizeNames(names).join("")), 247];
  }
  function clearNamesBytes() {
    return namesBytes([]);
  }
  function screenBytes(rows) {
    const list = Array.isArray(rows) ? rows : String(rows ?? "").split("\n");
    const text = Array.from({ length: ROWS }, (_, i) => fit(list[i], ROW_WIDTH)).join("");
    return [...EC4_HEAD, 78, 34, 19, 74, ...nib(0), ...chars(text), 78, 34, 20, 247];
  }
  function hideScreenBytes() {
    return [...EC4_HEAD, 78, 34, 21, 247];
  }
  const selectBytes = (setup, group) => [...EC4_HEAD, 78, 40, 16 | setup - 1, 78, 36, 16 | group - 1, 247];
  const QUERY_BYTES = [240, 0, 0, 0, 78, 32, 16, 247];
  const parseSelect = (b) => b.length === 14 && EC4_HEAD.every((v, i) => b[i] === v) && b[7] === 78 && b[8] === 40 && b[10] === 78 && b[11] === 36 ? { setup: (b[9] & 15) + 1, group: (b[12] & 15) + 1 } : null;
  class Ec4Labels {
    constructor() {
      this.map = /* @__PURE__ */ new Map();
    }
    static key(setup, group) {
      return `${setup}:${group}`;
    }
    /** Replace (array) or merge ({ encoder: name }) the names of one group. */
    set(setup, group, names) {
      const k = Ec4Labels.key(setup, group);
      if (Array.isArray(names) || !names) {
        this.map.set(k, normalizeNames(names));
        return this;
      }
      const cur = this.map.get(k) || Array(NAMES_PER_GROUP).fill(BLANK_NAME);
      const add = normalizeNames(names);
      for (const [e, n] of Object.entries(names)) {
        const i = Number(e) - 1;
        if (i >= 0 && i < NAMES_PER_GROUP && n != null) cur[i] = add[i];
      }
      this.map.set(k, cur);
      return this;
    }
    get(setup, group) {
      return this.map.get(Ec4Labels.key(setup, group)) || null;
    }
    clear(setup, group) {
      if (setup === void 0) this.map.clear();
      else if (group === void 0) for (const k of [...this.map.keys()]) {
        if (k.startsWith(`${setup}:`)) this.map.delete(k);
      }
      else this.map.delete(Ec4Labels.key(setup, group));
      return this;
    }
    /** Groups that have names in a setup, ascending. */
    groups(setup) {
      return [...this.map.keys()].filter((k) => k.startsWith(`${setup}:`)).map((k) => Number(k.split(":")[1])).sort((a, b) => a - b);
    }
  }
  function labelsFromControls(controller, setup) {
    const labels = new Ec4Labels();
    const profile = controller.profile;
    if (!profile || !profile.locate) return labels;
    const byKey = /* @__PURE__ */ new Map();
    for (const [name, id] of Object.entries(profile.names || {})) {
      try {
        const at = Array.isArray(id) ? profile.encoder(id[0], id[1]) : typeof id === "number" ? { number: id, channel: profile.channel } : null;
        if (at) byKey.set(`${at.channel ?? "*"}:${at.number}`, name);
      } catch (e) {
      }
    }
    for (const rec of controller.state.controls.values()) {
      for (const a of rec.aliases || []) {
        const at = profile.locate(a.number, a.channel);
        if (!at) continue;
        const label = rec.config.label ?? byKey.get(`${a.channel ?? "*"}:${a.number}`) ?? byKey.get(`*:${a.number}`);
        if (label == null) continue;
        labels.set(setup, at[0], { [at[1]]: label });
      }
    }
    return labels;
  }
  const SELECT_SETTLE_MS = 80;
  const QUERY_AFTER_CONNECT_MS = 300;
  function ec4Tools(controller) {
    const selectListeners = /* @__PURE__ */ new Set();
    const canSend = () => !!(controller.transport && controller.transport.send && controller.transport.sysex);
    const sendBytes = (bytes) => {
      if (!canSend()) return false;
      try {
        controller.transport.send(bytes);
      } catch (e) {
        return false;
      }
      return true;
    };
    controller.onSysex((bytes) => {
      const at = parseSelect(bytes);
      if (!at) return;
      tools.where = at;
      for (const fn of selectListeners) {
        try {
          fn(at);
        } catch (e) {
        }
      }
      if (display.auto) display.refresh();
    });
    controller.onTransport((t) => {
      if (t && t.sysex && display.auto) setTimeout(() => tools.query(), QUERY_AFTER_CONNECT_MS);
    });
    let labelTimer = null;
    controller.onLabels(() => {
      if (!display.auto || labelTimer) return;
      labelTimer = setTimeout(() => {
        labelTimer = null;
        display.fromControls();
      }, 0);
    });
    const homeSetup = () => controller.profile && controller.profile.setup || tools.where && tools.where.setup || 1;
    const display = {
      /** re-send on connect / group change / registration; off = a page does its own refresh() */
      auto: true,
      labels: new Ec4Labels(),
      /** names(group, names, setup?): array (encoder 1 first) or { encoder: name }; sent now if that group is on screen */
      names(group, names, setup = homeSetup()) {
        display.labels.set(setup, group, names);
        return display.refresh(setup, group);
      },
      /** Send the names of the group on screen from the model. (setup, group) given: only if that is the one on screen. */
      refresh(setup, group) {
        const at = tools.where;
        if (!at) return false;
        if (setup !== void 0 && group !== void 0 && (setup !== at.setup || group !== at.group)) return false;
        const names = display.labels.get(at.setup, at.group);
        return names ? sendBytes(namesBytes(names)) : false;
      },
      /**
       * Labels from the registered controls (their `label` option, else their profile name), then refresh.
       * A group with labelled controls is rebuilt whole; groups set by names() alone are left as they are.
       */
      fromControls(setup = homeSetup()) {
        const built = labelsFromControls(controller, setup);
        for (const g of built.groups(setup)) display.labels.set(setup, g, built.get(setup, g));
        display.refresh();
        return display.labels;
      },
      /** Forget a group's names (or a setup's, or all) and put the device's blanks back if it is on screen. */
      clear(group, setup = homeSetup()) {
        display.labels.clear(group === void 0 ? void 0 : setup, group);
        const at = tools.where;
        if (at && (group === void 0 || group === at.group && setup === at.setup)) sendBytes(clearNamesBytes());
        return display.labels;
      },
      /** Free text over the whole display, up to 4 rows of 20, until hide(). */
      text(rows) {
        return sendBytes(screenBytes(rows));
      },
      hide() {
        return sendBytes(hideScreenBytes());
      }
    };
    const tools = {
      display,
      /** { setup, group } (1-based) as last reported by the device, or null. */
      where: null,
      /** Ask the device where it is; the answer arrives through onSelect and lands in `where`. */
      query() {
        return sendBytes(QUERY_BYTES);
      },
      /** Put the device on a group (and setup; default the one it is on). 1-based. False when it cannot be sent. */
      select(group, setup = tools.where && tools.where.setup || 1) {
        if (!canSend() || !(group >= 1 && group <= 16) || !(setup >= 1 && setup <= 16)) return false;
        controller.transport.send(selectBytes(setup, group));
        tools.where = { setup, group };
        if (display.auto) setTimeout(() => display.refresh(setup, group), SELECT_SETTLE_MS);
        return true;
      },
      /** Called with { setup, group } whenever the device reports a change (its own keys included). */
      onSelect(fn) {
        selectListeners.add(fn);
        return () => selectListeners.delete(fn);
      },
      image: null,
      Ec4Image,
      parseDump,
      encodeDump,
      /** Resolve with an Ec4Image when the device sends a dump (start it on the EC4). */
      receive({ timeoutMs = 12e4 } = {}) {
        console.log('[midi/ec4] waiting for a dump: on the EC4 press Func > Setup > Send, hold "Send all setups"');
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            off();
            reject(new Error("EC4 dump not received in time"));
          }, timeoutMs);
          const off = controller.onSysex((bytes) => {
            if (bytes.length < 100) return;
            try {
              const img = parseDump(bytes);
              clearTimeout(timer);
              off();
              tools.image = img;
              console.log(`[midi/ec4] received firmware ${img.version} dump, ${img.pages} pages`);
              resolve(img);
            } catch (e) {
              clearTimeout(timer);
              off();
              reject(e);
            }
          });
        });
      },
      /** Send an image (default: the last received/loaded one). Device must be in Setup > Receive. */
      send(image = tools.image) {
        if (!image) throw new Error("midi.ec4.send: no image; receive() or load one first");
        if (!controller.transport || !controller.transport.send) throw new Error("midi.ec4.send: no MIDI output");
        if (!controller.transport.sysex) throw new Error("midi.ec4.send: transport was opened without sysex (install with { sysex: true })");
        const bytes = encodeDump(image);
        console.log(`[midi/ec4] sending ${bytes.length} bytes; the EC4 must show "Work in progress" (Func > Setup > Receive)`);
        controller.transport.send(bytes);
        return bytes.length;
      },
      /** Label encoders of one group from a map { encoder: name | settings } on the current image. */
      label(setup, group, map) {
        if (!tools.image) throw new Error("midi.ec4.label: no image; receive() or load one first");
        return tools.image.labelGroup(setup, group, map);
      },
      /** Label encoders in the given setup from the controller's profile names ({ name: [group, n] }). */
      labelFromNames(setup = 1, names = controller.profile && controller.profile.names) {
        if (!names) throw new Error("midi.ec4.labelFromNames: no names; call midi.names({...}) first");
        for (const [name, id] of Object.entries(names)) {
          if (Array.isArray(id)) tools.image.setEncoderName(setup, id[0], id[1], name);
        }
        return tools.image;
      },
      /** Load a .syx file's bytes (e.g. from an <input type=file> or fetch) as the current image. */
      load(bytes) {
        tools.image = parseDump(bytes);
        return tools.image;
      },
      /** Bytes for saving the current image as a .syx file. */
      toBytes(image = tools.image) {
        return encodeDump(image);
      }
    };
    return tools;
  }
  const VERSION = "0.3.0";
  let _midi = null;
  async function install(hydra = null, options = {}) {
    if (_midi) return _midi;
    const opts = Object.assign({ profile: ec4, makeGlobal: true }, options);
    const midi = new Controller({
      mode: opts.mode,
      channel: opts.channel,
      steps: opts.steps,
      feedback: opts.feedback,
      log: opts.log,
      profile: opts.profile
    });
    midi.handleMessageRaw = midi.handleMessage.bind(midi);
    midi.uninstall = () => {
      midi.close();
      if (typeof window !== "undefined" && window.midi === midi) delete window.midi;
      _midi = null;
    };
    const _hydra = hydra || (typeof window !== "undefined" ? window.hydraSynth : null);
    if (_hydra && _hydra.synth) _hydra.synth.midi = midi;
    if (opts.makeGlobal && typeof window !== "undefined") window.midi = midi;
    for (const d of opts.devices || []) {
      const { profile: p, ...o } = d && d.profile ? d : { profile: d };
      midi.add(p, o);
    }
    for (const d of midi.devices.values()) if (d.profile.id === "nano") nanoTools(midi, d);
    midi.ec4 = ec4Tools(midi);
    midi.ready = connectWebMidi(midi, { inputFilter: opts.inputFilter, outputFilter: opts.outputFilter, sysex: opts.sysex });
    _midi = midi;
    return midi;
  }
  function uninstall() {
    if (_midi) _midi.uninstall();
  }
  exports2.CURVES = CURVES;
  exports2.Controller = Controller;
  exports2.Device = Device;
  exports2.Ec4Image = Ec4Image;
  exports2.Ec4Labels = Ec4Labels;
  exports2.MODES = MODES$1;
  exports2.MidiState = MidiState;
  exports2.VERSION = VERSION;
  exports2.connectVirtual = connectVirtual;
  exports2.connectWebMidi = connectWebMidi;
  exports2.describeEvent = describeEvent;
  exports2.ec4 = ec4;
  exports2.ec4Tools = ec4Tools;
  exports2.encodeDump = encodeDump;
  exports2.generic = generic;
  exports2.hideScreenBytes = hideScreenBytes;
  exports2.install = install;
  exports2.labelsFromControls = labelsFromControls;
  exports2.namesBytes = namesBytes;
  exports2.nano = nano;
  exports2.nanoTools = nanoTools;
  exports2.palette = palette$1;
  exports2.parm = parm;
  exports2.parseDump = parseDump;
  exports2.profiles = profiles;
  exports2.screenBytes = screenBytes;
  exports2.uninstall = uninstall;
  exports2.xl3 = xl3;
  exports2.xl3daw = xl3daw;
  Object.defineProperty(exports2, Symbol.toStringTag, { value: "Module" });
}));
//# sourceMappingURL=index.umd.js.map
