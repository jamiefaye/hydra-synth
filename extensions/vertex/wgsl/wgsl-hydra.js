import {FBOToCanvas} from "./FBOToCanvas.js";
import {FBOGridToCanvas} from "./FBOGridToCanvas.js";
import {computeGridLayout} from "../../../src/lib/grid-layout.js";
import {BLEND_MODES} from "./outputWgsl.js";
import { computeSkinningMatrices, applySkinning } from '../geometry.js';
import { delayedIndex } from '../../../src/lib/frame-ring.js';
import { GpuStats } from './output-stats-gpu.js';

// Used to enable a single pass through the "animate" routine.
// Used for testing to avoid a flood of console error messages.
const oneShot = false;
let fired = false;
// Texture sampling for every texture uniform: 'nearest' (hydra's default) or 'linear'.
let samplerFilter = 'nearest';
export function setSamplerFilter(filter) { samplerFilter = filter === 'linear' ? 'linear' : 'nearest'; }
// Output textures as rgba16float instead of the canvas format: feedback keeps headroom and fine steps.
let outputFloat = false;
export function setOutputFloat(on) { outputFloat = !!on; }

const trace = false;

// ------------------------------------------------------------------------------
// standard prefix strings for all shaders
//
const vertexPrefix = `
	 struct VertexOutput {
  	@builtin(position) position : vec4f,
  	@location(0) texcoord : vec2f,
  	@location(1) faceId : f32,
  	// Vertex data for fragment shader
  	@location(2) v_position : vec3f,
  	@location(3) v_normal : vec3f,
  	@location(4) v_worldNormal : vec3f,
  	@location(5) v_tangent : vec3f,
  	@location(6) v_bitangent : vec3f,
  	@location(7) v_viewDir : vec3f,
  	@location(8) v_depth : f32,
  	@location(9) v_color : vec4f,
  	@location(10) v_instanceId : f32,
	 };
`;

const fragPrefix = `
   @group(0) @binding(0) var<uniform> time: f32;
   @group(0) @binding(1) var<uniform> resolution: vec2<f32>;
   @group(0) @binding(2) var<uniform> mouse: vec2<f32>;
   @group(0) @binding(3) var<uniform> u_spriteUV: vec4<f32>;
   @group(0) @binding(4) var<uniform> u_spriteGrid: vec2<f32>;
   @group(0) @binding(5) var<uniform> u_facesPerInstance: f32;
`;

// ------------------------------------------------------------------------------
// standard vertex shader that sends position and uv for a quad
// 
 const vertexShaderCode = vertexPrefix + `
    @vertex
    fn main(@builtin(vertex_index) vertexIndex : u32) -> VertexOutput {
      var positions = array<vec2<f32>, 6>(
        vec2<f32>(-1.0, -1.0),
        vec2<f32>(-1.0, 1.0),
        vec2<f32>(1.0, -1.0),

        vec2<f32>(1.0, -1.0),
        vec2<f32>(-1.0, 1.0),
        vec2<f32>(1.0, 1.0)
      );

     var output : VertexOutput;
     output.position = vec4<f32>( positions[vertexIndex], 0.0, 1.0);
     output.texcoord = positions[vertexIndex] / 2.0 + 0.5; // positions are -1 to 1, texcoords are 0 to 1
     output.faceId = 0.0;

     // Default vertex data for fullscreen quad
     output.v_position = vec3f(positions[vertexIndex], 0.0);
     output.v_normal = vec3f(0.0, 0.0, 1.0);
     output.v_worldNormal = vec3f(0.0, 0.0, 1.0);
     output.v_tangent = vec3f(1.0, 0.0, 0.0);
     output.v_bitangent = vec3f(0.0, 1.0, 0.0);
     output.v_viewDir = vec3f(0.0, 0.0, 1.0);
     output.v_depth = 1.0;
     output.v_color = vec4f(1.0, 1.0, 1.0, 1.0);
     output.v_instanceId = 0.0;

     return output;
    }
`;

// Per-sprite data for a sprite render pass
class SpritePassEntry {
	constructor(chan, level) {
		this.chan = chan;
		this.level = level;
		this.reset();
	}

	reset() {
		this.fragmentShaderSource = undefined;
		this.fragmentShaderModule = undefined;
		this.vertexShaderModule = undefined;
		this.pipelineLayout = undefined;
		this.pipeline = undefined;

		this.uniformList = undefined;
		this.channelUniforms = [];
		this.textureUniforms = [];
		this.valueUniforms = [];
		this.bindGroupHeader = undefined;
		this.bindGroupLayout = undefined;

		this.hasValueUniforms = false;
		this.structString = undefined;
		this.valueStructView = undefined;
		this.structUniformBuffer = undefined;

		// Vertex buffer support
		this.hasCustomGeometry = false;
		this.vertexBuffer = undefined;
		this.uvBuffer = undefined;
		this.faceIdBuffer = undefined;
		this.normalBuffer = undefined;
		this.tangentBuffer = undefined;
		this.colorBuffer = undefined;
		this.vertexCount = 0;
		this.vertexWgsl = undefined;
		this.vertexUniforms = [];
		this.vertexUniformBuffer = undefined;
		this.vertexUniformView = undefined;
		this.vertexBindGroupLayout = undefined;
		this.vertexBindGroup = undefined;
		this.hasExplicitUVs = false;
		this.hasFaceIds = false;
		this.hasNormals = false;
		this.hasTangents = false;
		this.hasColors = false;

		// Blend mode
		this.blendMode = 'normal';

		// Per-sprite bind group (replaces shared bind group with sprite-specific spriteGrid)
		this.spriteGridBuffer = undefined;
		this.spriteBindGroup = undefined;

		// Animation data
		this.animation = null;
	}
}

// Per channel data - now holds multiple sprites
class RenderPassEntry {
	constructor(chan) {
		this.chan = chan;
		this.channelTexInfo = [];
		// Map<spriteLevel, SpritePassEntry>
		this.sprites = new Map();
		this.reset();
	}

	reset() {
		this.pingPongs = 0;

		// Legacy single-pipeline fields (for backward compat with setupHydraChain)
		this.fragmentShaderSource = undefined;
		this.fragmentShaderModule = undefined
		this.pipelineLayout = undefined;
		this.pipeline = undefined;

		this.uniformList = undefined;
		this.channelUniforms = []; // all listEntries
		this.textureUniforms = []; // all uniformTextureListEntries
		this.valueUniforms = [];	 // all uniformValueListEntries
		this.bindGroupHeader = undefined;
		this.bindGroupLayout = undefined;

		this.hasValueUniforms = false;
		this.structString = undefined;
		this.valueStructView = undefined;
		this.structUniformBuffer = undefined;

		// Clear sprites
		this.sprites.clear();
	}
};

// ------------------------------------------------------------------------------
// wgslHydra manages a set of N "channels", each one driving a given output channel.
// 
class wgslHydra {
	// externalDevice: optional GPUDevice for sharing textures between Hydra instances
	constructor (hydra, canvas, numChannels = 4, externalDevice = null) {
		this.hydra = hydra;
		this.canvas = canvas;
	  this.context = this.canvas.getContext("webgpu");
	  this.externalDevice = externalDevice;  // If provided, use shared device

	  this.aspect = this.canvas.width / this.canvas.height;

	  this.numChannels =  numChannels ? numChannels : 4;

		this.renderPassInfo = new Array(numChannels);
		for (let i = 0; i < numChannels; ++i) this.renderPassInfo[i] = new RenderPassEntry(i);
	  this.time = 0.0;
	  this.bpm = 30;   // Hydra's default; createHydra copies synth.bpm in before each animate()
	  this.mousePos = {x: 0, y: 0};
	  this.showQuad = false;
	  this.outChannel = 0;
	  this.gridLayout = computeGridLayout(this.numChannels);

	}
	
	relayUniformInfo(mouse) {
		this.mousePos = mouse;
	}

	// Choose how outputs tile the canvas in render-all mode: {cols, rows, fit, order}
	setGridLayout(opts = {}) {
		this.gridLayout = computeGridLayout(this.numChannels, opts);
		if (this.fboGridRenderer) this.fboGridRenderer.setLayout(this.gridLayout);
		return this.gridLayout;
	}

