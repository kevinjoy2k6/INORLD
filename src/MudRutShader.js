import * as THREE from 'three';

/**
 * Tyre deformation.
 *
 * HIGH / MEDIUM
 *   A moving window of the ground is stamped into a render target at 8 texels
 *   per metre, so a 0.4 m tread is a handful of texels wide and two separate
 *   tyre tracks can exist instead of dissolving into a 9 m smudge.
 *
 *   Geometry comes from a local patch of dense mesh that follows the truck
 *   (0.4 m spacing over 52 m): the coarse terrain hands the deformation over
 *   to it, and takes it back over a hand-off ring beyond its edge. That is
 *   what turns the dish and its lip into a real surface instead of shading on
 *   a 5 m triangle.
 *
 *   Every grounded tyre stamps a contact dish plus the soil lip pushed up
 *   around it, max-blended so ruts accumulate but never saturate, and every
 *   stamp also writes a persistent 0.25 m world grid. That grid is the source
 *   of truth: the map is repainted from it when the window scrolls, so a track
 *   is still there when you drive back, and the vehicle reads it per wheel so
 *   the tyres sit on the floor they cut instead of hovering over it. Width
 *   follows tyre pressure: a deflated tyre spreads its load and leaves a wider
 *   track than a hard one. Depth is capped per surface so coarse ground never
 *   folds into canyons.
 *
 * LOW
 *   No render target, no patch: quads are laid along each tyre's path, with
 *   per-surface width and tint plus a wider pale shoulder ribbon.
 */

const MAX_STAMP_DEPTH = 0.34;
// World metres per texel. The window is sized from this, so a bigger target
// covers more ground at the same detail rather than adding any.
const TEXELS_PER_METRE = 8;
// How high the pushed-up soil may stand, as a fraction of the groove depth.
const LIP_SCALE = 0.3;
// Footprint of one contact stamp, in metres. Wider than the 0.4 m tread so the
// soft shoulder shows, narrow enough that the two wheel paths stay two paths
// (the track is 1.72 m wide).
const STAMP_LENGTH = 1.5;
const STAMP_WIDTH_PER_TIRE = 2.6;
// How deep each surface may be pressed, and how high its shoulder may stand, in
// metres. This is the ceiling that keeps a coarse ground mesh from folding into
// canyons: saturated bog takes the deepest groove, rock barely scuffs.
const RUT_LIMITS = {
  mud: { depth: 0.28, berm: 0.09 },
  water: { depth: 0.24, berm: 0.07 },
  sand: { depth: 0.15, berm: 0.06 },
  snow: { depth: 0.15, berm: 0.05 },
  hardpack: { depth: 0.06, berm: 0.025 },
  grass: { depth: 0.06, berm: 0.025 },
  rock: { depth: 0.015, berm: 0.005 },
};
// Persistent world grid: 32 m tiles of 0.25 m cells, allocated only where soil
// was actually pressed. This is the single source of truth for the picture and
// for the handling, so a track is still there when you drive back to it.
const TILE_SIZE = 32;
const TILE_CELL = 0.25;
const TILE_RES = TILE_SIZE / TILE_CELL; // 128
const TILE_LIMIT = 256; // 16 MB of tile data
// Stamps follow the wheel's swept path, so creeping and cruising lay the same
// continuous track instead of a crater at one end and gaps at the other.
const SWEEP_STEP = 0.4; // metres between stamps along the path
const SWEEP_MIN = 0.06; // metres of travel before a stamp is worth drawing

function smoothstep(edge0, edge1, x) {
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function clamp01(value) {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}
// How much mud is carried onto hard ground, how fast it falls off.
const CARRY_FADE = 0.97;
const CARRY_STAMP_RATE = 18; // Hz, the rate CARRY_FADE is tuned against
// Local deformation patch.
const PATCH_SPACING = 0.4;
const PATCH_RADIUS = 26;
const PATCH_HANDOFF = 7; // metres beyond the edge where the coarse mesh resumes
const PATCH_RECENTER = 10;
const PATCH_LIFT = 0.002;
const TERRAIN_UV_SCALE = 7.5; // matches TerrainSystem's detail UVs

const QUAD_VERTEX = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;

const STAMP_VERTEX = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const STAMP_FRAGMENT = /* glsl */ `
  varying vec2 vUv;
  uniform vec4 uChannel;
  // Where the pushed-up soil is heaped, in stamp space: +y is behind the tyre,
  // +x is to its right.
  uniform vec2 uBerm;
  uniform float uSide;
  uniform float uLugs;
  void main() {
    vec2 p = vUv * 2.0 - 1.0;
    float r = length(p);
    // Tread blocks: alternating lug bars along the contact patch.
    float lug = 1.0 - uLugs * 0.3 * step(0.0, sin(p.y * 22.0));
    float dish = (1.0 - smoothstep(0.16, 0.92, r)) * lug;
    // Soil is not lost, it is pushed aside. The ring is skewed outward and
    // rearward: a tyre throws most of its soil off the outside shoulder and
    // out behind, not equally in every direction.
    vec2 lp = p - uBerm;
    float lr = length(lp);
    float lip = smoothstep(0.34, 0.6, lr) * (1.0 - smoothstep(0.74, 1.0, lr));
    lip *= mix(1.0, 1.35, smoothstep(0.0, 0.85, p.x * uSide));
    lip *= mix(0.45, 1.25, smoothstep(-0.75, 0.9, lp.y));
    if (dish <= 0.001 && lip <= 0.001) discard;
    gl_FragColor = vec4(uChannel.rgb * dish, uChannel.w * lip);
  }
`;

const COPY_FRAGMENT = /* glsl */ `
  varying vec2 vUv;
  uniform sampler2D uOld;
  uniform vec2 uShift;
  void main() {
    gl_FragColor = texture2D(uOld, vUv + uShift);
  }
`;

const TILE_FRAGMENT = /* glsl */ `
  varying vec2 vUv;
  uniform sampler2D uTile;
  void main() {
    gl_FragColor = texture2D(uTile, vUv);
  }
`;

class RibbonTrail {
  constructor(scene, { maxSegments = 220, color = 0x3b2a1c, width = 0.34, y = 0.045, opacity = 0.62 }) {
    this.maxSegments = maxSegments;
    this.width = width;
    this.lift = y;
    this.count = 0;
    this.cursor = 0;

    const positions = new Float32Array(maxSegments * 6 * 3);
    const colors = new Float32Array(maxSegments * 6 * 3);
    const indices = new Uint32Array(maxSegments * 6);
    for (let i = 0; i < maxSegments * 6; i += 1) indices[i] = i;

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3).setUsage(THREE.DynamicDrawUsage));
    geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3).setUsage(THREE.DynamicDrawUsage));
    geometry.setIndex(new THREE.BufferAttribute(indices, 1));
    geometry.setDrawRange(0, 0);
    geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e4);

    this.material = new THREE.MeshBasicMaterial({
      vertexColors: true,
      transparent: true,
      opacity,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -4,
      polygonOffsetUnits: -4,
      side: THREE.DoubleSide,
    });
    this.material.color.setHex(color);

    this.mesh = new THREE.Mesh(geometry, this.material);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 1;
    scene.add(this.mesh);

    this.geometry = geometry;
    this.last = new THREE.Vector3();
    this.hasLast = false;
  }

  push(x, y, z, dirX, dirZ, tint, width = this.width) {
    this.width = width;
    if (!this.hasLast) {
      this.last.set(x, y, z);
      this.hasLast = true;
      return;
    }

    const dx = x - this.last.x;
    const dz = z - this.last.z;
    const length = Math.hypot(dx, dz);
    if (length < 0.16) return;
    if (length > 3) {
      // Teleport / respawn: start a fresh trail rather than smearing a ribbon.
      this.last.set(x, y, z);
      return;
    }

    const nx = dirZ;
    const nz = -dirX;
    const half = this.width * 0.5;

    const ax = this.last.x + nx * half;
    const az = this.last.z + nz * half;
    const bx = this.last.x - nx * half;
    const bz = this.last.z - nz * half;
    const cx = x + nx * half;
    const cz = z + nz * half;
    const dxp = x - nx * half;
    const dzp = z - nz * half;

    const base = this.cursor * 6;
    const pos = this.geometry.attributes.position.array;
    const col = this.geometry.attributes.color.array;
    const y0 = this.last.y + this.lift;
    const y1 = y + this.lift;

    const quad = [
      [ax, y0, az], [bx, y0, bz], [cx, y1, cz],
      [bx, y0, bz], [dxp, y1, dzp], [cx, y1, cz],
    ];

    for (let i = 0; i < 6; i += 1) {
      const o = (base + i) * 3;
      pos[o] = quad[i][0];
      pos[o + 1] = quad[i][1];
      pos[o + 2] = quad[i][2];
      col[o] = tint.r;
      col[o + 1] = tint.g;
      col[o + 2] = tint.b;
    }

    this.cursor = (this.cursor + 1) % this.maxSegments;
    this.count = Math.min(this.count + 1, this.maxSegments);
    this.geometry.setDrawRange(0, this.count * 6);
    this.geometry.attributes.position.needsUpdate = true;
    this.geometry.attributes.color.needsUpdate = true;

    this.last.set(x, y, z);
  }

  clear() {
    this.count = 0;
    this.cursor = 0;
    this.hasLast = false;
    this.geometry.setDrawRange(0, 0);
  }
}

