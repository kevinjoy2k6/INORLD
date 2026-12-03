/* ============================================================================
 * StyleOverhaul — Stylized Low-Poly / Flat-Shaded Adventure
 *
 * One owner for the whole look: palette, materials, lighting, fog and water.
 * The rest of the game keeps producing geometry and physics; this module
 * decides how all of it is drawn, so the style can be retuned from one file.
 *
 * The rules it implements:
 *   - flat / hard-edged shading, zero texture noise, matte surfaces
 *   - a fixed palette of flat albedos instead of PBR bitmaps
 *   - aggressive distance + height fog that shifts distance toward peach
 *   - warm golden-hour sun with a lifted lavender-blue ambient fill
 *   - water as a depth colour ramp with binary white foam at the edge
 * ========================================================================== */

import * as THREE from 'three';
import { BIOMES } from './TerrainSystem.js';
import { REGIONS } from './Atlas.js';

export const PALETTE = {
  grassLit: 0xf3b552,
  grassShade: 0xd88b28,
  pineMid: 0x4e6e3a,
  pineDeep: 0x2c4223,
  autumnYellow: 0xe8c547,
  autumnOrange: 0xd96b38,
  stoneSunlit: 0xb8bcc2,
  stoneShaded: 0x8e949e,
  waterDeep: 0x48b8d0,
  waterShallow: 0x88c4c8,
  hazeNear: 0xdec4b8,
  hazeFar: 0xfce0d2,
  skyHorizon: 0xfad6c8,
  skyUpper: 0xe4eff7,
  sun: 0xfff0d6,
  ambientSky: 0xd8e2f0,
  ambientGround: 0xf0cfa0,
  vehicleYellow: 0xe8c638,
  vehicleTeal: 0x389890,
  vehicleRed: 0xd9383a,
  waterShaderDeep: 0x42a4cb,
  waterShaderShallow: 0x9ba8a4,
};

/*
 * Sky palette per day phase. This dome is the sky the player actually sees
 * (it hides the atmosphere's Sky shader), so it cannot be authored once at
 * golden hour: a fixed pastel horizon left night looking like an overexposed
 * dusk and overcast like a clear dawn. Values are display-space colours.
 */
const SKY_PHASES = {
  // Desert skies: a warm band at the horizon, a deeper blue overhead, and less
  // cloud than before — a 62 % cover lid over red rock greyed the whole frame.
  // Bright-day reference skies: a pale warm band at the horizon, clean blue
  // overhead and soft white cloud. The autumn valley is lit by a high sun, not
  // by a sunset, so both day phases share one cool-to-warm ramp.
  dawn: { horizon: 0xe7f1f8, zenith: 0x8ec3e8, cloudLit: 0xfff6ea, cloudShade: 0xc9d8e4, sun: 0xffeac2, cover: 0.42 },
  golden: { horizon: 0xd8ecf8, zenith: 0x74b9e8, cloudLit: 0xffffff, cloudShade: 0xc4d5e2, sun: 0xfff6e0, cover: 0.48 },
  // Darker than a real overcast lid needs to be, because the ground under it is
  // still lit and snow is near-white: a pale sky leaves no silhouette anywhere.
  overcast: { horizon: 0x96a4b1, zenith: 0x6c7a87, cloudLit: 0xb6c1ca, cloudShade: 0x5f6b78, sun: 0x8e9aa6, cover: 0.34 },
  night: { horizon: 0x1c2b46, zenith: 0x060b16, cloudLit: 0x2e3d58, cloudShade: 0x0b1220, sun: 0x9fb6e0, cover: 0.5 },
};

/** Ground colours the terrain's biome lookup should use under the new palette. */
const BIOME_COLOURS = {
  trail: 0xf7e6c0,
  hardpack: 0xfff1d2,
  mud: 0xb59a75,
  sand: 0xffecc6,
  // Not paper white. Linear tone mapping clips at 1.0 with no highlight
  // roll-off, and a full-white albedo under a 1.35 key plus 1.18 fill was the
  // whole alpine region turning into a blank sheet.
  snow: 0xe9eff4,
  // Grey stone: the reference cliffs are cool weathered granite, not sandstone.
  rock: 0xc2cad1,
  water: 0x62c6d4,
};