	// Changes the destination canvas size and the outputs too.
	async resizeOutputsTo(width, height) {
    this.canvas.width = Math.max(1, Math.min(width, this.device.limits.maxTextureDimension2D));
    this.canvas.height = Math.max(1, Math.min(height, this.device.limits.maxTextureDimension2D));

		this.createOutputTextures();

		// Recreate depth texture if it exists (for 3D rendering)
		if (this.depthTexture) {
			this.depthTexture.destroy();
			this.depthTexture = null;
			this.depthTextureView = null;
			this.ensureDepthTexture();
		}

// resize the renderers by making new ones.
		 this.fboRenderer = new FBOToCanvas(this.canvas, this.device);
		 this.fboGridRenderer = new FBOGridToCanvas(this.canvas, this.device, this.numChannels, this.gridLayout);
	   await this.fboRenderer.initializeFBOdrawing();
	   await this.fboGridRenderer.initializeFBOdrawing();
	}

 
	 createOutputTextures() {
	  this.outputChannelObjects = this.hydra.o;
    this.destTextureDescriptor = {
        size: {
            width: this.canvas.width,
            height: this.canvas.height
        },
        mipLevelCount: 1,
        format: this.outputFormat,
        // COPY_SRC so frames can be read back (tests, screenshots, Syphon-style export)
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST   // COPY_DST: trails start from a copy of the last frame
    };

		for (let chan = 0; chan < this.numChannels; ++chan) {
			let outp = this.outputChannelObjects[chan];
			outp.createTexturesAndViews(this.device, this.destTextureDescriptor);
 	 	}
	 }

	// Lazily create depth texture for 3D rendering
	ensureDepthTexture() {
		if (this.depthTexture) return;
		this.depthTexture = this.device.createTexture({
			label: 'depthTexture',
			size: { width: this.canvas.width, height: this.canvas.height },
			format: 'depth24plus',
			usage: GPUTextureUsage.RENDER_ATTACHMENT
		});
		this.depthTextureView = this.depthTexture.createView();
	}

	async setupHydra() {
			if (trace) console.timeStamp("setupHydra");
	      // Step 1: Check for WebGPU support
      if (!navigator.gpu) {
        console.error("WebGPU is not supported on this browser.");
        return;
      }

      // Step 2: Use external device if provided, otherwise create our own
      if (this.externalDevice) {
        this.device = this.externalDevice;
        console.log("wgslHydra: Using shared external GPUDevice");
      } else {
        const adapter = await navigator.gpu.requestAdapter();
        if (!adapter) {
          console.error("Failed to get GPU adapter.");
          return;
        }

        const hasBGRA8unormStorage = adapter.features.has('bgra8unorm-storage');
        this.device = await adapter.requestDevice({
          requiredFeatures: hasBGRA8unormStorage ? ['bgra8unorm-storage'] : [],
        });
      }

			// The fboRenderer is used to copy the results of our efforts to the final display canvas.
			this.fboRenderer = new FBOToCanvas(this.canvas, this.device);
			this.fboGridRenderer = new FBOGridToCanvas(this.canvas, this.device, this.numChannels, this.gridLayout);

			// setup the WebGPU context this Hydra will use.
      this.format = navigator.gpu.getPreferredCanvasFormat();
      this.outputFormat = outputFloat ? 'rgba16float' : this.format;
      this.context.configure({
        device: this.device,
        format: this.format,
        alphaMode: "opaque",   //premultiplied / opaque
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT
      });

    this.dummyTexture = await this.device.createTexture({
    size: [320, 240],
    format: this.format, // was "rgba8unorm"
    usage:
      GPUTextureUsage.TEXTURE_BINDING |
      GPUTextureUsage.COPY_DST,
  });

		// ------------------------------------------------------------------------------
		// create shared bind group layout for time, resolution, mouse, spriteUV, spriteGrid.
		this.sharedBindGroupLayout = this.device.createBindGroupLayout({
			label: "",
  		entries: [
    	{
      	binding: 0, // Binding index for time.
     	  visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, // Shader stages where this binding is used
      	buffer: { type: "uniform" }, // Resource type
    	},
    	{
      	binding: 1, // Binding index "resolution"
     	  visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, // Shader stages where this binding is used
      	buffer: { type: "uniform" }, // Resource type
    	},
    	{
      	binding: 2, // Binding index "mouse"
     	  visibility: GPUShaderStage.FRAGMENT, // Shader stages where this binding is used
      	buffer: { type: "uniform" }, // Resource type
    	},
    	{
      	binding: 3, // Binding index "u_spriteUV"
     	  visibility: GPUShaderStage.FRAGMENT,
      	buffer: { type: "uniform" },
    	},
    	{
      	binding: 4, // Binding index "u_spriteGrid"
     	  visibility: GPUShaderStage.FRAGMENT,
      	buffer: { type: "uniform" },
    	},
    	{
      	binding: 5, // Binding index "u_facesPerInstance"
     	  visibility: GPUShaderStage.FRAGMENT,
      	buffer: { type: "uniform" },
    	},
  		],
		});

// Create the shared uniform buffer for time
		this.timeUniformBuffer = this.device.createBuffer({
  			label: "time uniform buffer",
  			size: 4, // 32-bit float is 4 bytes
  			usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
		});

		// Create a typed array to hold the float value for time
		this.timeUniformValues = new Float32Array(1); // Array of 1 float

// Create the shared uniform buffer for resolution
		this.resolutionUniformBuffer = this.device.createBuffer({
  			label: "resolution uniform buffer",
  			size: 8, // 2 x 32-bit float
  			usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
		});
		this.resolutionUniformValues = new Float32Array(2);

// Create the shared uniform buffer for mouse
		this.mouseUniformBuffer = this.device.createBuffer({
  			label: "mouse uniform buffer",
  			size: 8, // 2 x 32-bit float
  			usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
		});
		this.mouseUniformValues = new Float32Array(2); // Array of 2 float

// Create the shared uniform buffer for spriteUV (vec4)
		this.spriteUVUniformBuffer = this.device.createBuffer({
  			label: "spriteUV uniform buffer",
  			size: 16, // 4 x 32-bit float
  			usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
		});
		this.spriteUVUniformValues = new Float32Array([0, 0, 1, 1]); // Default: full texture

// Create the shared uniform buffer for spriteGrid (vec2)
		this.spriteGridUniformBuffer = this.device.createBuffer({
  			label: "spriteGrid uniform buffer",
  			size: 8, // 2 x 32-bit float
  			usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
		});
		this.spriteGridUniformValues = new Float32Array([1, 1]); // Default: 1x1 grid

// Create the shared uniform buffer for facesPerInstance (f32)
		this.facesPerInstanceUniformBuffer = this.device.createBuffer({
  			label: "facesPerInstance uniform buffer",
  			size: 4, // 1 x 32-bit float
  			usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
		});
		this.facesPerInstanceUniformValues = new Float32Array([0]); // Default: 0 (disabled)

		this.sharedBindGroup = this.device.createBindGroup({
			 label: "shared bind group",
  	   layout: this.sharedBindGroupLayout,
  		 entries: [
    	{
      binding: 0,
      resource: { buffer: this.timeUniformBuffer }, // Resource for the binding
    	},
 			{
			binding: 1,
      resource: { buffer: this.resolutionUniformBuffer }, // Resource for the binding
			},
      {
      binding: 2,
      resource: { buffer: this.mouseUniformBuffer }, // Resource for the binding
    	},
      {
      binding: 3,
      resource: { buffer: this.spriteUVUniformBuffer },
    	},
      {
      binding: 4,
      resource: { buffer: this.spriteGridUniformBuffer },
    	},
      {
      binding: 5,
      resource: { buffer: this.facesPerInstanceUniformBuffer },
    	}
     ],
		});



		// ------------------------------------------------------------------------------
		// Setup dest FBO and views for each channel:
		//

	 this.createOutputTextures();

	 // create a vertex shader for all
	 this.vertexShaderModule = this.device.createShaderModule({ label: "wgslvertex", code: vertexShaderCode });
	 // Setup the renderer that goes from an fbo to final screen.
	 await this.fboRenderer.initializeFBOdrawing();
	 await this.fboGridRenderer.initializeFBOdrawing();

	 if (trace) console.timeStamp("setup", "setupHydra", undefined, "wgsl-hydra", "hydra", "primary");

	}