export class RutSystem {
  constructor({ renderer, scene, terrain, quality, groundMask = 1 }) {
    this.renderer = renderer;
    this.scene = scene;
    this.terrain = terrain;
    this.quality = quality;
    this.groundMask = groundMask;
    this.vehicle = null;

    this.mode = 'off';
    this.rtSize = 0;

    this.windowSize = 2048 / TEXELS_PER_METRE;
    this.origin = new THREE.Vector2(-this.windowSize * 0.5, -this.windowSize * 0.5);
    this._windowReady = false;

    this._tmpVec = new THREE.Vector3();
    this._tmpColor = new THREE.Color();
    this._white = new THREE.Color(0xffffff);

    this.ribbons = null;
    this.lipRibbons = null;
    this.stamps = null;
    this.rt = null;
    this.scratch = null;
    this.copyMaterial = null;
    this.fullScene = null;
    this.fullCamera = null;
    this.fullMesh = null;

    /* Co-op rut sharing: local stamps queue up here until NetworkManager
     * drains them, and teammates' stamps are re-stamped into our map. */
    this._outbox = [];
    this.remoteTrail = null;

    /* Persistent world grid: the one record of where the soil was pressed.
     * Handling samples it per wheel and the render target is repainted from
     * it, so leaving an area and coming back restores its ruts exactly. */
    this.tiles = new Map();
    this._tileClock = 0;
    this._cellRef = { tile: null, o: 0 };
    this._sample = { x: 0, z: 0, depth: 0, lip: 0, found: false };
    this.sampleRut = this.sampleRut.bind(this);

    /* Per-wheel bookkeeping for carry-out tracks and stamp throttling. */
    this._carried = new Float32Array(4);
    this._lastPos = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
    this._lastValid = [false, false, false, false];
    this._stampCursor = 0;

    /* Local high-resolution deformation patch. */
    this.patchMesh = null;
    this.patchGeometry = null;
    this.patchMaterial = null;
    this._patchAnchor = new THREE.Vector2(NaN, NaN);
    this._patchVerts = 0;
    this._patchSample = { height: 0, color: { r: 0, g: 0, b: 0 }, normal: { x: 0, y: 1, z: 0 } };

    this.uniforms = {
      uRutMap: { value: null },
      uRutOrigin: { value: new THREE.Vector2(this.origin.x, this.origin.y) },
      uRutSize: { value: this.windowSize },
      uRutDepth: { value: MAX_STAMP_DEPTH },
      uRutEnabled: { value: 0 },
      // One map texel in UV units; vertex displacement blurs with it so the
      // coarse mesh never turns a single sharp texel into a spike.
      uRutTexel: { value: 1 / 2048 },
      // How far the displaced soil is allowed to rise, as a fraction of the
      // rut depth. Small: a lip, not a berm.
      uRutLip: { value: LIP_SCALE },
      // The patch owns deformation near the truck; the coarse terrain takes it
      // back outside uRutPatchOuter.
      uRutPatchCenter: { value: new THREE.Vector2(0, 0) },
      uRutPatchRadius: { value: PATCH_RADIUS },
      uRutPatchOuter: { value: PATCH_RADIUS + PATCH_HANDOFF },
    };

    this._patchMaterial(terrain && terrain.material, false);
    this.setQuality(quality.settings);
  }

  /* ---------------- materials ---------------- */

