// text(): words as a source. The first of two tiers (Jamie, 2026-12-07 and 2026-12-14): text
// drawn by the browser on a 2D canvas and given to a chain as a texture, so any font the page
// has works and nothing is rasterised by us. Glyph outlines as geometry (flat or extruded
// letters) are the second tier and are not here.
//
//   text('HELLO').out()
//   src(o0).layer(text('caption', { size: 0.08, y: 0.9 })).out()
//   text(() => String(Math.floor(time)), { font: 'Georgia', color: '#fc0' }).scale(1.5).out()
//
// text(what, options) is a source like src(): transforms and colour chain after it. The canvas
// is as big as the output (capped), transparent where there is no ink, so layer() puts words
// over a picture and a plain out() shows them over black. Moving, turning and scaling are the
// chain's (scroll, rotate, scale: done on the GPU); what the options say is how the words are
// set on their canvas. Every option, and the words themselves, may be a function: it is asked
// each frame and the canvas is drawn again only when an answer changes.
//
// Options (all optional; a number alone is `size`):
//   size      letter height as a fraction of the picture's height        0.2
//   font      a CSS font family                                          'sans-serif'
//   weight    CSS font weight                                            'bold'
//   style     'normal' | 'italic'                                        'normal'
//   x, y      where the block is anchored, 0..1 from the left and the top   0.5, 0.5
//   align     'left' | 'center' | 'right' (which edge x is)              'center'
//   color     any CSS colour                                             'white'
//   stroke    a CSS colour for an outline, or nothing                    none
//   strokeWidth  outline width as a fraction of the letter height        0.06
//   lineHeight   line spacing in letter heights                          1.15
//   spacing   letter spacing in letter heights                           0
// Lines are split at '\n'.
//
// The pure part (textSpec, canvasSize, layout) is tested in node; the drawing needs a canvas and
// the texture a GPU, and those are checked by dev/test-text.html.

const DEFAULTS = {
  size: 0.2, font: 'sans-serif', weight: 'bold', style: 'normal', x: 0.5, y: 0.5, align: 'center',
  color: 'white', stroke: '', strokeWidth: 0.06, lineHeight: 1.15, spacing: 0,
}
const ask = v => { if (typeof v !== 'function') return v; try { return v() } catch { return undefined } }
const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : d }
const word = (v, d) => (typeof v === 'string' && v ? v : d)

/** The canvas for an output of this size: the same shape, no wider or taller than `max`. */
export function canvasSize (width, height, max = 2048) {
  const w = Math.max(1, Math.round(num(width, 1))); const h = Math.max(1, Math.round(num(height, 1)))
  const k = Math.min(1, max / Math.max(w, h))
  return [Math.max(1, Math.round(w * k)), Math.max(1, Math.round(h * k))]
}

/**
 * What to draw, from what the sketch gave: every function asked, every value made good (a bad
 * one is the default: show must go on), sizes in pixels of a w x h canvas. `key` is the same
 * for the same picture, so the canvas is drawn again only when it differs.
 */
export function textSpec (what, options, w, h) {
  let o = ask(options)
  if (typeof o === 'number') o = { size: o }
  if (!o || typeof o !== 'object') o = {}
  const got = {}
  for (const k of Object.keys(DEFAULTS)) got[k] = ask(o[k])
  let t = ask(what)
  t = t === undefined || t === null ? '' : String(t)
  const px = Math.max(1, num(got.size, DEFAULTS.size) * h)
  const align = ['left', 'center', 'right'].includes(got.align) ? got.align : DEFAULTS.align
  const spec = {
    lines: t.split('\n'),
    font: word(got.font, DEFAULTS.font),
    weight: got.weight === undefined || got.weight === null || got.weight === '' ? DEFAULTS.weight : String(got.weight),
    style: got.style === 'italic' || got.style === 'oblique' ? got.style : 'normal',
    px,
    x: num(got.x, DEFAULTS.x) * w, y: num(got.y, DEFAULTS.y) * h,
    align,
    color: word(got.color, DEFAULTS.color),
    stroke: word(got.stroke, ''),
    strokePx: Math.max(0, num(got.strokeWidth, DEFAULTS.strokeWidth) * px),
    linePx: Math.max(1, num(got.lineHeight, DEFAULTS.lineHeight) * px),
    spacingPx: num(got.spacing, 0) * px,
    w, h,
  }
  spec.css = `${spec.style} ${spec.weight} ${Math.round(px * 100) / 100}px ${spec.font}`
  spec.key = JSON.stringify([spec.lines, spec.css, spec.x, spec.y, align, spec.color, spec.stroke, spec.strokePx, spec.linePx, spec.spacingPx, w, h])
  return spec
}

/** Where each line's baseline middle goes: the block of lines is centred on spec.y. */
export function layout (spec) {
  const n = spec.lines.length
  const top = spec.y - ((n - 1) * spec.linePx) / 2
  return spec.lines.map((line, i) => ({ line, x: spec.x, y: top + i * spec.linePx }))
}