		// ------------------------------------------------------------------------------
		// set up a output render chain for a given channel number, uniforms list, and fragment shader string
		//
  async setupHydraChain(chan, uniforms, shader) {
  		if (trace) console.timeStamp("setupHydraChain");
			const rpe = this.renderPassInfo[chan];
			rpe.reset();
			rpe.outputObject = this.outputChannelObjects[chan];
  		rpe.uniformList = uniforms;
			this.generateUniformDeclarations(chan); // bindGroupHeader[chan]
			rpe.fragmentShaderSource = vertexPrefix + fragPrefix + rpe.bindGroupHeader +  shader; //  + this.fragPrefix
			
			//console.log(this.fragmentShaderSource[chan]);

      // Step 5: Create fragment shader module
      rpe.fragmentShaderModule = this.device.createShaderModule({ label: "wgslsfrag", code: rpe.fragmentShaderSource });

		// Create BindGroupLayouts for our each of our BindGroups

		// We then use those BindGroupLayouts to concoct a Pipeline Layout we can give the Pipeline proper.
   	   rpe.pipelineLayout = this.device.createPipelineLayout({
          bindGroupLayouts: [this.sharedBindGroupLayout, rpe.bindGroupLayout],
      });

      // Step 6: Set up the render pipeline for this channel
      	rpe.pipeline = this.device.createRenderPipeline({
       	label: 'pipeline ' + chan,
        vertex: {
          module: this.vertexShaderModule,
          entryPoint: "main",
        },
        fragment: {
          module: rpe.fragmentShaderModule,
          entryPoint: "main",
          targets: [{ format: this.outputFormat }],
        },
        primitive: {
          topology: "triangle-list",
        },
        layout: rpe.pipelineLayout
      });

			this.createSamplerOrBuffersForChan(chan);

	    if (trace) console.timeStamp("hydraChain", "setupHydraChain", undefined, "wgsl-hydra", "hydra", "secondary-light");
   }

	// ------------------------------------------------------------------------------
	// Setup a sprite render chain with optional custom geometry and vertex shader
	//
	// Builds for one level run one after another: order decides which picture ends up on screen, and a build
	// that fails never cancels one that succeeded before it. Resolves true when the built sprite was swapped in.
	setupSpriteChain(chan, spriteLevel, config) {
		const rpe = this.renderPassInfo[chan];
		if (!rpe.spriteBuilds) rpe.spriteBuilds = new Map();
		const previous = rpe.spriteBuilds.get(spriteLevel) || Promise.resolve();
		const job = previous.catch(() => {}).then(() => this._buildSpriteChain(chan, spriteLevel, config));
		rpe.spriteBuilds.set(spriteLevel, job);
		return job;
	}