/**
 * Push a display-space colour's saturation up. The grade pass is what adds the
 * final chroma on MEDIUM/HIGH, and it does not run at all on the low preset —
 * so a slice of that saturation lives in the albedo instead, where both paths
 * get it.
 */
function saturate(hex, amount) {
  const colour = new THREE.Color(hex);
  const hsl = { h: 0, s: 0, l: 0 };
  colour.getHSL(hsl);
  colour.setHSL(hsl.h, Math.min(1, hsl.s * amount), hsl.l);
  return colour.getHex();
}

/** The palette is baked once; a second call must not saturate it twice. */
let paletteApplied = false;

/**
 * Apply the palette before any geometry is built: terrain colours are baked
 * into vertex colours at construction time, so this has to run first.
 */
export function applyStylePalette() {
  if (paletteApplied) return;
  paletteApplied = true;
  // 1.15 here plus grade saturation 1.13 (instead of 1.3) keeps the graded look
  // where it was and gives the ungraded path about a third of the chroma back.
  const GROUND_SATURATION = 1.15;
  for (const [key, colour] of Object.entries(BIOME_COLOURS)) {
    const biome = BIOMES[key];
    if (biome) biome.color = saturate(colour, GROUND_SATURATION);
  }
  // Ground tints: the canyon is sun-bleached sand and oxidised red rock, not
  // pure orange. The rock gets its colour from MesaField's strata; the ground
  // under it has to be pale enough for the strata to sit on top of.
  // One sandstone family for the whole map: the canyon was the reference, and
  // the other three are the same ground under a different sky.
  const regionTints = {
    meadow: 0xf0cf8b,
    canyon: 0xb9c3ca,
    alpine: 0xd7dfd2,
    coast: 0xf2e0ae,
  };
  for (const region of REGIONS) {
    const tint = regionTints[region.id];
    if (tint !== undefined && region.palette) {
      region.palette.ground = saturate(tint, GROUND_SATURATION);
    }
  }
}

/**
 * Tileable value-noise cloud field, baked once into a texture.
 *
 * The sky used to evaluate four octaves of noise in the fragment shader for
 * every pixel above the horizon; on an integrated GPU that was a fifth of the
 * frame. The same field is now built on the CPU at start-up and read back with
 * two texture fetches, which is free in comparison and looks identical.
 */
export function makeCloudNoiseTexture(size = 256) {
  const data = new Uint8Array(size * size * 4);
  const hash = (x, y) => {
    const n = Math.sin(x * 127.1 + y * 311.7) * 43758.5453;
    return n - Math.floor(n);
  };
  const wrap = (i, period) => ((i % period) + period) % period;
  const noise = (x, y, period) => {
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    const fx = x - x0;
    const fy = y - y0;
    const ux = fx * fx * (3 - 2 * fx);
    const uy = fy * fy * (3 - 2 * fy);
    const a = hash(wrap(x0, period), wrap(y0, period));
    const b = hash(wrap(x0 + 1, period), wrap(y0, period));
    const c = hash(wrap(x0, period), wrap(y0 + 1, period));
    const d = hash(wrap(x0 + 1, period), wrap(y0 + 1, period));
    return (a * (1 - ux) + b * ux) * (1 - uy) + (c * (1 - ux) + d * ux) * uy;
  };

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const u = x / size;
      const v = y / size;
      let value = 0;
      let amp = 0.5;
      let period = 4;
      for (let octave = 0; octave < 4; octave += 1) {
        value += noise(u * period, v * period, period) * amp;
        amp *= 0.5;
        period *= 2;
      }
      const shade = Math.max(0, Math.min(255, Math.round((value / 0.94) * 255)));
      const i = (y * size + x) * 4;
      data[i] = shade;
      data[i + 1] = shade;
      data[i + 2] = shade;
      data[i + 3] = 255;
    }
  }

  const texture = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.needsUpdate = true;
  return texture;
}

