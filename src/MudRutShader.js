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
 *   around it, max-blended so ruts accumulate but never saturate. The lip is
 *   loose soil and slumps back within about half a minute; the pressed groove
 *   sets much longer. Width follows tyre pressure: a deflated tyre spreads its
 *   load and leaves a wider track than a hard one. The map is sampled by the
 *   terrain shaders to sink the tread, raise the soil and shade the result.
 *   The same stamps write a coarse CPU grid that the vehicle reads per wheel,
 *   so ruts pull, roll and carry the truck, and that grid ages out with the
 *   map so handling never reacts to a groove the ground has lost.
 *
 * LOW
 *   No render target, no patch: quads are laid along each tyre's path, with
 *   per-surface width and tint plus a wider pale shoulder ribbon.
 */

const MAX_STAMP_DEPTH = 0.34;
// World metres per texel. The window is sized from this, so a bigger target
// covers more ground at the same detail rather than adding any.
const TEXELS_PER_METRE = 8;
// Footprint of one contact stamp, in metres. Wider than the 0.4 m tread so the
// soft shoulder shows, narrow enough that the two wheel paths stay two paths
// (the track is 1.72 m wide).
const STAMP_LENGTH = 1.5;
const STAMP_WIDTH_PER_TIRE = 2.6;
// Tracks fade back in over roughly DECAY_HALF_LIFE seconds. The lip is loose,
// thrown-up soil and slumps long before the pressed floor of the groove does;
// compacted snow sets hardest and lingers.
const DECAY_INTERVAL = 8;
const DECAY_HALF_LIFE = 95;
const LIP_HALF_LIFE = 28;
const SNOW_HALF_LIFE = 150;
const CELL_PRUNE_INTERVAL = 2; // seconds between handling-grid prune/decay steps
// CPU rut grid for handling feedback.
const RUT_CELL = 1.5;
const RUT_PRUNE_RADIUS = 55;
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