	async _buildSpriteChain(chan, spriteLevel, config) {
		if (trace) console.timeStamp("setupSpriteChain");
		const { uniforms, fragShader, vertexWgsl, vertexUniforms, rawVerts, blendMode, primitive, has3D,
			hasExplicitUVs, hasFaceIds, hasNormals, hasTangents, hasColors, uvs, faceIds, normals, tangents, colors,
			hasInstancing, hasInstanceRotation, hasInstanceScale, instanceCount, instancePositions, instanceRotations, instanceScales,
			hasFragments, fragmentCenters, fragmentSeeds, fragmentDistances,
			sprite, animation } = config;

		const rpe = this.renderPassInfo[chan];
		rpe.outputObject = this.outputChannelObjects[chan];

		// A fresh entry, built off to the side: the level's current sprite keeps drawing until this one is
		// complete (pipeline included), then they swap.
		const spe = new SpritePassEntry(chan, spriteLevel);

		spe.uniformList = uniforms;
		spe.blendMode = blendMode || 'normal';
		spe.hasCustomGeometry = rawVerts !== null && rawVerts !== undefined;
		spe.hasExplicitUVs = hasExplicitUVs || false;
		spe.hasFaceIds = hasFaceIds || false;
		spe.hasNormals = hasNormals || false;
		spe.hasTangents = hasTangents || false;
		spe.hasColors = hasColors || false;
		spe.hasInstancing = hasInstancing || false;
		spe.hasInstanceRotation = hasInstanceRotation || false;
		spe.hasInstanceScale = hasInstanceScale || false;
		spe.hasFragments = hasFragments || false;
		spe.instanceCount = instanceCount || 1;
		spe.sprite = sprite || null;
		spe.animation = animation || null;

		// Generate uniform declarations for fragment shader
		this.generateSpriteUniformDeclarations(spe);

		// Build fragment shader source
		spe.fragmentShaderSource = vertexPrefix + fragPrefix + spe.bindGroupHeader + fragShader;
		spe.fragmentShaderModule = this.device.createShaderModule({
			label: `frag_c${chan}_s${spriteLevel}`,
			code: spe.fragmentShaderSource
		});

		// Setup vertex shader and buffer
		if (spe.hasCustomGeometry && vertexWgsl) {
			// Custom vertex shader with vertex buffer
			spe.vertexWgsl = vertexWgsl;
			spe.vertexUniforms = vertexUniforms || [];
			spe.has3D = has3D || false;
			spe.vertexShaderModule = this.device.createShaderModule({
				label: `vert_c${chan}_s${spriteLevel}`,
				code: vertexWgsl
			});

			// Create vertex buffer from raw vertices (reshape to vec3)
			const verts = this.reshapeToVec3(rawVerts, spe.has3D);
			spe.vertexCount = verts.length;
			const vertexData = new Float32Array(verts.flat());
			spe.vertexBuffer = this.device.createBuffer({
				label: `vertbuf_c${chan}_s${spriteLevel}`,
				size: vertexData.byteLength,
				usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
			});
			this.device.queue.writeBuffer(spe.vertexBuffer, 0, vertexData);

			// Create UV buffer if explicit UVs provided
			if (spe.hasExplicitUVs && uvs && uvs.length > 0) {
				const uvData = new Float32Array(uvs);
				spe.uvBuffer = this.device.createBuffer({
					label: `uvbuf_c${chan}_s${spriteLevel}`,
					size: uvData.byteLength,
					usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
				});
				this.device.queue.writeBuffer(spe.uvBuffer, 0, uvData);
			}

			// Create faceId buffer if faceIds provided
			if (spe.hasFaceIds && faceIds && faceIds.length > 0) {
				const faceIdData = new Float32Array(faceIds);
				spe.faceIdBuffer = this.device.createBuffer({
					label: `faceidbuf_c${chan}_s${spriteLevel}`,
					size: faceIdData.byteLength,
					usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
				});
				this.device.queue.writeBuffer(spe.faceIdBuffer, 0, faceIdData);
			}

			// Create normal buffer if normals provided
			if (spe.hasNormals && normals && normals.length > 0) {
				const normalData = new Float32Array(normals);
				spe.normalBuffer = this.device.createBuffer({
					label: `normalbuf_c${chan}_s${spriteLevel}`,
					size: normalData.byteLength,
					usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
				});
				this.device.queue.writeBuffer(spe.normalBuffer, 0, normalData);
			}

			// Create tangent buffer if tangents provided (vec4: xyz = tangent, w = handedness)
			if (spe.hasTangents && tangents && tangents.length > 0) {
				const tangentData = new Float32Array(tangents);
				spe.tangentBuffer = this.device.createBuffer({
					label: `tangentbuf_c${chan}_s${spriteLevel}`,
					size: tangentData.byteLength,
					usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
				});
				this.device.queue.writeBuffer(spe.tangentBuffer, 0, tangentData);
			}

			// Create color buffer if colors provided (vec4: RGBA)
			if (spe.hasColors && colors && colors.length > 0) {
				const colorData = new Float32Array(colors);
				spe.colorBuffer = this.device.createBuffer({
					label: `colorbuf_c${chan}_s${spriteLevel}`,
					size: colorData.byteLength,
					usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
				});
				this.device.queue.writeBuffer(spe.colorBuffer, 0, colorData);
			}

			// Create instance offset buffer if instancing enabled
			if (spe.hasInstancing && instancePositions && instancePositions.length > 0) {
				spe.instanceOffsetBuffer = this.device.createBuffer({
					label: `instanceOffsetBuf_c${chan}_s${spriteLevel}`,
					size: instancePositions.byteLength,
					usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
				});
				this.device.queue.writeBuffer(spe.instanceOffsetBuffer, 0, instancePositions);
			}

			// Create instance rotation buffer if per-instance rotations provided
			if (spe.hasInstanceRotation && instanceRotations && instanceRotations.length > 0) {
				spe.instanceRotationBuffer = this.device.createBuffer({
					label: `instanceRotationBuf_c${chan}_s${spriteLevel}`,
					size: instanceRotations.byteLength,
					usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
				});
				this.device.queue.writeBuffer(spe.instanceRotationBuffer, 0, instanceRotations);
			}

			// Create instance scale buffer if per-instance scales provided
			if (spe.hasInstanceScale && instanceScales && instanceScales.length > 0) {
				spe.instanceScaleBuffer = this.device.createBuffer({
					label: `instanceScaleBuf_c${chan}_s${spriteLevel}`,
					size: instanceScales.byteLength,
					usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
				});
				this.device.queue.writeBuffer(spe.instanceScaleBuffer, 0, instanceScales);
			}

			// Create fragment buffers for explosion effect
			if (spe.hasFragments) {
				// Fragment center buffer (vec3 per vertex)
				if (fragmentCenters && fragmentCenters.length > 0) {
					const centerData = new Float32Array(fragmentCenters);
					spe.fragmentCenterBuffer = this.device.createBuffer({
						label: `fragmentCenterBuf_c${chan}_s${spriteLevel}`,
						size: centerData.byteLength,
						usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
					});
					this.device.queue.writeBuffer(spe.fragmentCenterBuffer, 0, centerData);
				}

				// Fragment seed buffer (float per vertex)
				if (fragmentSeeds && fragmentSeeds.length > 0) {
					const seedData = new Float32Array(fragmentSeeds);
					spe.fragmentSeedBuffer = this.device.createBuffer({
						label: `fragmentSeedBuf_c${chan}_s${spriteLevel}`,
						size: seedData.byteLength,
						usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
					});
					this.device.queue.writeBuffer(spe.fragmentSeedBuffer, 0, seedData);
				}

				// Fragment distance buffer (float per vertex)
				if (fragmentDistances && fragmentDistances.length > 0) {
					const distData = new Float32Array(fragmentDistances);
					spe.fragmentDistanceBuffer = this.device.createBuffer({
						label: `fragmentDistanceBuf_c${chan}_s${spriteLevel}`,
						size: distData.byteLength,
						usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
					});
					this.device.queue.writeBuffer(spe.fragmentDistanceBuffer, 0, distData);
				}
			}

			// Setup vertex uniform buffer if needed
			if (spe.vertexUniforms.length > 0) {
				this.setupVertexUniforms(spe);
			}
		} else {
			// Use default fullscreen vertex shader
			spe.vertexShaderModule = this.vertexShaderModule;
			spe.vertexCount = 6;
		}

		// Build pipeline layout
		const bindGroupLayouts = [this.sharedBindGroupLayout, spe.bindGroupLayout];
		if (spe.vertexBindGroupLayout) {
			bindGroupLayouts.push(spe.vertexBindGroupLayout);
		}
		spe.pipelineLayout = this.device.createPipelineLayout({ bindGroupLayouts });

		// Get blend state
		const blendState = BLEND_MODES[spe.blendMode] || BLEND_MODES.normal;

		// Create pipeline
		const pipelineDescriptor = {
			label: `pipeline_c${chan}_s${spriteLevel}`,
			layout: spe.pipelineLayout,
			vertex: {
				module: spe.vertexShaderModule,
				entryPoint: "main",
			},
			fragment: {
				module: spe.fragmentShaderModule,
				entryPoint: "main",
				targets: [{
					format: this.outputFormat,
					blend: blendState
				}],
			},
			primitive: {
				topology: primitive === 'lines' ? 'line-list' : 'triangle-list',
			},
		};

		// Add vertex buffer layout if custom geometry
		if (spe.hasCustomGeometry) {
			const bufferLayouts = [{
				arrayStride: 12, // 3 floats * 4 bytes (position)
				attributes: [{
					shaderLocation: 0,
					offset: 0,
					format: 'float32x3'
				}]
			}];

			// Add UV buffer layout if explicit UVs
			if (spe.hasExplicitUVs && spe.uvBuffer) {
				bufferLayouts.push({
					arrayStride: 8, // 2 floats * 4 bytes (texcoord)
					attributes: [{
						shaderLocation: 1,
						offset: 0,
						format: 'float32x2'
					}]
				});
			}

			// Add faceId buffer layout if faceIds
			if (spe.hasFaceIds && spe.faceIdBuffer) {
				bufferLayouts.push({
					arrayStride: 4, // 1 float * 4 bytes (faceId)
					attributes: [{
						shaderLocation: 2,
						offset: 0,
						format: 'float32'
					}]
				});
			}

			// Add normal buffer layout if normals
			if (spe.hasNormals && spe.normalBuffer) {
				bufferLayouts.push({
					arrayStride: 12, // 3 floats * 4 bytes (normal)
					attributes: [{
						shaderLocation: 3,
						offset: 0,
						format: 'float32x3'
					}]
				});
			}

			// Add tangent buffer layout if tangents (vec4: xyz = tangent, w = handedness)
			if (spe.hasTangents && spe.tangentBuffer) {
				bufferLayouts.push({
					arrayStride: 16, // 4 floats * 4 bytes (tangent vec4)
					attributes: [{
						shaderLocation: 4,
						offset: 0,
						format: 'float32x4'
					}]
				});
			}

			// Add color buffer layout if colors (vec4: RGBA)
			if (spe.hasColors && spe.colorBuffer) {
				bufferLayouts.push({
					arrayStride: 16, // 4 floats * 4 bytes (color vec4)
					attributes: [{
						shaderLocation: 5,
						offset: 0,
						format: 'float32x4'
					}]
				});
			}

			// Add instance offset buffer layout (step mode: instance)
			if (spe.hasInstancing && spe.instanceOffsetBuffer) {
				bufferLayouts.push({
					arrayStride: 12, // 3 floats * 4 bytes (vec3)
					stepMode: 'instance',
					attributes: [{
						shaderLocation: 6,
						offset: 0,
						format: 'float32x3'
					}]
				});
			}

			// Add instance rotation buffer layout (step mode: instance)
			if (spe.hasInstanceRotation && spe.instanceRotationBuffer) {
				bufferLayouts.push({
					arrayStride: 12, // 3 floats * 4 bytes (vec3)
					stepMode: 'instance',
					attributes: [{
						shaderLocation: 7,
						offset: 0,
						format: 'float32x3'
					}]
				});
			}

			// Add instance scale buffer layout (step mode: instance)
			if (spe.hasInstanceScale && spe.instanceScaleBuffer) {
				bufferLayouts.push({
					arrayStride: 12, // 3 floats * 4 bytes (vec3)
					stepMode: 'instance',
					attributes: [{
						shaderLocation: 8,
						offset: 0,
						format: 'float32x3'
					}]
				});
			}

			// Add fragment buffer layouts for explosion effect
			if (spe.hasFragments) {
				// Fragment center buffer (vec3 per vertex) - location 10
				if (spe.fragmentCenterBuffer) {
					bufferLayouts.push({
						arrayStride: 12, // 3 floats * 4 bytes (vec3)
						attributes: [{
							shaderLocation: 10,
							offset: 0,
							format: 'float32x3'
						}]
					});
				}

				// Fragment seed buffer (float per vertex) - location 11
				if (spe.fragmentSeedBuffer) {
					bufferLayouts.push({
						arrayStride: 4, // 1 float * 4 bytes
						attributes: [{
							shaderLocation: 11,
							offset: 0,
							format: 'float32'
						}]
					});
				}

				// Fragment distance buffer (float per vertex) - location 12
				if (spe.fragmentDistanceBuffer) {
					bufferLayouts.push({
						arrayStride: 4, // 1 float * 4 bytes
						attributes: [{
							shaderLocation: 12,
							offset: 0,
							format: 'float32'
						}]
					});
				}
			}

			pipelineDescriptor.vertex.buffers = bufferLayouts;
		}

		// Add depth testing for 3D geometry
		if (spe.has3D) {
			this.ensureDepthTexture();
			pipelineDescriptor.depthStencil = {
				format: 'depth24plus',
				depthWriteEnabled: true,
				depthCompare: 'less'
			};
		}

		// Compiled off the frame loop; a shader error rejects here instead of surfacing at the first draw
		try {
			spe.pipeline = await this.device.createRenderPipelineAsync(pipelineDescriptor);
		} catch (err) {
			this.destroySpriteChain(spe);
			throw new Error(`shader for output ${chan} level ${spriteLevel} did not compile: ${err.message}`);
		}
		// Create samplers/buffers for fragment uniforms
		this.createSamplerOrBuffersForSprite(spe);

		// Create per-sprite bind group with sprite-specific spriteGrid values
		this.createSpriteBindGroup(spe);

		// The swap, then the old one goes
		const previous = rpe.sprites.get(spriteLevel);
		rpe.sprites.set(spriteLevel, spe);
		if (previous && previous !== spe) this.destroySpriteChain(previous);

		if (trace) console.timeStamp("spriteChain", "setupSpriteChain", undefined, "wgsl-hydra", "hydra", "secondary-light");
		return true;
	}