/** Draw a spec on a 2D context: transparent where there is no ink. */
export function drawText (ctx, spec) {
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.clearRect(0, 0, spec.w, spec.h)
  ctx.font = spec.css
  ctx.textAlign = spec.align
  ctx.textBaseline = 'middle'
  ctx.lineJoin = 'round'
  try { ctx.letterSpacing = `${spec.spacingPx}px` } catch { /* an older canvas: no spacing */ }
  for (const { line, x, y } of layout(spec)) {
    if (!line) continue
    if (spec.stroke && spec.strokePx > 0) { ctx.strokeStyle = spec.stroke; ctx.lineWidth = spec.strokePx * 2; ctx.strokeText(line, x, y) }
    ctx.fillStyle = spec.color
    ctx.fillText(line, x, y)
  }
}

/**
 * createTextLib(host) -> { text, sweep, destroy, count }
 *   host.src(obj)      the Hydra's own src(): what text() returns is src(aTextSource)
 *   host.size()        [width, height] of the outputs now
 *   host.regl          the regl of a WebGL Hydra, or
 *   host.device        the GPUDevice of a WebGPU one
 *   host.makeCanvas(w, h)  a canvas with a 2D context (default: OffscreenCanvas, else a document canvas)
 *   host.fonts         the page's FontFaceSet (default document.fonts): a font still loading is drawn when it has come
 *   host.idle          frames a text's texture is kept after it was last asked for (default 180)
 * A text source is anything with getTexture(), which is all src() asks. Its texture is made when
 * a chain first asks, drawn again when the words or options change, and freed when no chain has
 * asked for `idle` frames (an eval makes new sources: the old ones must not pile up); one asked
 * again after that makes its texture again.
 */
export function createTextLib (host) {
  const all = new Set()
  let frame = 0
  let dead = false
  const idle = host.idle ?? 180
  const fonts = host.fonts !== undefined ? host.fonts : (typeof document !== 'undefined' ? document.fonts : null)
  const makeCanvas = host.makeCanvas || ((w, h) => {
    if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h)
    const c = document.createElement('canvas'); c.width = w; c.height = h; return c
  })
  const warned = new Set()
  const warn = (what, err) => { if (!warned.has(what)) { warned.add(what); console.warn(`text: ${what}`, err || '') } }

  function release (t) {
    try { if (t.tex && t.tex.destroy) t.tex.destroy() } catch { /* gone already */ }
    t.tex = null; t.view = null; t.key = ''
  }

  function upload (t) {
    const [w, h] = [t.canvas.width, t.canvas.height]
    if (host.device) {
      if (!t.tex || t.tex.width !== w || t.tex.height !== h) {
        release(t)
        t.tex = host.device.createTexture({ size: [w, h, 1], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT })
        t.view = t.tex.createView()
      }
      // straight alpha, as layer() and the outputs' own blend expect. The rows go in as the canvas has
      // them, top first, on both backends: that is how an output holds a picture too (checked by eye,
      // dev/test-text.html; with flipY the words stand on their heads on WebGL)
      host.device.queue.copyExternalImageToTexture({ source: t.canvas, flipY: !!host.flipGpu }, { texture: t.tex, premultipliedAlpha: false }, [w, h])
    } else if (host.regl) {
      const opts = { data: t.canvas, flipY: !!host.flipGl, min: 'linear', mag: 'linear', premultiplyAlpha: false }
      if (t.tex) t.tex(opts); else t.tex = host.regl.texture(opts)
    }
  }

  function fresh (t) {
    const [ow, oh] = host.size()
    const [w, h] = canvasSize(ow, oh, host.max)
    const spec = textSpec(t.what, t.options, w, h)
    if (t.tex && spec.key === t.key && !t.dirty) return
    if (!t.canvas || t.canvas.width !== w || t.canvas.height !== h) { t.canvas = makeCanvas(w, h); t.ctx = t.canvas.getContext('2d') }
    drawText(t.ctx, spec)
    upload(t)
    t.key = spec.key; t.dirty = false
    // a font the page has not loaded yet draws as the fallback now and as itself when it has come
    if (fonts && fonts.load && !t.asked.has(spec.css)) {
      t.asked.add(spec.css)
      try { if (!fonts.check(spec.css)) fonts.load(spec.css, spec.lines.join(' ') || 'A').then(() => { t.dirty = true }, () => {}) } catch { /* a font string the browser will not read: the fallback stays */ }
    }
  }

  function text (what, options) {
    const t = { what, options, canvas: null, ctx: null, tex: null, view: null, key: '', dirty: false, used: frame, asked: new Set() }
    t.getTexture = () => {
      t.used = frame
      if (dead) return t.view || t.tex
      all.add(t)
      try { fresh(t) } catch (err) { warn('could not be drawn', err) }
      return host.device ? t.view : t.tex
    }
    all.add(t)
    return host.src(t)
  }

  return {
    text,
    /** Once a frame: textures nobody asked for lately are freed, and sources with none are forgotten. */
    sweep () {
      frame++
      for (const t of [...all]) {
        if (frame - t.used <= idle) continue
        if (t.tex) release(t)
        all.delete(t)
      }
    },
    /** How many sources hold a texture now. */
    count: () => [...all].filter(t => t.tex).length,
    destroy () { dead = true; for (const t of all) release(t); all.clear() },
  }
}
