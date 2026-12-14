import { normalizeDepth, delayedIndex, makeDelayProxy } from '../../../src/lib/frame-ring.js'
import { measureMethod } from '../../../src/lib/output-stats.js'
import VertexSource, { generateVertexWgsl, getPassthroughVertexWgsl } from '../vertex-source.js'

// Blend mode configurations for WebGPU
const BLEND_MODES = {
  // no blend: rgba lands as the chain made it, alpha included (see output.js). src x 1 + dst x 0.
  replace: {
    color: { srcFactor: 'one', dstFactor: 'zero', operation: 'add' },
    alpha: { srcFactor: 'one', dstFactor: 'zero', operation: 'add' }
  },
  normal: {
    color: {
      srcFactor: 'src-alpha',
      dstFactor: 'one-minus-src-alpha',
      operation: 'add'
    },
    alpha: {
      srcFactor: 'one',
      dstFactor: 'one-minus-src-alpha',
      operation: 'add'
    }
  },
  add: {
    color: {
      srcFactor: 'src-alpha',
      dstFactor: 'one',
      operation: 'add'
    },
    alpha: {
      srcFactor: 'one',
      dstFactor: 'one',
      operation: 'add'
    }
  },
  multiply: {
    color: {
      srcFactor: 'dst',
      dstFactor: 'zero',
      operation: 'add'
    },
    alpha: {
      srcFactor: 'one',
      dstFactor: 'one',
      operation: 'add'
    }
  },
  screen: {
    color: {
      srcFactor: 'one',
      dstFactor: 'one-minus-src',
      operation: 'add'
    },
    alpha: {
      srcFactor: 'one',
      dstFactor: 'one',
      operation: 'add'
    }
  }
}

class OutputWgsl {
  constructor ({wgslHydra, hydraSynth, chanNum, label = "", width, height}) {
    this.wgslHydra = wgslHydra
    this.hydraSynth = hydraSynth
    this.chanNum = chanNum
    this.label = label
    this.precision = 'mediump' // For compatibility with glsl-source.js
    this.draw = () => {}

    // Sprite registry: Map<spriteLevel, SpriteConfig>
    this.sprites = new Map()

    this.init()
  }

  resize(width, height) {
    // Handled by wgslHydra.resizeOutputsTo
  }

  getCurrent() {
    let tex = this.getCurrentTextureView()
    return tex
  }

  // The frame `delay` frames ago (default 1 = the last completed frame)
  getTexture(delay = 1) {
    return this.views[delayedIndex(this.pingPongs, this.depth, delay)]
  }

  // The same frame as a GPUTexture (getTexture gives its view): what a presenter is handed, hydra.present(o)
  getFrame(delay = 1) {
    return this.textures && this.textures[delayedIndex(this.pingPongs, this.depth, delay)]
  }