	// Create per-sprite bind group with sprite-specific spriteGrid and facesPerInstance
	createSpriteBindGroup(spe) {
		// Determine spriteGrid values for this sprite
		let cols = 1, rows = 1;
		if (spe.sprite && spe.sprite.cols && spe.sprite.rows) {
			cols = spe.sprite.cols;
			rows = spe.sprite.rows;
		}

		// Determine facesPerInstance value for this sprite
		let facesPerInstance = 0;
		if (spe.sprite && spe.sprite.facesPerInstance) {
			facesPerInstance = spe.sprite.facesPerInstance;
		}

		// Create per-sprite spriteGrid buffer
		spe.spriteGridBuffer = this.device.createBuffer({
			label: `spriteGrid_c${spe.chan}_s${spe.level}`,
			size: 8, // 2 x 32-bit float
			usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
		});
		const gridValues = new Float32Array([cols, rows]);
		this.device.queue.writeBuffer(spe.spriteGridBuffer, 0, gridValues);

		// Create per-sprite facesPerInstance buffer
		spe.facesPerInstanceBuffer = this.device.createBuffer({
			label: `facesPerInstance_c${spe.chan}_s${spe.level}`,
			size: 4, // 1 x 32-bit float
			usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
		});
		const fpiValues = new Float32Array([facesPerInstance]);
		this.device.queue.writeBuffer(spe.facesPerInstanceBuffer, 0, fpiValues);

		// Create per-sprite bind group (same layout as shared, but with sprite-specific values)
		spe.spriteBindGroup = this.device.createBindGroup({
			label: `spriteBindGroup_c${spe.chan}_s${spe.level}`,
			layout: this.sharedBindGroupLayout,
			entries: [
				{ binding: 0, resource: { buffer: this.timeUniformBuffer } },
				{ binding: 1, resource: { buffer: this.resolutionUniformBuffer } },
				{ binding: 2, resource: { buffer: this.mouseUniformBuffer } },
				{ binding: 3, resource: { buffer: this.spriteUVUniformBuffer } },
				{ binding: 4, resource: { buffer: spe.spriteGridBuffer } },  // Per-sprite!
				{ binding: 5, resource: { buffer: spe.facesPerInstanceBuffer } },  // Per-sprite!
			],
		});
	}

	// Clear all sprite chains for a channel
	clearSpriteChains(chan) {
		const rpe = this.renderPassInfo[chan];
		if (rpe.sprites) {
			for (const spe of rpe.sprites.values()) this.destroySpriteChain(spe);
			rpe.sprites.clear();
		}
	}

	// Drop one level's sprite (its buffers freed); nothing happens if there is none
	removeSpriteChain(chan, spriteLevel) {
		const rpe = this.renderPassInfo[chan];
		const spe = rpe.sprites && rpe.sprites.get(spriteLevel);
		if (!spe) return;
		this.destroySpriteChain(spe);
		rpe.sprites.delete(spriteLevel);
	}

	// Free every GPU buffer a sprite entry owns
	destroySpriteChain(spe) {
		const owned = ['vertexBuffer', 'uvBuffer', 'faceIdBuffer', 'normalBuffer', 'tangentBuffer', 'colorBuffer',
			'vertexUniformBuffer', 'spriteGridBuffer', 'facesPerInstanceBuffer',
			'instanceOffsetBuffer', 'instanceRotationBuffer', 'instanceScaleBuffer',
			'fragmentCenterBuffer', 'fragmentSeedBuffer', 'fragmentDistanceBuffer', 'valueStructBuffer'];
		for (const k of owned) {
			const b = spe[k];
			if (b && typeof b.destroy === 'function') b.destroy();
		}
	}

	// Reshape vertex data to vec3 format
	// is3D: explicit flag indicating 3D data (required for ambiguous lengths divisible by both 2 and 3)
	reshapeToVec3(flatArray, is3D = false) {
		const len = flatArray.length;
		const stride = is3D ? 3 : 2;
		const verts = [];
		for (let i = 0; i < len; i += stride) {
			if (is3D) {
				verts.push([flatArray[i], flatArray[i + 1], flatArray[i + 2]]);
			} else {
				verts.push([flatArray[i], flatArray[i + 1], 0.0]);
			}
		}
		return verts;
	}

	// Setup vertex uniform buffer
	setupVertexUniforms(spe) {
		// Calculate buffer size with proper WGSL alignment
		// f32 = 4 bytes (align 4), vec2f = 8 bytes (align 8), vec3f = 12 bytes (align 16)
		let size = 0;
		for (const u of spe.vertexUniforms) {
			if (u.type === 'f32') {
				// Align to 4 bytes
				size = Math.ceil(size / 4) * 4;
				size += 4;
			} else if (u.type === 'vec2f') {
				// Align to 8 bytes
				size = Math.ceil(size / 8) * 8;
				size += 8;
			} else if (u.type === 'vec3f') {
				// Align to 16 bytes (WGSL requirement)
				size = Math.ceil(size / 16) * 16;
				size += 12; // vec3f is 12 bytes but needs 16-byte alignment
			}
		}
		// Align total to 16 bytes
		size = Math.ceil(size / 16) * 16;

		spe.vertexUniformBuffer = this.device.createBuffer({
			label: `vtxunif_c${spe.chan}_s${spe.level}`,
			size: Math.max(size, 16),
			usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
		});

		spe.vertexBindGroupLayout = this.device.createBindGroupLayout({
			label: `vtxbgl_c${spe.chan}_s${spe.level}`,
			entries: [{
				binding: 0,
				visibility: GPUShaderStage.VERTEX,
				buffer: { type: "uniform" }
			}]
		});

		spe.vertexBindGroup = this.device.createBindGroup({
			label: `vtxbg_c${spe.chan}_s${spe.level}`,
			layout: spe.vertexBindGroupLayout,
			entries: [{
				binding: 0,
				resource: { buffer: spe.vertexUniformBuffer }
			}]
		});
	}

	// Generate uniform declarations for a sprite
	generateSpriteUniformDeclarations(spe) {
		let uniInfo = spe.uniformList;
		let bindGroupEntry = "";
		let i = 1;
		let ui = 0;

		spe.channelUniforms = [];

		Object.keys(uniInfo).forEach(key => {
			if (key === 'prevBuffer') return;
			let uniEntry;
			if (key.startsWith("tex")) {
				uniEntry = new uniformTextureListEntry(spe.chan, i, key, uniInfo[key]);
				spe.textureUniforms.push(uniEntry);
				i += uniEntry.indexesUsed;
			} else {
				uniEntry = new uniformValueListEntry(spe.chan, ui, key, uniInfo[key], uniInfo);
				spe.valueUniforms.push(uniEntry);
				ui++;
			}
			spe.channelUniforms.push(uniEntry);
		});

		let ourValues = spe.valueUniforms;
		spe.hasValueUniforms = ourValues.length > 0;
		let bindings = "";
		let bgLayoutentries = [];

		if (spe.hasValueUniforms) {
			let struct = `struct UF {\n`;
			for (let j = 0; j < ourValues.length; ++j) {
				struct = struct + ourValues[j].getStructLineItem();
			}
			struct = struct + `};\n@group(1) @binding(0) var<uniform> uf : UF;\n`;
			spe.structString = struct;
			bindings = struct;
			bgLayoutentries = [{
				binding: 0,
				visibility: GPUShaderStage.FRAGMENT,
				buffer: { type: "uniform" }
			}];
		}

		let ourTextureUniforms = spe.textureUniforms;
		for (let j = 0; j < ourTextureUniforms.length; ++j) {
			let aUnif = ourTextureUniforms[j];
			let bgs = aUnif.bindGroupString();
			bindings = bindings + bgs;
			bgLayoutentries.push(...aUnif.getBindGroupLayoutEntries());
		}

		spe.bindGroupLayout = this.device.createBindGroupLayout({
			label: "sprite bg layout " + spe.chan + "_" + spe.level,
			entries: bgLayoutentries
		});
		spe.bindGroupHeader = bindings;
	}

	// Create samplers/buffers for sprite
	createSamplerOrBuffersForSprite(spe) {
		if (spe.hasValueUniforms) {
			spe.valueStructView = new Float32Array(spe.valueUniforms.length);
			spe.valueStructBuffer = this.device.createBuffer({
				size: spe.valueStructView.byteLength,
				usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
			});
		}
		let ourUniforms = spe.textureUniforms;
		for (let i = 0; i < ourUniforms.length; ++i) {
			ourUniforms[i].createSamplerOrBuffers(this.device);
		}
	}