const DECAY_FRAGMENT = /* glsl */ `
  uniform vec4 uK;
  void main() {
    gl_FragColor = uK;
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
    this.accumulator = 0;
    this.stampInterval = 0.055;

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
    this.decayMaterial = null;
    this.fullScene = null;
    this.fullCamera = null;
    this.fullMesh = null;

    /* Co-op rut sharing: local stamps queue up here until NetworkManager
     * drains them, and teammates' stamps are re-stamped into our map. */
    this._outbox = [];
    this.remoteTrail = null;

    /* CPU rut grid: coarse, cheap, and what the suspension actually feels. */
    this.cells = new Map();
    this._pruneTimer = 0;
    this._sample = { x: 0, z: 0, depth: 0, lip: 0, found: false };
    this.sampleRut = this.sampleRut.bind(this);

    /* Per-wheel bookkeeping for carry-out tracks and stamp throttling. */
    this._carried = new Float32Array(4);
    this._lastPos = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
    this._stampCursor = 0;
    this.decayTimer = 0;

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
      // How far the displaced soil is allowed to rise, as a fraction of the
      // rut depth. Small: a lip, not a berm.
      uRutLip: { value: 0.3 },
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
           vec4 rutSample = texture2D(uRutMap, rutUv);
           float rutMask = step(0.0, rutUv.x) * step(rutUv.x, 1.0)
                         * step(0.0, rutUv.y) * step(rutUv.y, 1.0);
           // Soft deformation: the tread sinks, the displaced soil beside it
           // rises, and both fade out with the same smooth mask.
           float rutSink = rutSample.r * uRutDepth * rutMask * uRutEnabled;
           float rutRise = rutSample.a * uRutDepth * uRutLip * rutMask * uRutEnabled;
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
    this.decayMaterial = new THREE.ShaderMaterial({
      vertexShader: QUAD_VERTEX,
      fragmentShader: DECAY_FRAGMENT,
      uniforms: { uK: { value: new THREE.Vector4(1, 1, 1, 1) } },
      depthTest: false,
      depthWrite: false,
      transparent: true,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.ZeroFactor,
      blendDst: THREE.SrcColorFactor,
      blendEquationAlpha: THREE.AddEquation,
      blendSrcAlpha: THREE.ZeroFactor,
      blendDstAlpha: THREE.SrcAlphaFactor,
    });
    this.fullMesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.copyMaterial);
    this.fullMesh.frustumCulled = false;
    this.fullScene.add(this.fullMesh);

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
    if (this.decayMaterial) this.decayMaterial.dispose();
    if (this.fullMesh) this.fullMesh.geometry.dispose();
    this.rt = null;
    this.scratch = null;
    this.stamps = null;
    this.copyMaterial = null;
    this.decayMaterial = null;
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
    if (first || teleport) this.cells.clear();

    this.origin.set(nx, nz);
    this._windowReady = true;
    this._updateStampCamera();
    if (first || teleport) this._clearRenderTarget();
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

  /** Slow slump: scale each channel down by its own rate every few seconds. */
  _decay(dt) {
    if (!this.rt || this.rtSize === 0 || !this.decayMaterial) return;
    this.decayTimer += dt;
    if (this.decayTimer < DECAY_INTERVAL) return;
    this.decayTimer = 0;

    const k = Math.pow(0.5, DECAY_INTERVAL / DECAY_HALF_LIFE);
    const kLip = Math.pow(0.5, DECAY_INTERVAL / LIP_HALF_LIFE);
    const kSnow = Math.pow(0.5, DECAY_INTERVAL / SNOW_HALF_LIFE);
    const renderer = this.renderer;
    const previousTarget = renderer.getRenderTarget();
    const previousAutoClear = renderer.autoClear;
    const previousScissor = renderer.getScissorTest();

    // r = groove depth, g = mud/wetness, b = snow, a = pushed-up lip.
    this.decayMaterial.uniforms.uK.value.set(k, k, kSnow, kLip);
    this.fullMesh.material = this.decayMaterial;
    renderer.setScissorTest(false);
    renderer.autoClear = false;
    renderer.setRenderTarget(this.rt);
    renderer.render(this.fullScene, this.fullCamera);
    renderer.setRenderTarget(previousTarget);
    renderer.autoClear = previousAutoClear;
    renderer.setScissorTest(previousScissor);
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
    this._decay(dt);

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

    this.accumulator += dt;
    if (this.accumulator < this.stampInterval) return;
    this.accumulator = 0;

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
      if (!vehicle.grounded[i] || (sink < 0.004 && carried < 0.06)) continue;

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
      // Do not re-stamp a stationary tyre every interval.
      if (this._lastPos[i].distanceToSquared(ground) < 0.0025 && carried < 0.06) continue;

      this._stampAt(
        ground.x,
        ground.y + 0.02,
        ground.z,
        yaw,
        this._stampWidth(key, vehicle.tireWidth, vehicle.deflation),
        channel,
        i % 2 === 0 ? -1 : 1,
        key,
      );
      this._recordStamp(ground, sink, yaw, key);
      this._lastPos[i].copy(ground);
      stamped = true;
    }

    renderer.setScissorTest(previousScissorTest);
    renderer.autoClear = previousAutoClear;
    renderer.setRenderTarget(previousTarget);

    if (stamped) this.uniforms.uRutMap.value = this.rt.texture;

    /* ---- prune the CPU grid so a long session cannot grow it forever ---- */
    this._pruneTimer += this.stampInterval;
    if (this._pruneTimer > 2) {
      this._pruneTimer = 0;
      this._pruneCells(position.x, position.z);
    }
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

    this._scissorToStamp(stamp);
    this.renderer.render(this.stampScene, this.stampCamera);
    // uChannel is a Vector4: x = dish depth, w = lip.
    this._writeCell(x, z, channel.x, channel.w);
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
    // at face value, sand and snow compacting back a little). The tyre then
    // sits on the floor it drew instead of the shader inventing its own depth.
    // Readability of shallow scuffs comes from the colour boost in the terrain
    // shader rather than from exaggerating their depth.
    const depth = Math.min(1, Math.max(0, sink) / MAX_STAMP_DEPTH);
    // The lip is the displaced-soil half of the deformation. Wet, loose ground
    // throws a real shoulder; hardpack only scuffs, and snow compacts in place.
    switch (key) {
      case 'mud':
        return this._channel.set(depth, 1, 0, depth * 0.85);
      case 'snow':
        return this._channel.set(depth * 0.8, 0, 1, depth * 0.3);
      case 'sand':
        return this._channel.set(depth * 0.7, 0.35, 0, depth * 0.65);
      case 'water':
        return this._channel.set(depth * 0.6, 0.8, 0, depth * 0.7);
      default:
        return depth > 0.02 ? this._channel.set(depth * 0.8, 0.12, 0, depth * 0.25) : null;
    }
  }

  /* ---------------- CPU rut grid ---------------- */

  _cellKey(cx, cz) {
    return `${cx}:${cz}`;
  }

  /**
   * Remember where the ground was actually pressed, as a coarse grid of depth,
   * lip height and the centroid of the groove. The vehicle reads it back per
   * wheel so ruts steer and roll the truck.
   */
  _writeCell(x, z, depthNorm, lipNorm) {
    if (!(depthNorm > 0.01)) return;
    const cs = RUT_CELL;
    const cx = Math.floor(x / cs);
    const cz = Math.floor(z / cs);
    const key = this._cellKey(cx, cz);
    let cell = this.cells.get(key);
    if (!cell) {
      cell = { d: 0, l: 0, sx: 0, sz: 0, w: 0 };
      this.cells.set(key, cell);
    }
    if (depthNorm > cell.d) cell.d = depthNorm;
    if (lipNorm > cell.l) cell.l = lipNorm;
    const weight = Math.max(0.05, depthNorm);
    cell.sx += x * weight;
    cell.sz += z * weight;
    cell.w += weight;
  }

  _pruneCells(x, z) {
    const limit = RUT_PRUNE_RADIUS * RUT_PRUNE_RADIUS;
    // Handling must forget a track at the same rate as the picture, or the
    // truck keeps reacting to a groove the ground has already slumped back
    // over. Same half-lives, stepped at the prune interval.
    const kDepth = Math.pow(0.5, CELL_PRUNE_INTERVAL / DECAY_HALF_LIFE);
    const kLip = Math.pow(0.5, CELL_PRUNE_INTERVAL / LIP_HALF_LIFE);
    for (const [key, cell] of this.cells) {
      cell.d *= kDepth;
      cell.l *= kLip;
      if (cell.w <= 0 || cell.d < 0.02) {
        this.cells.delete(key);
        continue;
      }
      const dx = cell.sx / cell.w - x;
      const dz = cell.sz / cell.w - z;
      if (dx * dx + dz * dz > limit) this.cells.delete(key);
    }
  }

  /**
   * Rut under a world point: how deep, how high the lip is, and where the
   * groove's centre is. Returns a shared record — read it immediately.
   */
  sampleRut(x, z, out = this._sample) {
    out.x = 0;
    out.z = 0;
    out.depth = 0;
    out.lip = 0;
    out.found = false;
    if (this.cells.size === 0) return out;

    const cs = RUT_CELL;
    const cx = Math.floor(x / cs);
    const cz = Math.floor(z / cs);
    const inv = 1 / (2 * (cs * 1.15) * (cs * 1.15));
    let weightSum = 0;
    let ax = 0;
    let az = 0;

    for (let ox = -2; ox <= 2; ox += 1) {
      for (let oz = -2; oz <= 2; oz += 1) {
        const cell = this.cells.get(this._cellKey(cx + ox, cz + oz));
        if (!cell || cell.d <= 0.01 || cell.w <= 0) continue;
        const dx = (cx + ox + 0.5) * cs - x;
        const dz = (cz + oz + 0.5) * cs - z;
        const falloff = Math.exp(-(dx * dx + dz * dz) * inv);
        const w = cell.d * falloff;
        if (w < 0.004) continue;
        if (w > out.depth) out.depth = w;
        const lip = cell.l * falloff;
        if (lip > out.lip) out.lip = lip;
        ax += (cell.sx / cell.w) * w;
        az += (cell.sz / cell.w) * w;
        weightSum += w;
      }
    }

    if (weightSum > 0) {
      out.x = ax / weightSum;
      out.z = az / weightSum;
      out.found = true;
    }
    return out;
  }

  _scissorToStamp(stamp) {
    const size = this.rtSize;
    const half = 0.5 * Math.max(stamp.scale.x, stamp.scale.y) + 0.35;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    for (let c = 0; c < 4; c += 1) {
      const px = stamp.position.x + (c === 0 || c === 3 ? -half : half);
      const pz = stamp.position.z + (c === 0 || c === 1 ? -half : half);
      const projected = this._tmpVec.set(px, stamp.position.y, pz).project(this.stampCamera);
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
    this.cells.clear();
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
      cells: this.cells.size,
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