  // Every frame of the ring back to transparent black: the ground nothing has drawn on (reset())
  clearFrames() {
    if (!this._device || !this.views) return this
    const encoder = this._device.createCommandEncoder()
    for (const view of this.views) {
      encoder.beginRenderPass({
        colorAttachments: [{ view, clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' }]
      }).end()
    }
    this._device.queue.submit([encoder.finish()])
    return this
  }

  // Texture source for k frames ago: src(o0.delay(12)); k may be a function
  delay(k) {
    return makeDelayProxy(this, k)
  }

  // Number of frames kept; delay(k) can reach k = 1 .. depth - 1. Reallocates the ring.
  setDepth(depth) {
    depth = normalizeDepth(depth)
    if (depth === this.depth) return this
    this.depth = depth
    if (this._device && this._textureDescriptor) this.createTexturesAndViews(this._device, this._textureDescriptor)
    return this
  }

  init() {
    this.pingPongs = 0
    if (!this.depth) this.depth = 2
    return this
  }

  // Register a sprite at a given level (parallel to WebGL Output.registerSprite)
  async registerSprite(spriteLevel, config) {
    // whose chain this is (the evaluation installing it, read now: by the time the pipeline is built another may have begun).
    // While the pipeline is being built the chain is on its way: `pendingOwners` says so, and
    // createHydra's play library keeps that evaluation's players and cues meanwhile
    const owner = this._ownerNow ? this._ownerNow() : null
    if (!this.pendingOwners) this.pendingOwners = new Map()
    this.pendingOwners.set(owner, (this.pendingOwners.get(owner) || 0) + 1)
    try {
      return await this._registerSprite(spriteLevel, config, owner)
    } finally {
      const n = this.pendingOwners.get(owner) - 1
      if (n > 0) this.pendingOwners.set(owner, n); else this.pendingOwners.delete(owner)
    }
  }

  async _registerSprite(spriteLevel, config, owner) {
    const { passes, vertexData, blendMode = 'normal', primitive = 'triangles', sprite = null, enabled = true } = config
    const pass = passes[0]

    // Extract raw vertices and check for VertexSource
    let rawVerts = null
    let vertexSource = null
    let has3D = false

    if (vertexData instanceof VertexSource) {
      vertexSource = vertexData
      rawVerts = vertexData.vertices
      has3D = vertexData.is3D || false
    } else if (vertexData && Array.isArray(vertexData)) {
      rawVerts = vertexData
    }

    // Check for explicit UVs, faceIds, normals, tangents, colors, and fragments
    let hasExplicitUVs = false
    let hasFaceIds = false
    let hasNormals = false
    let hasTangents = false
    let hasColors = false
    let hasFragments = false
    if (vertexSource) {
      hasExplicitUVs = vertexSource.uvs && vertexSource.uvs.length > 0
      hasFaceIds = vertexSource.faceIds && vertexSource.faceIds.length > 0
      hasNormals = vertexSource.normals && vertexSource.normals.length > 0
      hasTangents = vertexSource.tangents && vertexSource.tangents.length > 0
      hasColors = vertexSource.colors && vertexSource.colors.length > 0
      hasFragments = vertexSource.isFragmentized === true
    }

    // Check for GPU instancing
    const hasInstancing = vertexSource?.instanceCount > 0
    const hasInstanceRotation = vertexSource?.instanceRotations != null
    const hasInstanceScale = vertexSource?.instanceScales != null
    const instanceCount = hasInstancing ? vertexSource.instanceCount : 1

    // Compute bounds for UV normalization
    let bounds = { minX: -1, maxX: 1, minY: -1, maxY: 1 }
    if (rawVerts && rawVerts.length >= 6 && !hasExplicitUVs) {
      bounds = { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity }
      // rawVerts is flat array [x,y, x,y, ...] or [x,y,z, ...]
      const stride = has3D ? 3 : 2
      for (let i = 0; i < rawVerts.length; i += stride) {
        bounds.minX = Math.min(bounds.minX, rawVerts[i])
        bounds.maxX = Math.max(bounds.maxX, rawVerts[i])
        bounds.minY = Math.min(bounds.minY, rawVerts[i + 1])
        bounds.maxY = Math.max(bounds.maxY, rawVerts[i + 1])
      }
    }

    // Determine vertex shader and uniforms
    let vertexWgsl = null
    let vertexUniforms = []
    const hasChainedTransforms = vertexSource && vertexSource.hasTransforms

    if (rawVerts) {
      // Add bounds uniforms for UV normalization
      const boundsUniforms = [
        { name: 'u_boundsMin', type: 'vec2f', value: [bounds.minX, bounds.minY] },
        { name: 'u_boundsMax', type: 'vec2f', value: [bounds.maxX, bounds.maxY] }
      ]

      if (hasChainedTransforms || hasInstancing) {
        const generated = generateVertexWgsl(vertexSource, {
          useExplicitUVs: hasExplicitUVs,
          useFaceIds: hasFaceIds,
          useNormals: hasNormals,
          useTangents: hasTangents,
          useColors: hasColors,
          useInstancing: hasInstancing,
          useInstanceRotation: hasInstanceRotation,
          useInstanceScale: hasInstanceScale,
          useFragments: hasFragments
        })
        vertexWgsl = generated.wgsl
        vertexUniforms = [...boundsUniforms, ...generated.uniforms]
      } else {
        vertexWgsl = getPassthroughVertexWgsl()
        vertexUniforms = boundsUniforms
      }
    }

    // Build animation data if present
    let animation = null
    if (vertexSource && vertexSource._animTimeFunc) {
      animation = {
        skeleton: vertexSource._skeleton,
        animations: vertexSource._animations,
        clipName: vertexSource._animClip,
        timeFunc: vertexSource._animTimeFunc,
        originalVerts: vertexSource._originalVerts || vertexSource.vertices,
        originalNormals: vertexSource._originalNormals || vertexSource.normals,
        joints: vertexSource.joints,
        weights: vertexSource.weights,
        gltf: vertexSource._gltf,
        normCenter: vertexSource._normCenter,
        normScale: vertexSource._normScale,
        is3D: has3D
      }
    }

    // The chain is built first (pipeline compiled off the frame loop); the config lands beside it only once
    // the swap has happened, so a failed shader leaves the level exactly as it was: the previous picture stays
    let swapped = false
    try {
      swapped = await this.wgslHydra.setupSpriteChain(this.chanNum, spriteLevel, {
      uniforms: pass.uniforms,
      fragShader: pass.frag,
      vertexWgsl,
      vertexUniforms,
      rawVerts,
      blendMode,
      primitive,
      has3D,
      hasExplicitUVs,
      hasFaceIds,
      hasNormals,
      hasTangents,
      hasColors,
      uvs: vertexSource?.uvs,
      faceIds: vertexSource?.faceIds,
      normals: vertexSource?.normals,
      tangents: vertexSource?.tangents,
      colors: vertexSource?.colors,
      // Instancing data
      hasInstancing,
      hasInstanceRotation,
      hasInstanceScale,
      instanceCount,
      instancePositions: vertexSource?.instancePositions,
      instanceRotations: vertexSource?.instanceRotations,
      instanceScales: vertexSource?.instanceScales,
      // Fragment data for explosion effect
      hasFragments,
      fragmentCenters: vertexSource?.fragmentCenters,
      fragmentSeeds: vertexSource?.fragmentSeeds,
      fragmentDistances: vertexSource?.fragmentDistances,
      sprite,
      animation
    })
    } catch (err) {
      console.error('[hydra-vertex-webgpu] keeping the previous picture:', err.message)
      return false
    }
    if (swapped) this.sprites.set(spriteLevel, {
      owner,
      enabled,   // a level can be switched off and on without touching its pipeline: enableSprite / disableSprite
      passes,
      vertexData,
      rawVerts,
      vertexSource,
      blendMode,
      primitive,
      vertexWgsl,
      vertexUniforms,
      hasCustomGeometry: rawVerts !== null,
      has3D,
      hasExplicitUVs,
      hasFaceIds,
      hasNormals,
      hasTangents,
      hasColors,
      hasInstancing,
      hasInstanceRotation,
      hasInstanceScale,
      instanceCount,
      sprite,
      animation
    })
    return swapped
  }

  // Legacy render method - registers at sprite level 0
  async render(passes) {
    // Build the new level 0 first; the old one keeps drawing until the swap. Then the other levels go:
    // a plain out() means the whole output. A shader that fails to compile changes nothing on screen.
    const swapped = await this.registerSprite(0, { passes, vertexData: null, blendMode: 'normal' })
    if (!swapped) return   // the shader failed; the previous picture stays
    for (const level of [...this.sprites.keys()]) {
      if (level === 0) continue
      this.sprites.delete(level)
      if (this.wgslHydra.removeSpriteChain) this.wgslHydra.removeSpriteChain(this.chanNum, level)
    }
  }

  // Switch a level off or on. Its pipeline and buffers stay as they are, so nothing is recompiled and nothing
  // that runs on `time` loses its place: the level is simply skipped while off. With level 0 off nothing clears
  // and the frame starts from the last one, as if there were no level 0. (Same as the WebGL output.)
  enableSprite(level, enabled = true) {
    if (this.sprites.has(level)) this.sprites.get(level).enabled = enabled
  }

  disableSprite(level) {
    this.enableSprite(level, false)
  }

  isSpriteEnabled(level) {
    const s = this.sprites.get(level)
    return !s || s.enabled !== false
  }

  // Clear all sprites
  clearSprites() {
    this.sprites.clear()
    if (this.wgslHydra.clearSpriteChains) {
      this.wgslHydra.clearSpriteChains(this.chanNum)
    }
  }

  tick(props) {
    // Rendering handled by wgslHydra.animate
  }

  flipPingPong() {
    this.pingPongs = (this.pingPongs + 1) % this.depth
  }

  // This is called during setup, whenever canvas size changes, and by setDepth()
  createTexturesAndViews(device, destTextureDescriptor) {
    this._device = device
    this._textureDescriptor = destTextureDescriptor
    if (this.textures) this.textures.forEach(t => { try { t.destroy() } catch (e) { /* already gone */ } })
    this.textures = new Array(this.depth)
    this.views = new Array(this.depth)
    for (let i = 0; i < this.depth; ++i) {
      this.textures[i] = device.createTexture(destTextureDescriptor)
      this.views[i] = this.textures[i].createView()
    }
    this.pingPongs = 0
  }

  getCurrentTextureView() {
    let p = this.pingPongs
    return this.views[p]
  }

  getCurrentTexture() {
    let p = this.pingPongs
    return this.textures[p]
  }

  getOppositeTextureView() {
    return this.getTexture(1)
  }
}

// o0.measure(): a luminance histogram and the measured loop gain, in o0.stats. See src/lib/output-stats.js
OutputWgsl.prototype.measure = measureMethod

export { OutputWgsl, BLEND_MODES }