	// Fill bind group for sprite
	fillSpriteBindGroup(spe) {
		let allUniforms = spe.channelUniforms;
		if (!allUniforms || allUniforms.length === 0) {
			return {
				label: "spritebg" + spe.chan + "_" + spe.level,
				layout: spe.bindGroupLayout,
				entries: []
			};
		}

		let bga;
		if (spe.hasValueUniforms) {
			this.setSpriteValueUniformValues(spe, this.time);
			this.device.queue.writeBuffer(spe.valueStructBuffer, 0, spe.valueStructView);
			bga = [{ binding: 0, resource: { buffer: spe.valueStructBuffer } }];
		} else {
			bga = [];
		}

		let ourUniforms = spe.textureUniforms;
		for (let i = 0; i < ourUniforms.length; ++i) {
			let aUniform = ourUniforms[i];
			bga.push(...aUniform.getBindGroupEntries(this, this.time));
		}

		return {
			label: "spritebg" + spe.chan + "_" + spe.level,
			layout: spe.bindGroupLayout,
			entries: bga
		};
	}

	setSpriteValueUniformValues(spe, time) {
		let ourUniforms = spe.valueUniforms;
		for (let i = 0; i < ourUniforms.length; ++i) {
			ourUniforms[i].setUniformValues(spe, time, this.bpm);
		}
	}

	// Update vertex uniforms for a sprite
	updateVertexUniforms(spe) {
		if (!spe.vertexUniforms || spe.vertexUniforms.length === 0) return;

		// Calculate total size with alignment (matches setupVertexUniforms)
		let totalSize = 0;
		for (const u of spe.vertexUniforms) {
			if (u.type === 'f32') {
				totalSize = Math.ceil(totalSize / 4) * 4;
				totalSize += 4;
			} else if (u.type === 'vec2f') {
				totalSize = Math.ceil(totalSize / 8) * 8;
				totalSize += 8;
			} else if (u.type === 'vec3f') {
				totalSize = Math.ceil(totalSize / 16) * 16;
				totalSize += 12;
			}
		}
		totalSize = Math.ceil(totalSize / 16) * 16;

		// Create buffer with proper alignment
		const floatData = new Float32Array(Math.max(totalSize / 4, 4));
		let offset = 0;

		for (const u of spe.vertexUniforms) {
			let val = typeof u.value === 'function' ? u.value() : u.value;

			if (u.type === 'f32') {
				// Align to 4 bytes (1 float)
				offset = Math.ceil(offset);
				const v = Array.isArray(val) ? val[0] : val;
				floatData[offset] = typeof v === 'function' ? v() : v;
				offset += 1;
			} else if (u.type === 'vec2f') {
				// Align to 8 bytes (2 floats)
				offset = Math.ceil(offset / 2) * 2;
				const arr = Array.isArray(val) ? val : [val, val];
				floatData[offset] = typeof arr[0] === 'function' ? arr[0]() : arr[0];
				floatData[offset + 1] = typeof arr[1] === 'function' ? arr[1]() : arr[1];
				offset += 2;
			} else if (u.type === 'vec3f') {
				// Align to 16 bytes (4 floats)
				offset = Math.ceil(offset / 4) * 4;
				const arr = Array.isArray(val) ? val : [val, val, val];
				floatData[offset] = typeof arr[0] === 'function' ? arr[0]() : arr[0];
				floatData[offset + 1] = typeof arr[1] === 'function' ? arr[1]() : arr[1];
				floatData[offset + 2] = typeof arr[2] === 'function' ? arr[2]() : arr[2];
				offset += 3;
			}
		}

		this.device.queue.writeBuffer(spe.vertexUniformBuffer, 0, floatData);
	}

