/**
 * Hydra Factory with WebGL + WebGPU support
 *
 * This factory creates Hydra instances that work with both rendering backends.
 * For WebGL, it uses vanilla hydra-synth. For WebGPU, it initializes the WGSL pipeline.
 */

// WebGPU imports (from extension's wgsl folder)
import { measureGl } from '../../src/lib/output-stats.js'
import { wgslHydra, setSamplerFilter, setOutputFloat } from './wgsl/wgsl-hydra.js'
import { OutputWgsl } from './wgsl/outputWgsl.js'

// Extension-specific imports
import { Deglobalize } from './Deglobalize.js'
import { makeWait, any, all } from './sequence-waits.js'
import { createTextLib } from './text-source.js'
import { createPlay } from '../play/play.js'

// We need these from hydra-synth for initialization
import Output from '../../src/output.js'
import Source from './hydra-source.js'  // Extended version with WGSL support
import MouseTools from '../../src/lib/mouse.js'
import Audio from '../../src/lib/audio.js'
import VidRecorder from '../../src/lib/video-recorder.js'
import ArrayUtils from '../../src/lib/array-utils.js'
import Generator from '../../src/generator-factory.js'
import { computeGridLayout, gridVertGlsl, gridFragGlsl, gridReglUniforms, gridRenderProps } from '../../src/lib/grid-layout.js'
import regl from 'regl'

// GeneratorFunction constructor for yield support in sketches
const GeneratorFunction = Object.getPrototypeOf(async function*(){}).constructor

// The sketch's own line of an error thrown inside the eval'd function: V8 puts the parameter list
// and the opening brace on two lines above the body (`function anonymous(osc,noise,...\n) {\n`), and
// Deglobalize keeps every line of the sketch where it was, so <anonymous>:L:C is line L - 2 of the
// sketch. Undefined when the stack has no such frame (a SyntaxError from the compile has none).
const WRAPPER_LINES = 2
function sketchLine (err, code) {
  if (!err || typeof err.stack !== 'string' || typeof code !== 'string') return undefined
  const max = code.split('\n').length
  for (const frame of err.stack.split('\n')) {
    const m = /<anonymous>:(\d+):(\d+)/.exec(frame)
    if (!m) continue
    const line = Number(m[1]) - WRAPPER_LINES
    if (line >= 1 && line <= max) return line
  }
  return undefined
}

// RAF loop - use a simple implementation
function createLoop(fn) {
  let running = false
  let lastTime = performance.now()
  let rafId = null

  function tick() {
    if (!running) return
    const now = performance.now()
    const dt = now - lastTime
    lastTime = now
    fn(dt)
    rafId = requestAnimationFrame(tick)
  }

  return {
    start() {
      if (running) return this
      running = true
      lastTime = performance.now()
      rafId = requestAnimationFrame(tick)
      return this
    },
    stop() {
      running = false
      if (rafId) cancelAnimationFrame(rafId)
      return this
    }
  }
}

// Mouse singleton
let Mouse
if (typeof window !== 'undefined') {
  Mouse = MouseTools()
} else {
  Mouse = { x: 0, y: 0 }
}

/**
 * Create a Hydra instance with optional WebGPU support
 */