export class StyleOverhaul {
  constructor({ scene, atmosphere, renderer, terrain, vehicle, water, styleDNA }) {
    this.scene = scene;
    this.atmosphere = atmosphere;
    this.renderer = renderer;
    this.terrain = terrain;
    this.vehicle = vehicle;
    this.water = water;
    this.styleDNA = styleDNA;
    // Converted materials are cached for the life of the scene: the truck's
    // paint, the trailer's steel and the props share material instances, and a
    // per-traversal cache would build a duplicate set for every root.
    this._pbrCache = new Map();

    this.enabled = true;
    this.fogColour = new THREE.Color(PALETTE.hazeFar);
    this.sunColour = new THREE.Color(PALETTE.sun);
    this.skyColour = new THREE.Color(PALETTE.ambientSky);
    this.groundColour = new THREE.Color(PALETTE.ambientGround);

    // Region ground tints keep the four regions distinct inside the new
    // palette: golden meadow, rust canyon, cold alpine, bleached coast.
    this._regionTints = {
      meadow: 0xe9b667,
      canyon: 0x9eabb7,
      alpine: 0x9fb4c6,
      coast: 0xefd9b3,
    };
    this._applyPalette();
    this._applyMaterials();
    this._buildSky();
    this._applyWater();
    this.tick(1);
  }

  /* ---------------- palette ---------------- */

  _applyPalette() {
    applyStylePalette();
  }

  /* ---------------- materials ---------------- */

  /**
   * Convert a subtree to matte, flat-shaded Lambert. Textures are dropped:
   * the style is flat albedo, so a bitmap map would only reintroduce noise.
   */
  /**
   * Keep authored PBR, but smooth it. Materials that are already Standard or
   * Physical keep their roughness, metalness, maps and emissive; Lambert and
   * toon materials are lifted to Standard with the same albedo. Custom shader
   * materials (foliage wind, water) are left completely alone.
   */
  pbrShade(root, { skip = [] } = {}) {
    if (!root) return 0;
    let swapped = 0;

    root.traverse((object) => {
      if (!object.isMesh || !object.material) return;
      if (skip.includes(object.name)) return;
      // Foliage must keep its own material. Their shading comes from a patched
      // onBeforeCompile shader (wind, truck shove, root-to-tip ramp, up-facing
      // normals); swapping in a fresh standard material here silently deletes
      // it and the meadow goes back to hard dark spikes.
      if (object.name?.startsWith('Foliage_')) return;
      const materials = Array.isArray(object.material) ? object.material : [object.material];
      if (materials.some((m) => m?.userData?.windUniforms || m?.userData?.keepMaterial)) return;

      const apply = (material) => {
        if (!material || material.isShaderMaterial) return material;
        if (this._pbrCache.has(material)) return this._pbrCache.get(material);

        // Sprites and glass keep their own blending behaviour.
        if (material.transparent && material.opacity < 0.9) return material;

        let next = material;
        if (!material.isMeshStandardMaterial && !material.isMeshPhysicalMaterial) {
          next = new THREE.MeshStandardMaterial({
            color: material.color ? material.color.clone() : new THREE.Color(0xffffff),
            vertexColors: !!material.vertexColors,
            flatShading: false,
            transparent: material.transparent,
            opacity: material.opacity,
            side: material.side,
            // The tyres carry their tread and mud in a canvas map on a white
            // base colour; dropping the map leaves brilliant white wheels.
            map: material.map || null,
            emissive: material.emissive ? material.emissive.clone() : new THREE.Color(0x000000),
            emissiveMap: material.emissiveMap || null,
            emissiveIntensity: material.emissiveIntensity ?? 1,
            alphaTest: material.alphaTest || 0,
            depthWrite: material.depthWrite,
            roughness: material.roughness ?? 0.88,
            metalness: material.metalness ?? 0,
            // three r160 has no scene.environmentIntensity, so the PMREM sky
            // would otherwise pour full-strength ambient into every surface.
            envMapIntensity: (material.metalness ?? 0) > 0.35 ? 0.8 : 0.25,
          });
          next.name = material.name;
          swapped += 1;
        } else {
          if (material.flatShading) {
            // Keep the same instance so every mesh sharing it follows along.
            material.flatShading = false;
            material.needsUpdate = true;
          }
          // Only touch materials that still carry three's default; an authored
          // reflection strength is the material's own call.
          if (material.envMapIntensity === undefined || material.envMapIntensity === 1) {
            material.envMapIntensity = (material.metalness ?? 0) > 0.35 ? 0.8 : 0.25;
          }
        }
        next.userData.pbrShaded = true;
        this._pbrCache.set(material, next);
        return next;
      };

      if (Array.isArray(object.material)) object.material = object.material.map(apply);
      else object.material = apply(object.material);
    });

    return swapped;
  }