		// ------------------------------------------------------------------------------
		// animate function
		//
		async animate(dT) {
			if (trace) console.timeStamp("animate");
			if(oneShot) {
				 if(fired) return;
			   console.log("One Shot is set for requestAnimationFrame");
				 fired = true;
			}
		// hydra.present(output): this canvas shows another Hydra's output (same device) and this Hydra's own outputs
		// stand idle: nothing steps, nothing draws. The frame shown is the last finished one, getTexture(1), the frame
		// a chain reading that output would get, so the picture is the same frame whether presented or combined.
		// present(output, { run: true }): its own outputs are drawn all the same, unseen (see the end of the frame).
		if (this.presentFrom && !this.presentRun) {
			const tex = this.presentFrom.getFrame ? this.presentFrom.getFrame(1) : undefined;
			if (tex && this.presenting !== false) await this.fboRenderer.refreshCanvas(tex);
			return;
		}
		// What this frame costs, for a host that keeps count (onTiming, below): `cpu` is this function's
		// own time on the main thread up to the submit, in the stretches between its awaits (other Hydras
		// run in those gaps and are not counted); `late` is the part of it after the first await, which a
		// host timing the call to tick() has not seen.
		const clock = typeof performance !== 'undefined' ? performance : Date;
		let seg = clock.now(); let cpu = 0; let late = 0; let yielded = false;
		const pause = () => { const d = clock.now() - seg; cpu += d; if (yielded) late += d; };
		const resume = () => { yielded = true; seg = clock.now(); };
		// Create a master command encoder.
    const commandEncoder = this.device.createCommandEncoder();

		// Setup the universal uniforms (dT is actually absolute time from hydra.synth.time)
		this.time = dT;
		this.timeUniformValues[0] = this.time;
   	this.device.queue.writeBuffer(this.timeUniformBuffer, 0, this.timeUniformValues);

		this.resolutionUniformValues[0] = this.canvas.width;
		this.resolutionUniformValues[1] = this.canvas.height;
		this.device.queue.writeBuffer(this.resolutionUniformBuffer, 0, this.resolutionUniformValues);

		this.mouseUniformValues[0] = this.mousePos.x;
		this.mouseUniformValues[1] = this.mousePos.y;
		this.device.queue.writeBuffer(this.mouseUniformBuffer, 0, this.mouseUniformValues);

		// Write sprite UV uniforms (spriteGrid is now per-sprite)
		this.device.queue.writeBuffer(this.spriteUVUniformBuffer, 0, this.spriteUVUniformValues);

		// Every ring steps before any channel draws, so outputs read each other at the same frame: src(o1) from
		// o0 and src(o0) from o1 are both T-1. Stepped inside the loop, a channel later in the order read as T-2.
		// (The same rule as Output.advance on WebGL.)
		for (let chan = 0; chan < this.numChannels; ++chan) {
			const out = this.renderPassInfo[chan].outputObject;
			if (out && out.views) out.flipPingPong();
		}

		// For each active channel...
    for (let chan = 0; chan < this.numChannels; ++chan) {
 			const rpe = this.renderPassInfo[chan];

			// Check if we have sprites or legacy pipeline
			const hasSprites = rpe.sprites && rpe.sprites.size > 0;
			const hasLegacyPipeline = rpe.pipeline;

			if (!hasSprites && !hasLegacyPipeline) {
				// No sprites and no legacy pipeline - clear the framebuffer (for hush())
				// Only clear if the output has been used before (has textures)
				if (rpe.outputObject && rpe.outputObject.views) {
					const clearPassDescriptor = {
						label: `clearPass_c${chan}`,
						colorAttachments: [{
							view: rpe.outputObject.getCurrentTextureView(),
							clearValue: { r: 0.0, g: 0.0, b: 0.0, a: 1.0 },
							loadOp: "clear",
							storeOp: "store",
						}],
					};
					const clearPass = commandEncoder.beginRenderPass(clearPassDescriptor);
					clearPass.end();
				}
				continue;
			}

			if (hasSprites) {
				// Render sprites in level order
				const levels = Array.from(rpe.sprites.keys()).sort((a, b) => a - b);
				let depthCleared = false;  // Track if depth buffer has been cleared this frame

				// No level 0: nothing clears, the frame starts from the last one (trails), as on WebGL, alpha included: an
				// output with no level 0 owns its alpha. The slot being drawn into holds the frame from a whole ring ago,
				// so the last frame is copied into it first. (New textures are transparent black; the canvas is opaque.)
				const levelOn = (l) => !rpe.outputObject.isSpriteEnabled || rpe.outputObject.isSpriteEnabled(l);   // enableSprite / disableSprite
				if (!(levels.includes(0) && levelOn(0))) {
					const out = rpe.outputObject;
					const prev = out.textures[delayedIndex(out.pingPongs, out.depth, 1)], cur = out.getCurrentTexture();
					if (prev !== cur) commandEncoder.copyTextureToTexture({ texture: prev }, { texture: cur }, [cur.width, cur.height]);
				}

				for (let i = 0; i < levels.length; i++) {
					const level = levels[i];
					const spe = rpe.sprites.get(level);
					if (!levelOn(level)) continue;   // switched off: skipped, pipeline kept

					// Update animation buffers if this sprite is animated
					if (spe.animation) {
						const anim = spe.animation;
						const time = typeof anim.timeFunc === 'function' ? anim.timeFunc() : 0;

						// Support dynamic clip name (function or string)
						const clipName = typeof anim.clipName === 'function' ? anim.clipName() : anim.clipName;

						// Find clip and compute looped time
						const clip = anim.animations.find(a => a.name === clipName) || anim.animations[0];
						const loopedTime = clip ? (time % clip.duration) : time;

						// Compute skinning matrices
						const skinningMatrices = computeSkinningMatrices(
							anim.skeleton, anim.animations, clipName, loopedTime, anim.gltf,
							anim.normCenter, anim.normScale
						);

						if (skinningMatrices) {
							// Apply skinning to vertices
							const skinned = applySkinning(
								anim.originalVerts, anim.originalNormals,
								anim.joints, anim.weights, skinningMatrices
							);

							// Update position buffer with skinned vertices
							if (spe.vertexBuffer && skinned.vertices) {
								const skinnedFloat32 = new Float32Array(skinned.vertices);
								this.device.queue.writeBuffer(spe.vertexBuffer, 0, skinnedFloat32);
							}

							// Update normal buffer if present
							if (spe.normalBuffer && skinned.normals) {
								const skinnedNormals = new Float32Array(skinned.normals);
								this.device.queue.writeBuffer(spe.normalBuffer, 0, skinnedNormals);
							}
						}
					}

					// Level 0 clears; level 1+ loads previous frame (enables feedback/accumulation)
					const loadOp = (level === 0) ? "clear" : "load";

					const renderPassDescriptor = {
						label: `renderPass_c${chan}_s${level}`,
						colorAttachments: [{
							label: `attachment_c${chan}_s${level}`,
							view: rpe.outputObject.getCurrentTextureView(),
							clearValue: { r: 0.0, g: 0.0, b: 0.0, a: 1.0 },
							loadOp: loadOp,
							storeOp: "store",
						}],
					};

					// Add depth attachment for 3D geometry
					// Clear depth on first 3D sprite of the frame, regardless of level
					if (spe.has3D && this.depthTextureView) {
						const shouldClearDepth = !depthCleared;
						depthCleared = true;
						renderPassDescriptor.depthStencilAttachment = {
							view: this.depthTextureView,
							depthClearValue: 1.0,
							depthLoadOp: shouldClearDepth ? 'clear' : 'load',
							depthStoreOp: 'store'
						};
					}

					// Fill bind group for fragment uniforms
					let ubgData = this.fillSpriteBindGroup(spe);
					let ubg = this.device.createBindGroup(ubgData);

					// Update vertex uniforms if needed
					if (spe.vertexUniforms && spe.vertexUniforms.length > 0) {
						this.updateVertexUniforms(spe);
					}

					if (trace) console.timeStamp("spritepass");
					const passEncoder = commandEncoder.beginRenderPass(renderPassDescriptor);
					passEncoder.setPipeline(spe.pipeline);
					// Use per-sprite bind group (has sprite-specific spriteGrid)
					passEncoder.setBindGroup(0, spe.spriteBindGroup || this.sharedBindGroup);
					passEncoder.setBindGroup(1, ubg);

					// Set vertex bind group if we have vertex uniforms
					if (spe.vertexBindGroup) {
						passEncoder.setBindGroup(2, spe.vertexBindGroup);
					}

					// Set vertex buffer if custom geometry
					if (spe.hasCustomGeometry && spe.vertexBuffer) {
						// Slot indices must match the order in bufferLayouts array
						let slot = 0;
						passEncoder.setVertexBuffer(slot++, spe.vertexBuffer);
						// Set UV buffer if explicit UVs
						if (spe.hasExplicitUVs && spe.uvBuffer) {
							passEncoder.setVertexBuffer(slot++, spe.uvBuffer);
						}
						// Set faceId buffer if faceIds
						if (spe.hasFaceIds && spe.faceIdBuffer) {
							passEncoder.setVertexBuffer(slot++, spe.faceIdBuffer);
						}
						// Set normal buffer if normals
						if (spe.hasNormals && spe.normalBuffer) {
							passEncoder.setVertexBuffer(slot++, spe.normalBuffer);
						}
						// Set tangent buffer if tangents
						if (spe.hasTangents && spe.tangentBuffer) {
							passEncoder.setVertexBuffer(slot++, spe.tangentBuffer);
						}
						// Set color buffer if colors
						if (spe.hasColors && spe.colorBuffer) {
							passEncoder.setVertexBuffer(slot++, spe.colorBuffer);
						}
						// Set instance offset buffer if instancing
						if (spe.hasInstancing && spe.instanceOffsetBuffer) {
							passEncoder.setVertexBuffer(slot++, spe.instanceOffsetBuffer);
						}
						// Set instance rotation buffer if per-instance rotations
						if (spe.hasInstanceRotation && spe.instanceRotationBuffer) {
							passEncoder.setVertexBuffer(slot++, spe.instanceRotationBuffer);
						}
						// Set instance scale buffer if per-instance scales
						if (spe.hasInstanceScale && spe.instanceScaleBuffer) {
							passEncoder.setVertexBuffer(slot++, spe.instanceScaleBuffer);
						}
						// Set fragment buffers for explosion effect
						if (spe.hasFragments) {
							if (spe.fragmentCenterBuffer) {
								passEncoder.setVertexBuffer(slot++, spe.fragmentCenterBuffer);
							}
							if (spe.fragmentSeedBuffer) {
								passEncoder.setVertexBuffer(slot++, spe.fragmentSeedBuffer);
							}
							if (spe.fragmentDistanceBuffer) {
								passEncoder.setVertexBuffer(slot++, spe.fragmentDistanceBuffer);
							}
						}
						// Draw with instance count
						passEncoder.draw(spe.vertexCount, spe.instanceCount);
					} else {
						passEncoder.draw(6);
					}

					passEncoder.end();

					if (trace) console.timeStamp("sprite draw", "spritepass", undefined, "wgsl-hydra", "hydra", "tertiary");
				}
			} else {
				// Legacy single pipeline rendering
				const renderPassDescriptor = {
					label: "renderPassDescriptor",
					colorAttachments: [{
						label: "canvas textureView attachment " + chan,
						view: rpe.outputObject.getCurrentTextureView(),
						clearValue: { r: 1.0, g: 1.0, b: 1.0, a: 1.0 },
						loadOp: "clear",
						storeOp: "store",
					}],
				};

				const filling = this.fillBindGroup(chan);
				pause(); let ubgData = await filling; resume();
				let ubg = this.device.createBindGroup(ubgData);
				pause(); await null; resume();   // the yield there has always been here

				if (trace) console.timeStamp("pass");
				const passEncoder = commandEncoder.beginRenderPass(renderPassDescriptor);
				passEncoder.setPipeline(rpe.pipeline);
				passEncoder.setBindGroup(0, this.sharedBindGroup);
				passEncoder.setBindGroup(1, ubg);
				passEncoder.draw(6);
				passEncoder.end();

				if (trace) console.timeStamp("draw pass", "pass", undefined, "wgsl-hydra", "hydra", "tertiary");
			}
   } // end "chan" loop.
   // Do all the channels now.
    // outputs that asked to be measured (o0.measure()): one compute dispatch each, in this same submission;
    // the counts are read back without waiting. See src/lib/output-stats.js
    let statsPending = [];
    if (this.outputChannelObjects.some(o => o && o.stats && o.stats.enabled)) {
      if (!this._gpuStats) this._gpuStats = new GpuStats(this.device);
      statsPending = this._gpuStats.encode(commandEncoder, this.outputChannelObjects);
    }
    this.device.queue.submit([commandEncoder.finish()]);
    if (statsPending.length) this._gpuStats.read(statsPending);

    pause();
    const submitted = clock.now();
    if (this.waitForGpu !== false) await this.device.queue.onSubmittedWorkDone();
    // `gpu`: from the submit until the device had done everything submitted to it, this frame's work
    // and whatever other Hydras on the device had queued before it: how far behind the GPU is, not
    // this Hydra's share. null when the wait is switched off (waitForGpu = false).
    this.timing = { cpu, late, gpu: this.waitForGpu !== false ? clock.now() - submitted : null };
    if (this.onTiming) { try { this.onTiming(this.timing); } catch (e) { /* a host's count never stops a frame */ } }
    // createHydra({ present: false }): the outputs are drawn and nothing goes to the canvas (a Hydra whose
    // picture is only read by another, on a canvas nobody sees)
    if (this.presenting === false) return;
    if (this.presentFrom) {   // running unseen: the canvas has the other Hydra's output
      const tex = this.presentFrom.getFrame ? this.presentFrom.getFrame(1) : undefined;
      if (tex) await this.fboRenderer.refreshCanvas(tex);
      return;
    }

    if (this.showQuad) {
			await this.fboGridRenderer.refreshCanvases(
				this.outputChannelObjects.map(o => o.getCurrentTexture())
			);
    	}
    else {
    	await this.fboRenderer.refreshCanvas(this.outputChannelObjects[this.outChannel].getCurrentTexture());
		}
    //await this.device.queue.onSubmittedWorkDone();
		if (trace) console.timeStamp("animation", "animate", undefined, "wgsl-hydra", "hydra", "secondary");

	}