export async function createHydra({
  pb = null,
  width = 1280,
  height = 720,
  numSources = 4,
  numOutputs = 4,
  makeGlobal = true,
  autoLoop = true,
  detectAudio = true,
  enableStreamCapture = true,
  useWGSL = false,
  canvas,
  precision,
  filter = 'nearest',   // output texture sampling: 'nearest' (hydra's look) or 'linear' (smooth feedback)
  float = false,        // half-float outputs: feedback keeps values past 0..1 and fine steps between frames
  extendTransforms = {},
  gpuDevice = null,
  preserveDrawingBuffer = false,
  present = true        // false: draw the outputs and put nothing on the canvas (hydra.presenting, may be set later)
} = {}) {

  // Create the hydra instance object
  const hydra = {
    pb,
    width,
    height,
    renderAll: false,
    detectAudio,
    useWGSL,
    preserveDrawingBuffer,
    gpuDevice,
    numOutputs,
    o: [],
    s: [],
    synth: {
      time: 0,
      bpm: 30,
      width,
      height,
      fps: undefined,
      stats: { fps: 0 },
      speed: 1,
      mouse: Mouse,
      isWGSL: useWGSL
    },
    timeSinceLastUpdate: 0,
    _time: 0
  }

  ArrayUtils.init()

  // Time series played into a sketch (extensions/play/play.js), on Hydra's clock. The sketch's names:
  // series, param, play, cue; any and all join waits for yield. Alt+digit presses a cue.
  const playLib = hydra.playLib = createPlay({
    now: () => hydra.synth.time, bpm: () => hydra.synth.bpm,
    // the beat cues are quantised to: a song's, while a MIDI clock is followed (the midi extension sets hydra.clock), else Hydra's own
    beat: () => { const c = hydra.clock; const t = typeof performance !== 'undefined' ? performance.now() : 0; return c && c.following(t) ? c.beat(t) : hydra.synth.time * hydra.synth.bpm / 60 },
    warn: (...a) => console.warn('[hydra]', ...a) })
  Object.assign(hydra.synth, { series: playLib.series, param: playLib.param, play: playLib.play, cue: playLib.cue, any, all })
  // text('words', options): words as a source (text-source.js). The backend is asked for when a
  // text is first drawn, by which time it is made
  const textLib = hydra.textLib = createTextLib({
    src: (o) => hydra.synth.src(o),
    size: () => [hydra.width, hydra.height],
    get regl () { return hydra.wgslHydra ? null : hydra.regl },
    get device () { return hydra.wgslHydra ? hydra.wgslHydra.device : null },
  })
  hydra.synth.text = textLib.text
  hydra._detachCueKeys = playLib.attachKeys(typeof document !== 'undefined' ? document : null)

  // Determine precision
  const precisionOptions = ['lowp', 'mediump', 'highp']
  if (precision && precisionOptions.includes(precision.toLowerCase())) {
    hydra.precision = precision.toLowerCase()
  } else {
    const isIOS = typeof navigator !== 'undefined' &&
      ((/iPad|iPhone|iPod/.test(navigator.platform) ||
        (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) &&
      !window.MSStream)
    hydra.precision = isIOS ? 'highp' : 'mediump'
  }

  hydra.extendTransforms = extendTransforms

  // Initialize canvas
  if (canvas) {
    hydra.canvas = canvas
    // Update dimensions from canvas if not explicitly provided or if canvas has different size
    if (canvas.width && canvas.height) {
      hydra.width = canvas.width
      hydra.height = canvas.height
      hydra.synth.width = canvas.width
      hydra.synth.height = canvas.height
    }
  } else if (typeof document !== 'undefined') {
    // Ensure body fills viewport
    document.body.style.margin = '0'
    document.body.style.padding = '0'
    document.body.style.overflow = 'hidden'
    document.body.style.width = '100vw'
    document.body.style.height = '100vh'
    document.body.style.background = '#000'
    document.documentElement.style.margin = '0'
    document.documentElement.style.padding = '0'
    document.documentElement.style.width = '100%'
    document.documentElement.style.height = '100%'

    // Hide any existing app div
    const appDiv = document.getElementById('app')
    if (appDiv) appDiv.style.display = 'none'

    hydra.canvas = document.createElement('canvas')
    hydra.canvas.style.position = 'fixed'
    hydra.canvas.style.top = '0'
    hydra.canvas.style.left = '0'
    hydra.canvas.style.width = '100%'
    hydra.canvas.style.height = '100%'
    hydra.canvas.style.display = 'block'
    hydra.canvas.style.imageRendering = 'pixelated'
    document.body.appendChild(hydra.canvas)

    // Use actual display size for canvas dimensions
    const rect = hydra.canvas.getBoundingClientRect()
    const displayWidth = Math.round(rect.width * (window.devicePixelRatio || 1))
    const displayHeight = Math.round(rect.height * (window.devicePixelRatio || 1))
    hydra.canvas.width = displayWidth || width
    hydra.canvas.height = displayHeight || height
    hydra.width = hydra.canvas.width
    hydra.height = hydra.canvas.height
    hydra.synth.width = hydra.canvas.width
    hydra.synth.height = hydra.canvas.height
  }

  // Bind methods to synth
  hydra.synth.render = hydra._render = function(output) {
    if (output) {
      hydra.output = output
      hydra.isRenderingAll = false
    } else {
      hydra.isRenderingAll = true
    }
  }.bind(hydra)

  // Layout of outputs when render() is called with no argument: {cols, rows, fit, order}
  hydra.gridLayout = computeGridLayout(numOutputs)
  hydra.synth.setGridLayout = hydra.setGridLayout = function(opts = {}) {
    hydra.gridLayout = computeGridLayout(numOutputs, opts)
    if (hydra.wgslHydra) hydra.wgslHydra.setGridLayout(opts)
    return hydra.gridLayout
  }

  hydra.synth.setResolution = hydra.setResolution = function(w, h) {
    // Guard against invalid dimensions
    if (!w || !h || w <= 0 || h <= 0) {
      console.warn(`[hydra] setResolution called with invalid dimensions: ${w}x${h}`)
      return
    }
    hydra.canvas.width = w
    hydra.canvas.height = h
    hydra.width = w
    hydra.height = h
    hydra.synth.width = w
    hydra.synth.height = h
    if (hydra.wgslHydra) {
      hydra.wgslHydra.resizeOutputsTo(w, h)
    }
    hydra.o.forEach(o => o.resize && o.resize(w, h))
    // regl caches the drawing buffer size for the default framebuffer's viewport; nothing here runs
    // regl.frame(), which would poll it, so poll now or the blit keeps the old viewport (picture
    // in the bottom left, the new width and height black)
    if (hydra.regl && !hydra.useWGSL) hydra.regl.poll()
    // sketches read _h.width; the legacy window globals are copied once at start, so update them too
    if (hydra.makeGlobal && typeof window !== 'undefined') { window.width = w; window.height = h }
  }.bind(hydra)

  /**
   * halt(): end a running sequence (a sketch stepping through yields) where it is; the picture
   * stays as the last step left it. hush() halts too, since it clears everything the sketch set
   * up. A sketch can call halt() itself, and a new eval always replaces the sequence anyway.
   * (Named halt, not stop: the synth's names are copied onto window with makeGlobal, and
   * window.stop() is the browser's.)
   */
  hydra.synth.halt = hydra.halt = function() {
    delete hydra.generatorFunction
    hydra._wait = null
    hydra._stepping = false
    playLib.stopAll()   // players too: the picture stays as it is. Cues stay, so a key can start things again
  }

  hydra.synth.hush = hydra.hush = function() {
    hydra.halt()
    playLib.reset()
    hydra.s.forEach(source => source.clear && source.clear())
    hydra.o.forEach(output => {
      if (output.clearSprites) output.clearSprites()
    })
    hydra.synth.render(hydra.o[0])
    // Reset user callbacks (matches fork behavior)
    hydra.synth.update = (dt) => {}
    hydra.synth.afterUpdate = (dt) => {}
    // Sketch time starts again: the clock at 0 and running at its own rate. A sketch's `speed`
    // belongs to the sketch (left standing it slowed whatever came after the hush, a baked take
    // included). The show's time (how long a scene stays, when its cues are pressed) is the host's
    // and the wall clock's: nothing here touches it. bpm is left alone: the tempo is the show's.
    hydra.synth.time = 0
    hydra.synth.speed = 1
    if (hydra.makeGlobal && typeof window !== 'undefined') { window.time = 0; window.speed = 1 }
  }.bind(hydra)

  /**
   * reset(): hush(), and the Hydra as it was made. hush() takes the chains away and leaves what they drew:
   * a sketch with no level 0 then starts from the last picture (a frame starts from a copy of T-1). reset() also
   * clears every frame of every ring to transparent, puts the rings back to two frames and stops measure().
   * The host's, not a sketch's name: for a Hydra that is to take a scene that has nothing to do with the last.
   */
  hydra.reset = function() {
    hydra.hush()
    hydra.o.forEach(output => {
      if (output.stats && output.measure) output.measure(false)
      try { if (output.setDepth && output.depth !== 2) output.setDepth(2) } catch (err) { console.warn('[hydra] reset: depth', err) }
      if (output.clearFrames) output.clearFrames()
    })
  }.bind(hydra)

  /**
   * present(output): show another Hydra's output on this canvas (WebGPU, both on one device) while this
   * Hydra's own outputs stand idle; present(null) goes back to its own. The frame shown is that output's
   * last finished one. On WebGL a texture does not cross contexts, so nothing happens.
   * present(output, { run: true }): this Hydra's own outputs are drawn all the same, unseen: a sketch whose
   * chains are still coming in (see building()) and whose outputs read each other a frame late can settle
   * before it is shown.
   */
  hydra.presenting = present !== false
  let warnedPresent = false
  hydra.present = function(output, { run = false } = {}) {
    if (!hydra.wgslHydra) {
      if (output && !warnedPresent) { warnedPresent = true; console.warn('[hydra] present(output) needs WebGPU; showing this Hydra\'s own output') }
      return
    }
    hydra.wgslHydra.presentFrom = output || null
    hydra.wgslHydra.presentRun = !!(output && run)
  }.bind(hydra)

  /** building(): true while a chain of the last evals is still being built (WebGPU builds off the frame loop). */
  hydra.building = () => hydra.o.some(out => out && out.pendingOwners && out.pendingOwners.size > 0)

  hydra.synth.update = (dt) => {}
  hydra.synth.afterUpdate = (dt) => {}
  hydra.synth.tick = hydra.tick = createTick(hydra)

  // Initialize based on mode
  if (useWGSL) {
    // WebGPU mode
    setSamplerFilter(filter)
    setOutputFloat(float)
    hydra.wgslHydra = new wgslHydra(hydra, hydra.canvas, numOutputs, gpuDevice)

    // Initialize outputs
    hydra.o = Array(numOutputs).fill().map((_, index) => {
      const o = new OutputWgsl({
        wgslHydra: hydra.wgslHydra,
        hydraSynth: hydra,
        width: hydra.width,
        height: hydra.height,
        chanNum: index,
        label: `o${index}`
      })
      o.id = index
      o.precision = hydra.precision
      hydra.synth['o' + index] = o
      return o
    })
    hydra.output = hydra.o[0]

    // Setup WebGPU
    await hydra.wgslHydra.setupHydra()

    // Initialize sources
    initSources(hydra, numSources)

    // Generate transforms
    hydra.generator = new Generator({
      defaultOutput: hydra.o[0],
      defaultUniforms: hydra.o[0].uniforms || {},
      extendTransforms: hydra.extendTransforms,
      changeListener: ({ type, method, synth }) => {
        if (type === 'add') {
          hydra.synth[method] = synth.generators[method]
          // Expose new methods on window if makeGlobal
          if (makeGlobal && typeof window !== 'undefined') {
            window[method] = synth.generators[method]
          }
        }
      }
    })
    // Set isWGSL so GlslSource knows to generate WGSL shaders
    hydra.generator.isWGSL = true

    // Expose setFunction for extensions
    hydra.synth.setFunction = hydra.generator.setFunction.bind(hydra.generator)

  } else {
    // WebGL mode
    hydra.regl = regl({
      canvas: hydra.canvas,
      pixelRatio: 1,
      attributes: { preserveDrawingBuffer },
      extensions: ['ANGLE_instanced_arrays'],
      optionalExtensions: ['OES_texture_half_float', 'OES_texture_half_float_linear', 'EXT_color_buffer_half_float']
    })

    hydra.regl.clear({ color: [0, 0, 0, 1] })

    // Initialize outputs
    hydra.o = Array(numOutputs).fill().map((_, index) => {
      const o = new Output({
        regl: hydra.regl,
        width: hydra.width,
        height: hydra.height,
        precision: hydra.precision,
        filter,
        float,
        label: `o${index}`
      })
      o.id = index
      hydra.synth['o' + index] = o
      return o
    })
    hydra.output = hydra.o[0]

    // Initialize sources
    initSources(hydra, numSources)

    // Generate transforms
    hydra.generator = new Generator({
      genWGSL: false,
      defaultOutput: hydra.o[0],
      defaultUniforms: hydra.o[0].uniforms,
      extendTransforms: hydra.extendTransforms,
      changeListener: ({ type, method, synth }) => {
        if (type === 'add') {
          hydra.synth[method] = synth.generators[method]
          // Expose new methods on window if makeGlobal
          if (makeGlobal && typeof window !== 'undefined') {
            window[method] = synth.generators[method]
          }
        }
      }
    })

    // Expose setFunction for extensions
    hydra.synth.setFunction = hydra.generator.setFunction.bind(hydra.generator)

    // Create renderAll for WebGL (grid of all outputs)
    hydra.renderAll = makeRenderAll(hydra)

    // Create renderFbo for single output to canvas
    hydra.renderFbo = hydra.regl({
      frag: `
        precision ${hydra.precision} float;
        varying vec2 uv;
        uniform sampler2D tex0;
        void main () {
          // Alpha is how much of a pixel is shown: the canvas gets rgb x a over black, at alpha 1 (never the page
          // behind the canvas). A frame written with the normal blend holds alpha 1 and shows as it is; one written
          // with 'replace' fades with its alpha, and at 0 is not shown.
          vec4 c = texture2D(tex0, vec2(1.0 - uv.x, uv.y));
          gl_FragColor = vec4(c.rgb * clamp(c.a, 0.0, 1.0), 1.0);
        }
      `,
      vert: `
        precision ${hydra.precision} float;
        attribute vec2 position;
        varying vec2 uv;
        void main () {
          uv = position;
          gl_Position = vec4(1.0 - 2.0 * position, 0, 1);
        }
      `,
      attributes: {
        position: [[-2, 0], [0, -2], [2, 2]]
      },
      uniforms: {
        tex0: hydra.regl.prop('tex0'),
        resolution: hydra.regl.prop('resolution')
      },
      count: 3,
      depth: { enable: false }
    })
  }

  // Generator function state for yield support
  hydra.generatorFunction = null
  hydra._wait = null   // what the sequence is waiting on (sequence-waits.js); null when nothing is pending
  hydra.makeGlobal = makeGlobal

  /**
   * Refresh regl to clear accumulated shader programs.
   * This destroys and recreates regl, FBOs, and render commands.
   */
  hydra._refreshRegl = function() {
    if (hydra.useWGSL || !hydra.regl) return

    // Clear all sprites first (destroys buffers)
    hydra.o.forEach(output => {
      if (output.clearSprites) output.clearSprites()
    })

    // Destroy old regl
    hydra.regl.destroy()

    // Create new regl
    hydra.regl = regl({
      canvas: hydra.canvas,
      pixelRatio: 1,
      attributes: { preserveDrawingBuffer: hydra.preserveDrawingBuffer },
      extensions: ['ANGLE_instanced_arrays'],
      optionalExtensions: ['OES_texture_half_float', 'OES_texture_half_float_linear', 'EXT_color_buffer_half_float']
    })
    hydra.regl.clear({ color: [0, 0, 0, 1] })

    // Recreate FBOs for each output
    hydra.o.forEach(output => {
      output.regl = hydra.regl
      // the output's own maker, so the ring depth, filter and float survive; the z buffer comes back with the next 3D sprite
      output.hasDepthBuffer = false
      output.pingPongIndex = 0
      output.fbos = output._makeFbos(output.depth || 2, hydra.width, hydra.height, false)
      // Reset draw to empty
      output.draw = () => {}
      // Clear sprites map
      output.sprites = new Map()
      // Recreate default position buffer
      output.defaultPositionBuffer = hydra.regl.buffer([[-2, 0, 0], [0, -2, 0], [2, 2, 0]])
      output.positionBuffer = output.defaultPositionBuffer
      // Recreate copy command
      output.copyCommand = hydra.regl({
        frag: `precision ${hydra.precision} float; uniform sampler2D source; varying vec2 uv; void main() { gl_FragColor = texture2D(source, uv); }`,
        vert: output.vert,
        attributes: { position: output.defaultPositionBuffer },
        uniforms: { source: hydra.regl.prop('source') },
        count: 3,
        depth: { enable: false }
      })
    })

    // Recreate sources textures
    hydra.s.forEach(source => {
      if (source.src) {
        source.tex = hydra.regl.texture({ data: source.src })
      } else {
        source.tex = hydra.regl.texture({ shape: [1, 1] })
      }
    })

    // Recreate renderAll and renderFbo
    hydra.renderAll = makeRenderAll(hydra)
    hydra.renderFbo = hydra.regl({
      frag: `precision ${hydra.precision} float; varying vec2 uv; uniform sampler2D tex0; void main() { vec4 c = texture2D(tex0, vec2(1.0-uv.x, uv.y)); gl_FragColor = vec4(c.rgb * clamp(c.a, 0.0, 1.0), 1.0); }`,   // rgb x a over black, as the first renderFbo
      vert: `precision ${hydra.precision} float; attribute vec2 position; varying vec2 uv; void main() { uv=position; gl_Position=vec4(1.0-2.0*position,0,1); }`,
      attributes: { position: [[-2,0],[0,-2],[2,2]] },
      uniforms: { tex0: hydra.regl.prop('tex0'), resolution: hydra.regl.prop('resolution') },
      count: 3, depth: { enable: false }
    })

    console.log('[hydra] regl refreshed')
  }

  // If makeGlobal is true, also expose synth properties on window for legacy compatibility
  if (makeGlobal && typeof window !== 'undefined') {
    const exposeGlobals = () => {
      Object.keys(hydra.synth).forEach(key => {
        window[key] = hydra.synth[key]
      })
    }
    exposeGlobals()
    // Re-expose after generator is set up (to catch osc, shape, etc.)
    hydra._exposeGlobals = exposeGlobals
  }

  /**
   * Evaluate sketch code with local bindings (no global pollution).
   * Uses Deglobalize to transform primitive refs like `time` to `_h.time`,
   * then creates a GeneratorFunction with all synth properties as local params.
   * Supports yield for timed sequencing.
   *
   * When makeGlobal is true, also updates window globals for legacy compatibility.
   */
  hydra.eval = async function(codeIn) {
    // Reset render target
    hydra.synth.render(hydra.o[0])

    // Transform primitive global refs to member expressions (line for line: the text is spliced, not regenerated)
    let code
    try {
      code = Deglobalize(codeIn, '_h')
    } catch (err) {
      console.warn('[hydra] Deglobalize error:', err)
      code = codeIn
    }
    hydra.lastCode = code

    // Build local bindings from synth object
    const h = hydra.synth
    const keys = Object.keys(h)
    const values = keys.map(k => h[k])

    // Add synth reference as 'h' and '_h' for deglobalized primitives
    keys.push('h')
    values.push(h)
    keys.push('_h')
    values.push(h)

    hydra._stepping = false
    for (const out of hydra.o) if (out && !out._ownerNow) out._ownerNow = hydra.playLib.owner
    // A new eval replaces the sequence. What the earlier ones were playing, and their cues, go when
    // their chains have been replaced on every output (the sweep in tick; one that drew nothing
    // goes at once), or at hush()
    playLib.begin()
    try {
      // The sketch runs in a block of its own, so a `let`, `const` or `class` of the sketch's may use a name
      // the synth also has (cue, play, all, ...): it shadows it instead of failing to compile. The brace sits
      // on the sketch's first line, so error line numbers are unchanged.
      const fn = new GeneratorFunction(...keys, '{' + code + '\n}')
      hydra.generatorFunction = fn(...values)
    } catch (err) {
      console.error('[hydra] Error compiling generator function:', err)
      hydra._wait = null
      throw err
    }

    hydra._wait = null

    // An async generator's next() is a promise: the sketch has run (to its first yield, or to the
    // end) when it settles, and a throw in the sketch rejects it, stack and all
    const gen = hydra.generatorFunction
    try {
      const reply = await gen.next()
      if (hydra.generatorFunction === gen) hydra._planNext(reply)
      hydra.sweepPlay()   // what this sketch replaced goes now, not a frame later
    } catch (err) {
      const line = sketchLine(err, code)
      console.error('[hydra] Error running the sketch' + (line ? ` (line ${line})` : '') + ':', err)
      if (hydra.generatorFunction === gen) delete hydra.generatorFunction
      throw err
    }
  }
  /**
   * The evaluations that still have a chain on an output (or one being built) keep their players
   * and cues; the rest, but for the latest, are let go. Every frame, and when a sketch has run.
   */
  hydra.sweepPlay = function() {
    const live = new Set()
    for (const out of hydra.o) {
      if (!out) continue
      if (!out._ownerNow) out._ownerNow = hydra.playLib.owner
      if (out.sprites) for (const sp of out.sprites.values()) if (sp && sp.owner != null) live.add(sp.owner)
      if (out.pendingOwners) for (const o of out.pendingOwners.keys()) if (o != null) live.add(o)   // WebGPU: a chain still being built
    }
    hydra.playLib.sweep(live)
  }
  /** The sketch line an error from the last eval points at, or undefined. */
  hydra.sketchLine = (err) => sketchLine(err, hydra.lastCode)

  /**
   * Called from tick(): step the sequence when what it yielded says it may go on. What ended the
   * wait goes back into the sketch as the yield's value.
   */
  hydra.generatorTick = function() {
    const f = hydra.generatorFunction
    const wait = hydra._wait
    if (!f || !wait) return
    // one step at a time: no next() while the last one's promise is pending (an await in the sketch)
    if (hydra._stepping) return
    const why = wait.ready(hydra.synth.time)
    if (!why) return

    hydra._wait = null
    hydra._stepping = true
    f.next(why).then(reply => {
      hydra._stepping = false
      if (hydra.generatorFunction === f) hydra._planNext(reply)
    }, err => {
      hydra._stepping = false
      const line = sketchLine(err, hydra.lastCode)
      console.error('[hydra] Error in the sketch after a yield' + (line ? ` (line ${line})` : '') + ':', err)
      if (hydra.generatorFunction === f) { hydra._wait = null; delete hydra.generatorFunction }
    })
  }

  /**
   * Plan the next step from what the sketch yielded: seconds, a test function, or anything with
   * ready() (see sequence-waits.js).
   */
  hydra._planNext = function(reply) {
    if (!reply) return

    if (!reply.done) {
      let warned = false
      hydra._wait = makeWait(reply.value, hydra.synth.time, (message, err) => {
        if (warned) return
        warned = true
        console.warn('[hydra] ' + message, err || '')
      })
    } else {
      hydra._wait = null
      delete hydra.generatorFunction
    }
  }

  /**
   * Teardown this hydra instance, stopping periodic activity and reclaiming memory.
   */
  hydra._destroy = function() {
    hydra.hush()
    textLib.destroy()
    if (hydra.looper) {
      hydra.looper.stop()
      delete hydra.looper
    }
    // WebGL cleanup
    if (hydra.regl) {
      hydra.regl.destroy()
      delete hydra.regl
    }
    // WebGPU cleanup
    if (hydra.wgslHydra) {
      // Clear all sprite chains to release GPU buffers
      for (let i = 0; i < hydra.wgslHydra.numChannels; i++) {
        hydra.wgslHydra.clearSpriteChains?.(i)
      }
      // Destroy output textures
      if (hydra.o) {
        hydra.o.forEach(output => {
          if (output.textures) {
            output.textures.forEach(tex => tex?.destroy?.())
          }
        })
      }
      // Destroy depth texture if exists
      if (hydra.wgslHydra.depthTexture) {
        hydra.wgslHydra.depthTexture.destroy()
        hydra.wgslHydra.depthTexture = null
      }
      delete hydra.wgslHydra
    }
    // Cleanup ResizeObserver
    if (hydra._vertexResizeObserver) {
      hydra._vertexResizeObserver.disconnect()
      delete hydra._vertexResizeObserver
    }
    // Audio cleanup
    if (hydra.synth && hydra.synth.a && hydra.synth.a.destroy) {
      hydra.synth.a.destroy()
    }
    delete hydra.generatorFunction
    hydra._wait = null
    if (hydra._detachCueKeys) hydra._detachCueKeys()
  }

  // Audio detection
  if (detectAudio) {
    try {
      hydra.audio = new Audio({ numBins: 4 })
      hydra.synth.a = hydra.audio
      // Expose audio 'a' on window if makeGlobal
      if (makeGlobal && typeof window !== 'undefined') {
        window.a = hydra.audio
      }
    } catch (e) {
      console.warn('[hydra] Audio detection not available')
    }
  }

  // Start animation loop
  if (autoLoop) {
    hydra.looper = createLoop(hydra.tick).start()
  }

  // Set default render
  hydra.synth.render(hydra.o[0])

  return hydra
}

function initSources(hydra, numSources) {
  for (let i = 0; i < numSources; i++) {
    const s = new Source({
      regl: hydra.regl,  // undefined in WebGPU mode
      wgsl: hydra.wgslHydra,  // undefined in WebGL mode
      hydraSynth: hydra,
      pb: hydra.pb,
      width: hydra.width,
      height: hydra.height,
      chanNum: i,
      label: `s${i}`
    })
    hydra.synth['s' + i] = s
    hydra.s.push(s)
  }
}

function createTick(hydra) {
  return function tick(dt) {
    // sketch time: the frame's time at the show's rate (hydra.rate, the host's: a show played slow
    // or fast; 1 unless a player sets it) and the sketch's own speed. hush() resets speed, never rate
    hydra.synth.time += dt * 0.001 * hydra.synth.speed * (hydra.rate ?? 1)
    hydra.synth.stats.fps = Math.round(1000 / dt)

    // Update window.time for legacy global access (like vanilla Hydra does via sandbox.set)
    if (hydra.makeGlobal && typeof window !== 'undefined') {
      window.time = hydra.synth.time
    }

    hydra.sweepPlay()
    hydra.textLib.sweep()   // a text() no chain asks for any more gives its texture back

    // Players first, so a sequence waiting on one goes on in the frame it ends
    hydra.playLib.tick()

    // Step the sketch's sequence if what it yielded is ready
    if (hydra.generatorTick) hydra.generatorTick()

    if (hydra.synth.update) hydra.synth.update(dt)

    // Update sources
    hydra.s.forEach(source => source.tick && source.tick(hydra.synth.time))

    // Render
    if (hydra.useWGSL) {
      // WebGPU render: tell the presenter whether to tile all outputs or show one
      hydra.wgslHydra.presenting = hydra.presenting
      hydra.wgslHydra.showQuad = !!hydra.isRenderingAll
      hydra.wgslHydra.outChannel = hydra.output ? hydra.output.chanNum : 0
      hydra.wgslHydra.bpm = hydra.synth.bpm
      // frameDone: this frame's promise (drawn, submitted and, when presenting, on the canvas), for a host that
      // must know one Hydra's frame is in before another reads it
      hydra.frameDone = hydra.wgslHydra.animate(hydra.synth.time, hydra.synth.mouse, hydra.synth.resolution, hydra.isRenderingAll)
    } else {
      // WebGL render: every ring steps first, so outputs read each other at the same frame (see Output.advance)
      hydra.o.forEach(o => o.advance && o.advance())
      hydra.o.forEach(o => o.tick && o.tick({
        time: hydra.synth.time,
        mouse: hydra.synth.mouse,
        bpm: hydra.synth.bpm,
        resolution: [hydra.canvas.width, hydra.canvas.height]
      }))

      hydra.o.forEach(o => { if (o.stats) measureGl(o) })   // o0.measure(): see src/lib/output-stats.js

      if (hydra.presenting === false) {
        // nothing goes to the canvas
      } else if (hydra.isRenderingAll) {
        hydra.renderAll(gridRenderProps(hydra.o, hydra.gridLayout, [hydra.canvas.width, hydra.canvas.height]))
      } else {
        hydra.renderFbo({
          tex0: hydra.output.getCurrent(),
          resolution: [hydra.canvas.width, hydra.canvas.height]
        })
      }
    }

    if (hydra.synth.afterUpdate) hydra.synth.afterUpdate(dt)
  }
}

export default createHydra

// regl command that tiles every output onto the canvas (render-all mode).
// Uses the same vertex convention as renderFbo so the grid is not rotated relative to
// the single-output view.
function makeRenderAll(hydra) {
  const count = hydra.o.length
  return hydra.regl({
    frag: gridFragGlsl(count, hydra.precision, true),
    vert: gridVertGlsl(hydra.precision),
    attributes: { position: [[-2, 0], [0, -2], [2, 2]] },
    uniforms: gridReglUniforms(hydra.regl, count),
    count: 3,
    depth: { enable: false }
  })
}