  /**
   * Shared terrain shader: sinks the tread and raises the displaced soil from
   * the rut map. The same code drives the base terrain and the local patch;
   * RUT_PATCH tells the patch it owns the near field, while the base terrain
   * fades its own displacement in beyond the patch's hand-off ring.
   */
  _patchMaterial(material, isPatch) {
    if (!material) return;

    const previous = material.onBeforeCompile;
    material.onBeforeCompile = (shader, renderer) => {
      if (previous) previous(shader, renderer);

      shader.uniforms.uRutMap = this.uniforms.uRutMap;
      shader.uniforms.uRutOrigin = this.uniforms.uRutOrigin;
      shader.uniforms.uRutSize = this.uniforms.uRutSize;
      shader.uniforms.uRutDepth = this.uniforms.uRutDepth;
      shader.uniforms.uRutEnabled = this.uniforms.uRutEnabled;
      shader.uniforms.uRutTexel = this.uniforms.uRutTexel;
      shader.uniforms.uRutLip = this.uniforms.uRutLip;
      shader.uniforms.uRutPatchCenter = this.uniforms.uRutPatchCenter;
      shader.uniforms.uRutPatchRadius = this.uniforms.uRutPatchRadius;
      shader.uniforms.uRutPatchOuter = this.uniforms.uRutPatchOuter;

      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          `#include <common>
           varying vec3 vRutWorld;
           uniform sampler2D uRutMap;
           uniform vec2 uRutOrigin;
           uniform float uRutSize;
           uniform float uRutDepth;
           uniform float uRutEnabled;
           uniform float uRutTexel;
           uniform float uRutLip;
           uniform vec2 uRutPatchCenter;
           uniform float uRutPatchRadius;
           uniform float uRutPatchOuter;`,
        )
        .replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
           vec3 rutWorld = (modelMatrix * vec4(transformed, 1.0)).xyz;
           vRutWorld = rutWorld;
           vec2 rutUv = (rutWorld.xz - uRutOrigin) / uRutSize;
           rutUv.y = 1.0 - rutUv.y;
           // A vertex sits on a coarse triangle, so one sharp texel under it is
           // a spike in the mesh. Blur the displacement with a five-tap cross:
           // a couple of texels on the dense patch, a wider metre-scale kernel
           // on the coarse terrain, and let the fragment shader keep the crisp
           // tread edges.
           #ifdef RUT_PATCH
             float rutBlur = uRutTexel * 2.0;
           #else
             float rutBlur = uRutTexel * 8.0;
           #endif
           vec4 rutSample = texture2D(uRutMap, rutUv) * 0.4
             + texture2D(uRutMap, rutUv + vec2(rutBlur, 0.0)) * 0.15
             + texture2D(uRutMap, rutUv - vec2(rutBlur, 0.0)) * 0.15
             + texture2D(uRutMap, rutUv + vec2(0.0, rutBlur)) * 0.15
             + texture2D(uRutMap, rutUv - vec2(0.0, rutBlur)) * 0.15;
           // The window is square, so fade over its last few metres rather than
           // cutting the ground off at the boundary.
           float rutEdge = min(min(rutUv.x, 1.0 - rutUv.x),
                               min(rutUv.y, 1.0 - rutUv.y)) * uRutSize;
           float rutMask = smoothstep(0.0, 4.0, rutEdge);
           // The far coarse mesh carries only a shallow read of the track; the
           // dense patch owns the real depth around the truck.
           #ifdef RUT_PATCH
             float rutAmp = 1.0;
           #else
             float rutAmp = 0.45;
           #endif
           // Soft deformation: the tread sinks, the displaced soil beside it
           // rises, and both fade out with the same smooth mask.
           float rutSink = rutSample.r * uRutDepth * rutMask * uRutEnabled * rutAmp;
           float rutRise = rutSample.a * uRutDepth * uRutLip * rutMask * uRutEnabled * rutAmp;
           float rutPatchDist = max(abs(rutWorld.x - uRutPatchCenter.x),
                                    abs(rutWorld.z - uRutPatchCenter.y));
           #ifdef RUT_PATCH
             // The patch fades its own displacement out at its edge so the
             // coarse mesh can take over without a step.
             float rutOwns = uRutPatchRadius > 0.0
               ? 1.0 - smoothstep(uRutPatchRadius * 0.86, uRutPatchRadius, rutPatchDist)
               : 1.0;
           #else
             // The coarse terrain gives the near field away entirely, then
             // picks the deformation back up over the hand-off ring.
             float rutOwns = uRutPatchRadius > 0.0
               ? smoothstep(uRutPatchRadius, uRutPatchOuter, rutPatchDist)
               : 1.0;
           #endif
           transformed.y += (rutRise - rutSink) * rutOwns;`,
        );

      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          `#include <common>
           varying vec3 vRutWorld;
           uniform sampler2D uRutMap;
           uniform vec2 uRutOrigin;
           uniform float uRutSize;
           uniform float uRutEnabled;
           uniform float uRutLip;`,
        )
        .replace(
          '#include <color_fragment>',
          `#include <color_fragment>
           if (uRutEnabled > 0.5) {
             vec2 rutUvF = (vRutWorld.xz - uRutOrigin) / uRutSize;
             rutUvF.y = 1.0 - rutUvF.y;
             vec4 rut = texture2D(uRutMap, rutUvF);
             // The packed floor goes dark; the freshly turned lip is lighter,
             // drier soil heaped beside the tread. Snow fills the same red
             // channel with its sinkage, so the darkening is gated on the snow
             // flag (blue) or it would blacken a compacted white track.
             float packDark = clamp(rut.r * 3.4, 0.0, 1.0) * (1.0 - rut.b);
             diffuseColor.rgb *= mix(vec3(1.0), vec3(0.24, 0.2, 0.16), packDark);
             diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * 1.16 + 0.03, clamp(rut.a * 2.2, 0.0, 1.0));
             // Snow is compacted rather than darkened.
             diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * 1.08 + 0.03, rut.b);
           }`,
        )
        .replace(
          '#include <normal_fragment_maps>',
          `#include <normal_fragment_maps>
           if (uRutEnabled > 0.5) {
             vec2 rutUvN = (vRutWorld.xz - uRutOrigin) / uRutSize;
             rutUvN.y = 1.0 - rutUvN.y;
             // One texel at 8 px/m, so the normal follows the dish and lip at
             // the scale they actually exist at.
             float rutE = 0.00016;
             vec4 l = texture2D(uRutMap, rutUvN - vec2(rutE, 0.0));
             vec4 rgt = texture2D(uRutMap, rutUvN + vec2(rutE, 0.0));
             vec4 d = texture2D(uRutMap, rutUvN - vec2(0.0, rutE));
             vec4 u = texture2D(uRutMap, rutUvN + vec2(0.0, rutE));
             float hL = l.a * uRutLip - l.r;
             float hR = rgt.a * uRutLip - rgt.r;
             float hD = d.a * uRutLip - d.r;
             float hU = u.a * uRutLip - u.r;
             float hx = hR - hL;
             float hz = hU - hD;
             float rutH = max(max(rgt.r, l.r), max(u.a, d.a) * 0.6);
             vec3 tilted = normalize(vec3(-hx * 1.1, 1.0, -hz * 1.1));
             vec3 tiltedView = normalize((viewMatrix * vec4(tilted, 0.0)).xyz);
             normal = normalize(mix(normal, tiltedView, clamp(rutH * 0.55, 0.0, 0.45)));
           }`,
        )
        .replace(
          '#include <roughnessmap_fragment>',
          `#include <roughnessmap_fragment>
           if (uRutEnabled > 0.5) {
             // Only worked soil and mud hold water; compacted snow stays dry.
             vec2 rutUvR = (vRutWorld.xz - uRutOrigin) / uRutSize;
             rutUvR.y = 1.0 - rutUvR.y;
             vec4 rutR = texture2D(uRutMap, rutUvR);
             float wetRut = rutR.r * (1.0 - rutR.b);
             roughnessFactor = mix(roughnessFactor, 0.42, clamp(wetRut * 2.2, 0.0, 0.55));
           }`,
        );
    };

    if (isPatch) material.customProgramCacheKey = () => 'rut-patch';
    material.needsUpdate = true;
  }

  /* ---------------- quality ---------------- */

  setQuality(settings) {
    if (settings.enableGpuMudRuts) this._useMap(settings.id === 'HIGH' ? 2048 : 1024);
    else this._useRibbons();
  }

  /**
   * Phase 8: explicit deformation mode hot swap.
   *   'GPU_1024' / 'GPU_512' -> render-target stamp map + local patch
   *   'DECALS'               -> cheap ribbon decals
   *   'MATH_ONLY'            -> no visual ruts at all (physics only)
   */
  setDeformMode(mode) {
    this.deformMode = mode;
    if (mode === 'MATH_ONLY') {
      if (this.rt) this._disposeRenderTarget();
      this._showRibbons(false);
      this._showPatch(false);
      this.mode = 'off';
      this.uniforms.uRutEnabled.value = 0;
      return;
    }
    if (mode === 'DECALS') {
      this._useRibbons();
      return;
    }
    this._useMap(mode === 'GPU_512' ? 1024 : 2048);
  }

  _useMap(size) {
    this._showRibbons(false);
    if (!this.rt || this.rtSize !== size) {
      if (this.rt) this._disposeRenderTarget();
      this._createRenderTarget(size);
    }
    this.mode = 'map';
    this.uniforms.uRutEnabled.value = 1;
    this._showPatch(true);
  }

  _useRibbons() {
    if (this.rt) this._disposeRenderTarget();
    if (!this.ribbons) this._createRibbons();
    this._showRibbons(true);
    this.mode = 'ribbon';
    this.uniforms.uRutEnabled.value = 0;
    this._showPatch(false);
  }

  _showRibbons(on) {
    if (this.ribbons) this.ribbons.forEach((trail) => { trail.mesh.visible = on; });
    if (this.lipRibbons) this.lipRibbons.forEach((trail) => { trail.mesh.visible = on; });
  }

  _showPatch(on) {
    if (on && !this.patchMesh) this._createPatch();
    if (this.patchMesh) this.patchMesh.visible = !!on;
    // Without a patch the coarse mesh must keep its deformation everywhere.
    const radius = this.patchMesh ? PATCH_RADIUS : 0;
    this.uniforms.uRutPatchRadius.value = radius;
    this.uniforms.uRutPatchOuter.value = radius ? radius + PATCH_HANDOFF : 0;
  }

  attachVehicle(vehicle) {
    this.vehicle = vehicle;
    vehicle.rutTrail = this;
    // The vehicle asks the grid for the ground under each tyre every tick.
    vehicle.rutSampler = (x, z, out) => this.sampleRut(x, z, out);
  }

  /* ---------------- local deformation patch ---------------- */

  _createPatch() {
    const terrain = this.terrain;
    const base = terrain && terrain.material;
    if (!base || !terrain.sampleMesh) return;

    const cells = Math.round((PATCH_RADIUS * 2) / PATCH_SPACING);
    const verts = cells + 1;
    const count = verts * verts;

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(count * 3), 3).setUsage(THREE.DynamicDrawUsage));
    geometry.setAttribute('color', new THREE.BufferAttribute(new Float32Array(count * 3), 3).setUsage(THREE.DynamicDrawUsage));
    geometry.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(count * 2), 2).setUsage(THREE.DynamicDrawUsage));
    geometry.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(count * 3), 3).setUsage(THREE.DynamicDrawUsage));

    const indices = new Uint32Array(cells * cells * 6);
    let cursor = 0;
    for (let j = 0; j < cells; j += 1) {
      for (let i = 0; i < cells; i += 1) {
        const a = i * verts + j;
        const b = (i + 1) * verts + j;
        const c = (i + 1) * verts + (j + 1);
        const d = i * verts + (j + 1);
        indices[cursor] = a;
        indices[cursor + 1] = d;
        indices[cursor + 2] = b;
        indices[cursor + 3] = b;
        indices[cursor + 4] = d;
        indices[cursor + 5] = c;
        cursor += 6;
      }
    }
    geometry.setIndex(new THREE.BufferAttribute(indices, 1));
    geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), PATCH_RADIUS * 1.5);

    // Clone the terrain material so every surface property the rest of the game
    // tunes on it (colour, roughness, envMapIntensity) is inherited, then swap
    // its deformation branch for the patch one. Polygon offset keeps the two
    // from fighting for the depth buffer.
    const material = base.clone();
    material.name = 'RutPatchMaterial';
    material.onBeforeCompile = null;
    material.defines = { RUT_PATCH: 1 };
    material.polygonOffset = true;
    material.polygonOffsetFactor = -1;
    material.polygonOffsetUnits = -2;
    this._patchMaterial(material, true);

    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = 'RutPatch';
    mesh.receiveShadow = true;
    mesh.visible = false;
    mesh.frustumCulled = true;
    this.scene.add(mesh);

    this.patchMesh = mesh;
    this.patchGeometry = geometry;
    this.patchMaterial = material;
    this._patchVerts = verts;
    this._patchAnchor.set(NaN, NaN);
  }

  _updatePatch(x, z) {
    if (!this.patchMesh) this._createPatch();
    if (!this.patchMesh) return;
    // Wetness lives in the terrain material's colour and roughness.
    const source = this.terrain && this.terrain.material;
    const material = this.patchMaterial;
    if (source && material) {
      material.color.copy(source.color);
      material.roughness = source.roughness;
      material.metalness = source.metalness;
      material.envMapIntensity = source.envMapIntensity;
    }
    const dx = x - this._patchAnchor.x;
    const dz = z - this._patchAnchor.y;
    const limit = PATCH_RECENTER * PATCH_RECENTER;
    if (dx * dx + dz * dz < limit) return;
    this._rebuildPatch(x, z);
  }

  _rebuildPatch(x, z) {
    const spacing = PATCH_SPACING;
    const half = PATCH_RADIUS;
    const verts = this._patchVerts;
    const geometry = this.patchGeometry;
    const pos = geometry.attributes.position.array;
    const col = geometry.attributes.color.array;
    const uv = geometry.attributes.uv.array;
    const nor = geometry.attributes.normal.array;
    const sample = this._patchSample;

    // Snap the patch to the world grid so its vertices stay put relative to the
    // ground between rebuilds.
    const cx = Math.round(x / spacing) * spacing;
    const cz = Math.round(z / spacing) * spacing;

    let w = 0;
    for (let i = 0; i < verts; i += 1) {
      const wx = cx - half + i * spacing;
      for (let j = 0; j < verts; j += 1) {
        const wz = cz - half + j * spacing;
        this.terrain.sampleMesh(wx, wz, sample);
        const o = w * 3;
        pos[o] = wx - cx;
        pos[o + 1] = sample.height;
        pos[o + 2] = wz - cz;
        col[o] = sample.color.r;
        col[o + 1] = sample.color.g;
        col[o + 2] = sample.color.b;
        uv[w * 2] = wx / TERRAIN_UV_SCALE;
        uv[w * 2 + 1] = wz / TERRAIN_UV_SCALE;
        nor[o] = sample.normal.x;
        nor[o + 1] = sample.normal.y;
        nor[o + 2] = sample.normal.z;
        w += 1;
      }
    }

    geometry.attributes.position.needsUpdate = true;
    geometry.attributes.color.needsUpdate = true;
    geometry.attributes.uv.needsUpdate = true;
    geometry.attributes.normal.needsUpdate = true;
    geometry.computeBoundingSphere();

    this.patchMesh.position.set(cx, PATCH_LIFT, cz);
    this.patchMesh.updateMatrix();
    this.patchMesh.updateMatrixWorld(true);
    this._patchAnchor.set(cx, cz);
    this.uniforms.uRutPatchCenter.value.set(cx, cz);
  }

  /* ---------------- render target ---------------- */

  _createRenderTarget(size) {
    this.rtSize = size;
    this.windowSize = size / TEXELS_PER_METRE;
    this.uniforms.uRutSize.value = this.windowSize;
    this._windowReady = false;
    this._carried.fill(0);

    const options = {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      wrapS: THREE.ClampToEdgeWrapping,
      wrapT: THREE.ClampToEdgeWrapping,
      depthBuffer: false,
      stencilBuffer: false,
      format: THREE.RGBAFormat,
      type: THREE.UnsignedByteType,
    };
    this.rt = new THREE.WebGLRenderTarget(size, size, options);
    this.rt.texture.colorSpace = THREE.NoColorSpace;
    // Second target: the window scroll copies the old map across once, then
    // the two are swapped. Never touched on a normal frame.
    this.scratch = new THREE.WebGLRenderTarget(size, size, options);
    this.scratch.texture.colorSpace = THREE.NoColorSpace;

    this.stampScene = new THREE.Scene();
    this.stampCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 600);
    this.stampCamera.up.set(0, 0, -1);

    const geometry = new THREE.PlaneGeometry(1, 1);
    this.stamps = [0, 1, 2, 3].map(() => {
      const material = new THREE.ShaderMaterial({
        vertexShader: STAMP_VERTEX,
        fragmentShader: STAMP_FRAGMENT,
        uniforms: {
          uChannel: { value: new THREE.Vector4(0, 0, 0, 0) },
          uBerm: { value: new THREE.Vector2(0, 0.2) },
          uSide: { value: 1 },
          uLugs: { value: 0 },
        },
        transparent: true,
        depthTest: false,
        depthWrite: false,
        blending: THREE.CustomBlending,
        blendEquation: THREE.MaxEquation,
        blendSrc: THREE.OneFactor,
        blendDst: THREE.OneFactor,
        blendEquationAlpha: THREE.MaxEquation,
        blendSrcAlpha: THREE.OneFactor,
        blendDstAlpha: THREE.OneFactor,
      });
      const mesh = new THREE.Mesh(geometry, material);
      mesh.rotation.order = 'YXZ';
      mesh.rotation.x = -Math.PI / 2;
      mesh.frustumCulled = false;
      this.stampScene.add(mesh);
      return mesh;
    });

    // Full-target passes: window scroll (copy) and slow track decay.
    this.fullScene = new THREE.Scene();
    this.fullCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.copyMaterial = new THREE.ShaderMaterial({
      vertexShader: QUAD_VERTEX,
      fragmentShader: COPY_FRAGMENT,
      uniforms: {
        uOld: { value: null },
        uShift: { value: new THREE.Vector2() },
      },
      depthTest: false,
      depthWrite: false,
      transparent: false,
    });
    this.fullMesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.copyMaterial);
    this.fullMesh.frustumCulled = false;
    this.fullScene.add(this.fullMesh);

    this._createRepaint();
    this.uniforms.uRutTexel.value = 1 / size;
    this._clearRenderTarget();
    this.uniforms.uRutMap.value = this.rt.texture;
    this._updateStampCamera();
  }

  _clearRenderTarget() {
    const renderer = this.renderer;
    const previousTarget = renderer.getRenderTarget();
    const previousColor = new THREE.Color();
    renderer.getClearColor(previousColor);
    const previousAlpha = renderer.getClearAlpha();
    const previousAutoClear = renderer.autoClear;

    renderer.setRenderTarget(this.rt);
    renderer.setClearColor(0x000000, 0);
    renderer.clear(true, false, false);

    renderer.setClearColor(previousColor, previousAlpha);
    renderer.autoClear = previousAutoClear;
    renderer.setRenderTarget(previousTarget);
  }

  _disposeRenderTarget() {
    if (this.rt) this.rt.dispose();
    if (this.scratch) this.scratch.dispose();
    if (this.stamps) {
      for (const stamp of this.stamps) stamp.material.dispose();
      this.stamps[0].geometry.dispose();
    }
    if (this.copyMaterial) this.copyMaterial.dispose();
    if (this.fullMesh) this.fullMesh.geometry.dispose();
    if (this.tileMesh) {
      this.tileMesh.geometry.dispose();
      this.tileMaterial.dispose();
      this.tileTexture.dispose();
      this.tileMesh = null;
      this.tileMaterial = null;
      this.tileTexture = null;
      this.repaintScene = null;
    }
    this.rt = null;
    this.scratch = null;
    this.stamps = null;
    this.copyMaterial = null;
    this.fullMesh = null;
    this.uniforms.uRutMap.value = null;
    this._windowReady = false;
  }

  /** Point the stamp camera at the window currently mapped onto the target. */
  _updateStampCamera() {
    const half = this.windowSize * 0.5;
    const cam = this.stampCamera;
    cam.left = -half;
    cam.right = half;
    cam.top = half;
    cam.bottom = -half;
    cam.updateProjectionMatrix();
    const cx = this.origin.x + half;
    const cz = this.origin.y + half;
    cam.up.set(0, 0, -1);
    cam.position.set(cx, 260, cz);
    cam.lookAt(cx, 0, cz);
    cam.updateMatrixWorld(true);
    this.uniforms.uRutOrigin.value.set(this.origin.x, this.origin.y);
  }

  /* ---------------- rolling window ---------------- */

  /**
   * Keep the high-resolution window around the truck. Re-centring happens when
   * the truck leaves the middle third, and only then does the map get copied.
   */
  _followWindow(vehicle) {
    if (!this.rt || !this.stampCamera) return;
    const size = this.windowSize;
    const half = size * 0.5;
    const x = vehicle.group.position.x;
    const z = vehicle.group.position.z;

    if (!this._windowReady) {
      this._snapWindow(x, z);
      return;
    }

    const cx = this.origin.x + half;
    const cz = this.origin.y + half;
    const limit = size * 0.3;
    if (Math.abs(x - cx) < limit && Math.abs(z - cz) < limit) return;
    this._snapWindow(x, z);
  }

  _snapWindow(x, z) {
    const size = this.windowSize;
    const half = size * 0.5;
    const texel = size / Math.max(1, this.rtSize);
    // Snap to whole texels so the copy is a pure translation and costs no blur.
    const nx = Math.round((x - half) / texel) * texel;
    const nz = Math.round((z - half) / texel) * texel;

    const first = !this._windowReady;
    const dx = nx - this.origin.x;
    const dz = nz - this.origin.y;
    const teleport = Math.abs(dx) > size * 0.9 || Math.abs(dz) > size * 0.9;

    if (!first && !teleport && Math.abs(dx) < 1e-6 && Math.abs(dz) < 1e-6) return;

    if (!first && !teleport) this._shiftWindow(dx, dz);

    this.origin.set(nx, nz);
    this._windowReady = true;
    this._updateStampCamera();
    if (first || teleport) this._clearRenderTarget();
    // The map is a view of the world grid, not the record: repaint every tile
    // in range so ruts return exactly as deep as they were left.
    this._paintTiles();
  }

  _shiftWindow(dx, dz) {
    if (!this.scratch || !this.copyMaterial) {
      this._clearRenderTarget();
      return;
    }
    const renderer = this.renderer;
    const previousTarget = renderer.getRenderTarget();
    const previousAutoClear = renderer.autoClear;
    const previousScissor = renderer.getScissorTest();

    const material = this.copyMaterial;
    material.uniforms.uOld.value = this.rt.texture;
    // The ground that was at old UV is now at (oldUV - shift); read the old map
    // at the destination UV plus the same shift, with V flipped like the map.
    material.uniforms.uShift.value.set(dx / this.windowSize, -dz / this.windowSize);
    this.fullMesh.material = material;

    renderer.setScissorTest(false);
    renderer.autoClear = false;
    renderer.setRenderTarget(this.scratch);
    renderer.render(this.fullScene, this.fullCamera);
    renderer.setRenderTarget(previousTarget);
    renderer.autoClear = previousAutoClear;
    renderer.setScissorTest(previousScissor);

    const previous = this.rt;
    this.rt = this.scratch;
    this.scratch = previous;
    this.uniforms.uRutMap.value = this.rt.texture;
  }

  /* ---------------- world grid -> map ---------------- */

  /**
   * One reusable RGBA tile texture and a world-space quad to blit it with.
   * Repainting is a handful of draws on the rare frames the window scrolls,
   * never a per-frame cost.
   */
  _createRepaint() {
    if (this.tileMesh) return;
    this.tileTexture = new THREE.DataTexture(
      new Uint8Array(TILE_RES * TILE_RES * 4),
      TILE_RES,
      TILE_RES,
      THREE.RGBAFormat,
    );
    this.tileTexture.minFilter = THREE.LinearFilter;
    this.tileTexture.magFilter = THREE.LinearFilter;
    this.tileTexture.colorSpace = THREE.NoColorSpace;
    this.tileTexture.needsUpdate = true;

    this.tileMaterial = new THREE.ShaderMaterial({
      vertexShader: STAMP_VERTEX,
      fragmentShader: TILE_FRAGMENT,
      uniforms: { uTile: { value: this.tileTexture } },
      transparent: true,
      depthTest: false,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendEquation: THREE.MaxEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneFactor,
      blendEquationAlpha: THREE.MaxEquation,
      blendSrcAlpha: THREE.OneFactor,
      blendDstAlpha: THREE.OneFactor,
    });

    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(TILE_SIZE, TILE_SIZE), this.tileMaterial);
    mesh.rotation.x = -Math.PI / 2;
    mesh.visible = false;
    mesh.frustumCulled = false;
    this.tileMesh = mesh;
    this.repaintScene = new THREE.Scene();
    this.repaintScene.add(mesh);
  }

  /** Blit every grid tile that overlaps the current window back into the map. */
  _paintTiles() {
    if (!this.rt || !this.tileMesh || this.tiles.size === 0) return;

    const renderer = this.renderer;
    const previousTarget = renderer.getRenderTarget();
    const previousAutoClear = renderer.autoClear;
    const previousScissor = renderer.getScissorTest();

    renderer.setRenderTarget(this.rt);
    renderer.autoClear = false;
    renderer.setScissorTest(true);
    this.tileMesh.visible = true;

    const firstX = Math.floor(this.origin.x / TILE_SIZE);
    const lastX = Math.floor((this.origin.x + this.windowSize - 1e-6) / TILE_SIZE);
    const firstZ = Math.floor(this.origin.y / TILE_SIZE);
    const lastZ = Math.floor((this.origin.y + this.windowSize - 1e-6) / TILE_SIZE);

    for (let tz = firstZ; tz <= lastZ; tz += 1) {
      for (let tx = firstX; tx <= lastX; tx += 1) {
        const tile = this.tiles.get(this._tileKey(tx, tz));
        if (!tile) continue;
        this._paintTile(tile);
      }
    }

    this.tileMesh.visible = false;
    renderer.setScissorTest(previousScissor);
    renderer.autoClear = previousAutoClear;
    renderer.setRenderTarget(previousTarget);
    this.uniforms.uRutMap.value = this.rt.texture;
  }

  _paintTile(tile) {
    this.tileTexture.image.data.set(tile.data);
    this.tileTexture.needsUpdate = true;
    const cx = (tile.cx + 0.5) * TILE_SIZE;
    const cz = (tile.cz + 0.5) * TILE_SIZE;
    this.tileMesh.position.set(cx, 0.05, cz);
    this.tileMesh.updateMatrixWorld(true);
    this._scissorWorld(cx, cz, TILE_SIZE * 0.5 + 0.5);
    this.renderer.render(this.repaintScene, this.stampCamera);
  }

  /* ---------------- ribbon fallback ---------------- */

  _createRibbons() {
    this.ribbons = [0, 1, 2, 3].map(() => new RibbonTrail(this.scene, { maxSegments: 240 }));
    // A wider, paler strip underneath stands in for the pushed-up shoulder:
    // LOW has no deformation, but it should at least read as the same surface.
    this.lipRibbons = [0, 1, 2, 3].map(() => new RibbonTrail(this.scene, {
      maxSegments: 240,
      y: 0.04,
      opacity: 0.3,
    }));
  }

  /* ---------------- per-frame ---------------- */

  /** Ground contact point for a wheel, backed out of the sinkage offset. */
  _contactGround(vehicle, index, out) {
    const contact = vehicle.contactPoint[index];
    const normal = vehicle.contactNormal[index];
    const sink = vehicle.sink[index];
    out.set(
      contact.x + normal.x * sink,
      contact.y + normal.y * sink,
      contact.z + normal.z * sink,
    );
    return out;
  }

  update(dt) {
    const vehicle = this.vehicle;
    if (!vehicle || !vehicle.body) return;

    if (this.mode === 'map') this._updateMap(dt, vehicle);
    else if (this.mode === 'ribbon') this._updateRibbons(dt, vehicle);
  }

  _updateMap(dt, vehicle) {
    if (!this.rt || !this.stamps) return;

    const position = vehicle.group.position;
    this._followWindow(vehicle);
    this._updatePatch(position.x, position.z);

    /* ---- carry-out tracks: mud leaves the pit on the tyres ---- */
    const carryStep = Math.min(dt, 0.1) * CARRY_STAMP_RATE;
    for (let i = 0; i < 4; i += 1) {
      const key = vehicle.wheelSurface[i] ? vehicle.wheelSurface[i].key : 'hardpack';
      if (vehicle.grounded[i] && (key === 'mud' || key === 'sand')) {
        this._carried[i] = Math.min(1, this._carried[i] + dt * 10);
      } else if (this._carried[i] > 0) {
        this._carried[i] *= Math.pow(CARRY_FADE, carryStep);
      }
    }

    const quaternion = vehicle.group.quaternion;
    const forward = this._tmpVec.set(0, 0, 1).applyQuaternion(quaternion);
    const yaw = Math.atan2(forward.x, forward.z);
    const ground = new THREE.Vector3();

    const renderer = this.renderer;
    const previousTarget = renderer.getRenderTarget();
    const previousAutoClear = renderer.autoClear;
    const previousScissorTest = renderer.getScissorTest();

    renderer.setRenderTarget(this.rt);
    renderer.autoClear = false;
    renderer.setScissorTest(true);

    let stamped = false;

    for (let i = 0; i < 4; i += 1) {
      const sink = vehicle.sink[i];
      const carried = this._carried[i];
      if (!vehicle.grounded[i] || (sink < 0.004 && carried < 0.06)) {
        this._lastValid[i] = false;
        continue;
      }

      const surface = vehicle.wheelSurface[i];
      const key = surface ? surface.key : 'hardpack';
      let channel = this._channelFor(key, sink);
      if (channel === null && carried > 0.06) {
        // A few metres of pale, drier mud tracked out of the pit and onto the
        // hardpack — the detail that makes the ground the source of the mess.
        channel = this._channel.set(carried * 0.45, 0.5, 0, carried * 0.12);
      }
      if (channel === null) continue;

      this._contactGround(vehicle, i, ground);
      const last = this._lastPos[i];
      if (!this._lastValid[i]) {
        last.copy(ground);
        this._lastValid[i] = true;
        continue;
      }

      const travel = Math.hypot(ground.x - last.x, ground.z - last.z);
      if (travel > 2.5) {
        // Respawn or teleport: start a fresh path instead of smearing one.
        last.copy(ground);
        continue;
      }
      if (travel < SWEEP_MIN) continue;

      // Sweep the ground the tyre actually covered since the last frame. Time
      // no longer decides how much is stamped, so 1 km/h and 60 km/h lay the
      // same continuous track and standing still cannot dig a crater.
      const width = this._stampWidth(key, vehicle.tireWidth, vehicle.deflation);
      const side = i % 2 === 0 ? -1 : 1;
      const steps = Math.min(8, Math.max(1, Math.ceil(travel / SWEEP_STEP)));
      for (let s = 1; s <= steps; s += 1) {
        const t = s / steps;
        this._stampAt(
          last.x + (ground.x - last.x) * t,
          ground.y + 0.02,
          last.z + (ground.z - last.z) * t,
          yaw,
          width,
          channel,
          side,
          key,
        );
      }
      this._recordStamp(ground, sink, yaw, key);
      last.copy(ground);
      stamped = true;
    }

    renderer.setScissorTest(previousScissorTest);
    renderer.autoClear = previousAutoClear;
    renderer.setRenderTarget(previousTarget);

    if (stamped) this.uniforms.uRutMap.value = this.rt.texture;
  }

  /** Draw one stamp into the map and feed the CPU grid under it. */
  _stampAt(x, y, z, yaw, width, channel, side, key) {
    this._stampCursor = (this._stampCursor + 1) % 4;
    const stamp = this.stamps[this._stampCursor];
    stamp.position.set(x, y, z);
    stamp.rotation.y = yaw;
    stamp.scale.set(width, STAMP_LENGTH, 1);
    stamp.material.uniforms.uChannel.value.copy(channel);
    // Displaced soil is heaped off the outside of the track and thrown
    // backwards rather than moulded into a symmetric ring.
    stamp.material.uniforms.uBerm.value.set(0.11 * side, 0.2);
    stamp.material.uniforms.uSide.value = side;
    stamp.material.uniforms.uLugs.value = key === 'mud' ? 1 : key === 'sand' ? 0.7 : key === 'snow' ? 0.45 : 0;

    this._scissorWorld(x, z, 0.5 * Math.max(width, STAMP_LENGTH) + 0.35);
    this.renderer.render(this.stampScene, this.stampCamera);
    // uChannel is a Vector4: x = dish depth, w = lip.
    this._stampTiles(x, z, yaw, width, channel, side, key);
  }

  _stampWidth(key, tireWidth, deflation = 0) {
    // A soft tyre lays a wider footprint, so its track is wider and the soil is
    // pushed further out; a hard tyre cuts a narrower, deeper groove.
    const base = Math.max(0.9, (tireWidth || 0.4) * STAMP_WIDTH_PER_TIRE) * (1 + 0.18 * deflation);
    if (key === 'sand') return base * 1.15;
    if (key === 'snow') return base * 1.05;
    return base;
  }

  _channelFor(key, sink) {
    // Linear, so a groove is as deep as the wheel actually sank (mud and water
    // at face value, sand and snow compacting back a little) up to the surface's
    // own ceiling. The tyre then sits on the floor it drew instead of the
    // shader inventing its own depth.
    const limit = RUT_LIMITS[key] || RUT_LIMITS.hardpack;
    const depth = Math.min(limit.depth / MAX_STAMP_DEPTH, Math.max(0, sink) / MAX_STAMP_DEPTH);
    const berm = (fraction) => Math.min(
      limit.berm / (MAX_STAMP_DEPTH * LIP_SCALE),
      depth * fraction,
    );
    // The lip is the displaced-soil half of the deformation. Wet, loose ground
    // throws a real shoulder; hardpack only scuffs, and snow compacts in place.
    switch (key) {
      case 'mud':
        return this._channel.set(depth, 1, 0, berm(0.85));
      case 'snow':
        return this._channel.set(depth * 0.8, 0, 1, berm(0.3));
      case 'sand':
        return this._channel.set(depth * 0.7, 0.35, 0, berm(0.65));
      case 'water':
        return this._channel.set(depth * 0.6, 0.8, 0, berm(0.7));
      default:
        return depth > 0.004 ? this._channel.set(depth * 0.8, 0.12, 0, berm(0.25)) : null;
    }
  }

  /* ---------------- CPU rut grid ---------------- */

  /* ---------------- persistent world grid ---------------- */

  _tileKey(cx, cz) {
    return `${cx}:${cz}`;
  }

  /** Fetch (and, when stamping, allocate) the 32 m tile that owns a cell. */
  _tile(cx, cz, create = false) {
    const key = this._tileKey(cx, cz);
    let tile = this.tiles.get(key);
    if (tile) {
      tile.used = ++this._tileClock;
      return tile;
    }
    if (!create) return null;
    if (this.tiles.size >= TILE_LIMIT) this._evictTile();
    tile = {
      cx,
      cz,
      // r = groove depth, g = wetness, b = snow, a = pushed-up soil, all 0-255.
      data: new Uint8Array(TILE_RES * TILE_RES * 4),
      used: ++this._tileClock,
    };
    this.tiles.set(key, tile);
    return tile;
  }

  /** Drop the least recently driven tile once the budget is reached. */
  _evictTile() {
    let oldestKey = null;
    let oldest = Infinity;
    for (const [key, tile] of this.tiles) {
      if (tile.used < oldest) {
        oldest = tile.used;
        oldestKey = key;
      }
    }
    if (oldestKey) this.tiles.delete(oldestKey);
  }

  /**
   * Rasterise one contact patch into the world grid. A cell keeps the deeper of
   * what is already there and what this pass presses, capped per surface, so
   * repeat passes deepen a track up to its limit and never dig a crater.
   */
  _stampTiles(x, z, yaw, width, channel, side, key) {
    const limit = RUT_LIMITS[key] || RUT_LIMITS.hardpack;
    const depth = Math.min(channel.x, limit.depth / MAX_STAMP_DEPTH);
    const berm = Math.min(channel.w, limit.berm / (MAX_STAMP_DEPTH * LIP_SCALE));
    if (depth < 0.004 && berm < 0.004) return;

    const wet = channel.y;
    const snow = channel.z;
    const sin = Math.sin(yaw);
    const cos = Math.cos(yaw);
    const halfW = Math.max(0.25, width) * 0.5;
    const halfL = STAMP_LENGTH * 0.5;
    const radius = Math.max(halfW, halfL);
    const minX = x - radius;
    const maxX = x + radius;
    const minZ = z - radius;
    const maxZ = z + radius;

    for (let tz = Math.floor(minZ / TILE_SIZE); tz <= Math.floor(maxZ / TILE_SIZE); tz += 1) {
      for (let tx = Math.floor(minX / TILE_SIZE); tx <= Math.floor(maxX / TILE_SIZE); tx += 1) {
        const tile = this._tile(tx, tz, true);
        const data = tile.data;
        const baseX = tx * TILE_SIZE;
        const baseZ = tz * TILE_SIZE;
        const col0 = Math.max(0, Math.floor((minX - baseX) / TILE_CELL));
        const col1 = Math.min(TILE_RES - 1, Math.ceil((maxX - baseX) / TILE_CELL));
        // Row 0 sits on the tile's high-z edge, matching the blit quad's UVs.
        const row0 = Math.max(0, Math.floor((baseZ + TILE_SIZE - maxZ) / TILE_CELL));
        const row1 = Math.min(TILE_RES - 1, Math.ceil((baseZ + TILE_SIZE - minZ) / TILE_CELL));

        for (let row = row0; row <= row1; row += 1) {
          const dz = baseZ + TILE_SIZE - (row + 0.5) * TILE_CELL - z;
          for (let col = col0; col <= col1; col += 1) {
            const dx = baseX + (col + 0.5) * TILE_CELL - x;
            // Contact patch space: px across the tyre, py along it.
            const px = (dx * cos - dz * sin) / halfW;
            const py = (dx * sin + dz * cos) / halfL;
            const r = Math.hypot(px, py);
            if (r > 1) continue;

            const dish = 1 - smoothstep(0.16, 0.92, r);
            const o = (row * TILE_RES + col) * 4;
            const d8 = Math.round(clamp01(depth * dish) * 255);
            if (d8 > data[o]) {
              data[o] = d8;
              if (wet > 0) data[o + 1] = Math.round(clamp01(wet * dish) * 255);
              if (snow > 0) data[o + 2] = Math.round(clamp01(snow * dish) * 255);
            }

            if (berm > 0.004) {
              // Soil is heaped off the outside shoulder and thrown rearward.
              const lr = Math.hypot(px - 0.11 * side, py - 0.2);
              let lip = smoothstep(0.34, 0.6, lr) * (1 - smoothstep(0.74, 1, lr));
              lip *= 1 + 0.35 * clamp01(px * side);
              lip *= 0.45 + 0.8 * smoothstep(-0.75, 0.9, py - 0.2);
              const l8 = Math.round(clamp01(berm * lip) * 255);
              if (l8 > data[o + 3]) data[o + 3] = l8;
            }
          }
        }
      }
    }
  }

  /** The grid cell under a cell coordinate, as a shared { tile, offset } record. */
  _lookupCell(gx, gz) {
    const tx = Math.floor(gx / TILE_RES);
    const tz = Math.floor(gz / TILE_RES);
    const tile = this.tiles.get(this._tileKey(tx, tz));
    if (!tile) return null;
    const col = gx - tx * TILE_RES;
    const row = TILE_RES - 1 - (gz - tz * TILE_RES);
    const ref = this._cellRef;
    ref.tile = tile;
    ref.o = (row * TILE_RES + col) * 4;
    return ref;
  }

  /**
   * Rut under a world point, bilinearly from the world grid: how deep the
   * groove is and how high its shoulder stands, both as 0-1 channels of
   * MAX_STAMP_DEPTH. Returns a shared record — read it immediately.
   */
  sampleRut(x, z, out = this._sample) {
    out.x = x;
    out.z = z;
    out.depth = 0;
    out.lip = 0;
    out.found = false;
    if (this.tiles.size === 0) return out;

    // Cell centres sit half a cell in, so the bilinear grid is shifted.
    const ux = x / TILE_CELL - 0.5;
    const uz = z / TILE_CELL - 0.5;
    const gx = Math.floor(ux);
    const gz = Math.floor(uz);
    const fx = ux - gx;
    const fz = uz - gz;

    let depth = 0;
    let lip = 0;
    for (let i = 0; i < 2; i += 1) {
      const wi = i ? fx : 1 - fx;
      if (wi <= 0) continue;
      for (let j = 0; j < 2; j += 1) {
        const w = wi * (j ? fz : 1 - fz);
        if (w <= 0) continue;
        const ref = this._lookupCell(gx + i, gz + j);
        if (!ref) continue;
        const data = ref.tile.data;
        depth += (data[ref.o] / 255) * w;
        lip += (data[ref.o + 3] / 255) * w;
      }
    }

    out.depth = depth;
    out.lip = lip;
    out.found = depth > 0.01;
    return out;
  }

  /** Scissor the render target to a square of world ground around a point. */
  _scissorWorld(cx, cz, half) {
    const size = this.rtSize;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    for (let c = 0; c < 4; c += 1) {
      const px = cx + (c === 0 || c === 3 ? -half : half);
      const pz = cz + (c === 0 || c === 1 ? -half : half);
      const projected = this._tmpVec.set(px, 0, pz).project(this.stampCamera);
      const sx = (projected.x * 0.5 + 0.5) * size;
      const sy = (projected.y * 0.5 + 0.5) * size;
      if (sx < minX) minX = sx;
      if (sx > maxX) maxX = sx;
      if (sy < minY) minY = sy;
      if (sy > maxY) maxY = sy;
    }

    const pad = 3;
    const x = Math.max(0, Math.floor(minX - pad));
    const y = Math.max(0, Math.floor(minY - pad));
    const w = Math.min(size - x, Math.ceil(maxX - minX) + pad * 2);
    const h = Math.min(size - y, Math.ceil(maxY - minY) + pad * 2);
    // setScissor multiplies by the device pixel ratio unconditionally, even
    // when the target is a render target sized in its own pixels.
    const ratio = this.renderer.getPixelRatio() || 1;
    this.renderer.setScissor(
      x / ratio,
      y / ratio,
      Math.max(1, w) / ratio,
      Math.max(1, h) / ratio,
    );
  }

  _updateRibbons(dt, vehicle) {
    if (!this.ribbons) return;

    const quaternion = vehicle.group.quaternion;
    const forward = this._tmpVec.set(0, 0, 1).applyQuaternion(quaternion);
    const yaw = Math.atan2(forward.x, forward.z);
    const dirX = Math.sin(yaw);
    const dirZ = Math.cos(yaw);
    const ground = new THREE.Vector3();
    const carryStep = Math.min(dt, 0.1) * CARRY_STAMP_RATE;

    for (let i = 0; i < 4; i += 1) {
      const surface = vehicle.wheelSurface[i];
      const key = surface ? surface.key : 'hardpack';
      if (vehicle.grounded[i] && (key === 'mud' || key === 'sand')) {
        this._carried[i] = Math.min(1, this._carried[i] + dt * 10);
      } else if (this._carried[i] > 0) {
        this._carried[i] *= Math.pow(CARRY_FADE, carryStep);
      }

      if (!vehicle.grounded[i] || !surface || surface.sinkage <= 0) continue;
      const sink = vehicle.sink[i];
      if (sink < 0.012) continue;

      this._contactGround(vehicle, i, ground);
      const tint = this._tmpColor.setHex(surface.color || 0x3b2a1c).multiplyScalar(0.75);
      // LOW should still read as three surfaces: width and tint per surface,
      // plus a pale shoulder strip standing in for the pushed-up lip.
      const width = Math.max(0.3, this._stampWidth(key, vehicle.tireWidth, vehicle.deflation) * 0.34);
      this.ribbons[i].push(ground.x, ground.y, ground.z, dirX, dirZ, tint, width);
      const lipTint = this._tmpColor
        .setHex(surface.color || 0x3b2a1c)
        .multiplyScalar(1.35)
        .lerp(this._white, key === 'snow' ? 0.35 : 0.08);
      this.lipRibbons[i].push(ground.x, ground.y, ground.z, dirX, dirZ, lipTint, width * 1.55);
      this._recordStamp(ground, sink, yaw, key);
    }
  }

  /* ---------------- co-op rut sharing ---------------- */

  /** Queue one compact stamp: [x, z, depth, radius, yaw, keyIndex]. */
  _recordStamp(ground, sink, yaw, key) {
    this._outbox.push([
      Math.round(ground.x * 100) / 100,
      Math.round(ground.z * 100) / 100,
      Math.round(sink * 1000) / 1000,
      // Full stamp width, so a teammate's ground gives way the same amount.
      Math.round(this._stampWidth(key, this.vehicle?.tireWidth, this.vehicle?.deflation) * 100) / 100,
      Math.round(yaw * 100) / 100,
      RUT_KEYS.indexOf(key) < 0 ? 0 : RUT_KEYS.indexOf(key),
    ]);
    if (this._outbox.length > 96) this._outbox.shift();
  }

  /** NetworkManager drains the queue and broadcasts it. */
  takeLocalStamps() {
    if (!this._outbox.length) return null;
    const out = this._outbox;
    this._outbox = [];
    return out;
  }

  /**
   * Re-stamp teammates' tracks so a following truck sees (and can follow) the
   * ruts carved in front of it. `stamps` is the same compact format above.
   */
  applyRemoteStamps(stamps) {
    if (!Array.isArray(stamps) || !stamps.length) return;
    const terrain = this.terrain;
    if (!terrain || typeof terrain.getHeightAt !== 'function') return;

    if (this.mode === 'map') {
      if (!this.rt || !this.stamps) return;
      const renderer = this.renderer;
      const prevTarget = renderer.getRenderTarget();
      const prevAutoClear = renderer.autoClear;
      const prevScissor = renderer.getScissorTest();

      renderer.setRenderTarget(this.rt);
      renderer.autoClear = false;
      renderer.setScissorTest(true);

      for (const s of stamps) {
        const [x, z, depth, radius, yaw, keyIndex] = s;
        if (!(depth > 0.002) || radius <= 0) continue;
        const key = RUT_KEYS[keyIndex] || 'hardpack';
        const channel = this._channelFor(key, depth) || this._channel.set(0.2, 0.1, 0, 0.05);
        this._stampAt(x, terrain.getHeightAt(x, z) + 0.02, z, yaw || 0, radius, channel, 1, key);
      }

      renderer.setScissorTest(prevScissor);
      renderer.autoClear = prevAutoClear;
      renderer.setRenderTarget(prevTarget);
      this.uniforms.uRutMap.value = this.rt.texture;
      return;
    }

    if (this.mode === 'ribbon') {
      if (!this.remoteTrail) {
        this.remoteTrail = new RibbonTrail(this.scene, { maxSegments: 480 });
      }
      const tint = this._tmpColor.setHex(0x3b2a1c).multiplyScalar(0.75);
      for (const s of stamps) {
        const [x, z, depth, , yaw] = s;
        if (!(depth > 0.008)) continue;
        this.remoteTrail.push(x, terrain.getHeightAt(x, z), z, Math.sin(yaw || 0), Math.cos(yaw || 0), tint);
      }
    }
  }

  clear() {
    if (this.rt) this._clearRenderTarget();
    if (this.ribbons) this.ribbons.forEach((trail) => trail.clear());
    if (this.lipRibbons) this.lipRibbons.forEach((trail) => trail.clear());
    if (this.remoteTrail) this.remoteTrail.clear();
    this.tiles.clear();
    this._lastValid.fill(false);
    this._carried.fill(0);
    this._outbox = [];
  }

  getStats() {
    return {
      mode: this.mode,
      rtSize: this.rtSize,
      windowSize: this.windowSize,
      texelsPerMetre: this.rtSize ? this.rtSize / this.windowSize : 0,
      windowOrigin: [this.origin.x, this.origin.y],
      tiles: this.tiles.size,
      tileMemoryKB: Math.round((this.tiles.size * TILE_RES * TILE_RES * 4) / 1024),
      patch: this.patchMesh ? this.patchMesh.visible : false,
      patchVerts: this._patchVerts ? this._patchVerts * this._patchVerts : 0,
      ribbonCount: this.ribbons ? this.ribbons.length : 0,
    };
  }
}

// Reusable scratch channel for the stamp colour (rgb = floor, a = lip).
RutSystem.prototype._channel = new THREE.Vector4();

// Biome keys travel over the wire as small numbers, not strings.
const RUT_KEYS = ['hardpack', 'mud', 'snow', 'sand', 'water'];