	generateUniformDeclarations(chan) {
		const rpe = this.renderPassInfo[chan];
		let uniInfo = rpe.uniformList;

		let bindGroupEntry = "";
		let i = 1;
		let ui = 0;

		rpe.channelUniforms = [];

		Object.keys(uniInfo).forEach(key => {
  			if (key === 'prevBuffer') return;
  			let uniEntry;
  			if (key.startsWith("tex")) {
  				// constructor(chan, index, name, valCallback)
  				uniEntry = new uniformTextureListEntry(chan, i, key, uniInfo[key]);
  				rpe.textureUniforms.push(uniEntry);
  				  			i += uniEntry.indexesUsed;
  			}
  			else {
  				uniEntry = new uniformValueListEntry(chan, ui, key, uniInfo[key], uniInfo);
  				rpe.valueUniforms.push(uniEntry);
  				ui++;
  			}
  			rpe.channelUniforms.push(uniEntry);

  		})

 		let ourUniforms = rpe.channelUniforms;
 		let ourValues = rpe.valueUniforms;
		rpe.hasValueUniforms = ourValues.length > 0;
		let bindings = "";
		let bgLayoutentries = [];
	if (rpe.hasValueUniforms) {
    	// Create the binding struct for the uniform f32 values.
    		let struct = `struct UF {
`;
    		for(let j = 0; j < ourValues.length; ++j) {
    			struct = struct + ourValues[j].getStructLineItem();
    		}
    		struct = struct + `};
    @group(1) @binding(0) var<uniform> uf : UF;
`;
    		rpe.structString = struct;
    		bindings = struct;
    		bgLayoutentries = [{
    			binding: 0,
    			visibility: GPUShaderStage.FRAGMENT, // Shader stages where this binding is used
    			buffer: { type: "uniform" } // Resource type
        }];
	} // We had value uniforms

		let ourTextureUniforms = rpe.textureUniforms;
		for(let j = 0; j < ourTextureUniforms.length; ++ j) { // textureUniforms
 			let aUnif = ourTextureUniforms[j];
 			let bgs = aUnif.bindGroupString()
 			bindings = bindings + bgs;
 			bgLayoutentries.push(...aUnif.getBindGroupLayoutEntries());
 		}

		rpe.bindGroupLayout = this.device.createBindGroupLayout({
			label: "bg layout " + chan,
  		entries: bgLayoutentries
  	});
		rpe.bindGroupHeader = bindings;
	}

// called once since we can reuse samplers between frames.
	createSamplerOrBuffersForChan(chan) {
		const rpe = this.renderPassInfo[chan];
		// First handle the struct with the non-texture stuff
		if (rpe.hasValueUniforms) {
    		//rpe.structDefs = makeShaderDataDefinitions(rpe.structString);
    		rpe.valueStructView = new Float32Array(rpe.valueUniforms.length);
    		rpe.valueStructBuffer = this.device.createBuffer({
      		size: rpe.valueStructView.byteLength,
      		usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    		});
		}
		// Now make samplers, etc.
		let ourUniforms = rpe.textureUniforms;
		for (let i = 0; i < ourUniforms.length; ++i)
				ourUniforms[i].createSamplerOrBuffers(this.device);
	
	}

	fillBindGroup(chan) {
		const rpe = this.renderPassInfo[chan];
		let allUniforms = rpe.channelUniforms;
		if (!allUniforms || allUniforms.length === 0) {
			return {label: "bg" + chan,
				layout: rpe.bindGroupLayout,
				entries: []
			};
		}

		let bga
		if (rpe.hasValueUniforms) {
			this.setAllValueUniformValues(chan, this.time);
			this.device.queue.writeBuffer(rpe.valueStructBuffer, 0, rpe.valueStructView);
			bga =[{binding: 0, resource: {buffer: rpe.valueStructBuffer}}];
		} else bga = [];

		let ourUniforms = rpe.textureUniforms;
		for (let i = 0; i < ourUniforms.length; ++i) {
			let aUniform = ourUniforms[i];
			bga.push(...aUniform.getBindGroupEntries(this, this.time));
		}
		let bgd = {
			label: "bg" + chan,
			layout: rpe.bindGroupLayout,
			entries: bga
		}
		return bgd;
 }


 	setAllValueUniformValues(chan, time) {
 		const rpe = this.renderPassInfo[chan];
 		let ourUniforms = rpe.valueUniforms;
 		for (let i = 0; i < ourUniforms.length; ++i) {
 			ourUniforms[i].setUniformValues(rpe, time, this.bpm);
 		}
 	}
}

// classes to represent uniforms. textures or f32 values.
class uniformTextureListEntry {
	constructor(chan, index, name, valCallback) {
		this.chan = chan;
		this.index = index;
		this.name = name;
		this.valCallback = valCallback;
		this.indexesUsed = 2;
	}

	indexesUsed() {
		return 2;
	}

	bindGroupString() {
				return `@group(1) @binding(${this.index}) var samp${this.name}: sampler;
 @group(1) @binding(${this.index + 1}) var ${this.name}:  texture_2d<f32>;
`;
		}

	getBindGroupLayoutEntries() {
				let samp =  {
				binding: this.index,
				visibility: GPUShaderStage.FRAGMENT,
					sampler: {
          	type: "filtering",
        	}
    		 };
    		 
    	 let text = {
       	binding: this.index + 1, // Binding index for texture.
     	  visibility: GPUShaderStage.FRAGMENT, // Shader stages where this binding is used
      	texture: {
          sampleType: "float",
          viewDimension: "2d",
          multisampled: false,
         },
    		}
				return [samp, text];
		}

	createSamplerOrBuffers(device) {
			this.sampler = device.createSampler({ magFilter: samplerFilter, minFilter: samplerFilter });
			return this.sampler;
	}
	
	getBindGroupEntries(renderer) {
		this.cbValue = this.valCallback();
		if (!this.cbValue) {
			this.cbValue = renderer.dummyTexture.createView();
		}
		return [
			{binding: this.index, resource: this.sampler},
			{binding: this.index+1, resource: this.cbValue}
		];
	}
}


class uniformValueListEntry {
	constructor(chan, index, name, valCallback) {
		this.chan = chan;
		this.index = index;
		this.name = name;
		this.valCallback = valCallback;
		this.indexesUsed = 0;
	}



	getBindGroupLayoutEntries() {
    return [{
			binding: this.index,
			visibility: GPUShaderStage.FRAGMENT, // Shader stages where this binding is used
			buffer: { type: "uniform" } // Resource type
    }]
	}


  getStructLineItem() {
		return `${this.name} : f32,
`;
  }


	// bpm is the synth's (the host sets wgslHydra.bpm each frame): arrays step by it, as on WebGL
	setUniformValues(rpe, time, bpm = 30) {
		let argsToCB = {time: time, bpm: bpm};
	  this.cbValue = this.valCallback(undefined, argsToCB);
	  if (!this.cbValue || this.cbValue === NaN) {
	  	this.cbValue = 0.0;
	   }
		rpe.valueStructView[this.index] = this.cbValue;
  }
}


export {wgslHydra}