  _applyMaterials() {
    // Terrain: smooth vertex-coloured ground with the baked detail grain back
    // on. Dropping the map was part of the flat-paint look; under PBR the
    // grain keeps the ground from reading as one plastic sheet.
    const terrain = this.terrain;
    if (terrain?.material) {
      terrain.material.map = terrain.detailTexture || terrain.material.map;
      terrain.material.vertexColors = true;
      terrain.material.roughness = 0.96;
      terrain.material.metalness = 0;
      terrain.material.envMapIntensity = 0.2;
      terrain.material.flatShading = false;
      terrain.material.needsUpdate = true;
    }

    // Props, landmarks, the truck and the trailer keep their authored PBR.
    const roots = [this.terrain?.group, this.styleDNA?.scene];
    for (const root of roots) {
      if (root) this.pbrShade(root, { skip: ['MirrorWater', 'SkyDome', 'StyleSky'] });
    }

    // The 64 terrain chunks each ended up with their own cloned material, which
    // meant 64 material switches per frame. Collapse them onto one shared
    // material and keep the smooth normals the terrain built.
    const chunks = this.terrain?.chunks || [];
    if (chunks.length) {
      const groundMaterial = chunks[0].material;
      groundMaterial.flatShading = false;
      groundMaterial.needsUpdate = true;
      for (const chunk of chunks) chunk.material = groundMaterial;
    }
  }

  /* ---------------- water ---------------- */

  _applyWater() {
    const water = this.water?.water;
    if (!water?.material) return;
    const uniforms = water.material.uniforms;

    // Three's Water shader shades water almost entirely by what it reflects,
    // which under a pale sky is pale sky: the basin river came out grey-white.
    // Pulling the final radiance toward the water colour itself is what makes
    // a desert river read turquoise while still showing the mirror.
    const material = water.material;
    if (material.fragmentShader.includes('vec3 outgoingLight = albedo;')) {
      material.fragmentShader = material.fragmentShader.replace(
        'vec3 outgoingLight = albedo;',
        'vec3 outgoingLight = mix( albedo, waterColor * 1.35, 0.6 );',
      );
      material.needsUpdate = true;
    }
    if (uniforms.waterColor) uniforms.waterColor.value.setHex(PALETTE.waterShaderDeep);
    if (uniforms.distortionScale) uniforms.distortionScale.value = 0.22;
    if (uniforms.size) uniforms.size.value = 1.5;
    if (uniforms.shallow) uniforms.shallow.value = new THREE.Color(PALETTE.waterShallow);
    // The basin river is a saturated turquoise that stays blue against a pale
    // sky: the reflection alone was washing it out to grey-white.
    if (uniforms.shallowTint) uniforms.shallowTint.value.setHex(0x84cfe2);
    if (uniforms.shoreTint) uniforms.shoreTint.value = 1;
    if (uniforms.foam) uniforms.foam.value = new THREE.Color(0xf4fbff);
    if (uniforms.foam) uniforms.foam.value = new THREE.Color(0xffffff);
  }

  /* ---------------- sky ---------------- */

  /**
   * The atmosphere's Sky shader is real Rayleigh/Mie scattering and was always
   * sitting behind the painted cloud dome. Under the realistic pass it is the
   * sky the player sees: the dome is retired, so `this.sky` stays null and the
   * tick/sky guards simply skip it.
   */
  _buildSky() {
    this.sky = null;
    if (this.atmosphere?.sky) this.atmosphere.sky.visible = true;
    return null;
  }

  /* ---------------- lighting & atmosphere ---------------- */

  /**
   * Reassert the look after the day/night phase system has had its say, so the
   * style survives the phase change instead of drifting back to its own colours.
   */
  tick() {
    if (!this.enabled) return;
    const atmosphere = this.atmosphere;
    if (!atmosphere) return;
    // The phase system is the only writer of sun, ambient, fog, bloom and
    // exposure now. This method used to pin them all to the flat-paint values
    // right after the clock had set them, which is what made every time of day
    // look like golden hour.
  }
}
