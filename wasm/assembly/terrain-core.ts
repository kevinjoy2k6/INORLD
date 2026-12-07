/* ============================================================================
 * terrain-core — the deterministic maths of the world, in WebAssembly
 *
 * This module is the compute half of `TerrainSystem`'s boot: the seeded simplex
 * noise every landform is built from, fBm stacking, the baked ambient occlusion
 * pass over the heightfield, and the numeric trail-corridor field (nearest
 * resampled waypoint leg + grade diffusion). They are pure maths over flat
 * arrays, so they port to wasm exactly.
 *
 * "Exactly" is the requirement, not a wish: `PROJECT.md` invariant 11 keeps the
 * world deterministic so two clients, a save and a replay all agree on the
 * ground. Every routine here is a statement-for-statement transliteration of the
 * JavaScript it replaces, using the same f64 operations in the same order, the
 * same integer wrapping for the mulberry32 generator (`i32` multiply wraps
 * exactly like `Math.imul`) and the same Float32Array stores. `tests/wasm-terrain
 * .test.mjs` asserts bit equality against the JS reference, not a tolerance.
 *
 * f64, never f32: simplex noise is chaotic, and a single rounding difference in
 * the generator is a different mountain. wasm's f64 arithmetic and `f64.sqrt` /
 * `f64.floor` are the same IEEE-754 operations the JS engine performs.
 * ========================================================================== */

/** How many independent noise streams one world can register. */
const MAX_STREAMS: i32 = 8;

/** VERTS * VERTS for the 416-cell world, with room for a larger one. */
export const MAX_VERTS: i32 = 200000;

/** Stream permutation tables: 8 streams x (256 + 256 wrapped) entries. */
const permTables = new Uint8Array(512 * MAX_STREAMS);
/** Scratch permutation, rebuilt per stream while seeding. */
const permScratch = new Uint8Array(256);
/** Scratch for the scratch shuffle (Uint8Array is not sortable in place safely). */
const noiseGradX: StaticArray<f64> = [1.0, -1.0, 1.0, -1.0, 1.0, -1.0, 0.0, 0.0];
const noiseGradY: StaticArray<f64> = [1.0, 1.0, -1.0, -1.0, 0.0, 0.0, 1.0, -1.0];

/**
 * Host-visible scratch for the heightfield bake.
 *
 * The host copies `VertexGrid²` heights in and `VertexGrid² × 3` colours out
 * through these exact buffers, so the bake never allocates and never needs a
 * marshalling call per vertex. `*Address()` is the offset into linear memory.
 */
const bakeHeights = new Float32Array(MAX_VERTS);
const bakeColors = new Float32Array(MAX_VERTS * 3);

export function heightsAddress(): usize {
  return bakeHeights.dataStart;
}

export function colorsAddress(): usize {
  return bakeColors.dataStart;
}

/* ------------------------------------------------------------------------- *
 * seeded RNG and simplex noise (mirrors TerrainSystem.mulberry32/makeNoise2D)
 * ------------------------------------------------------------------------- */

function fillPermutation(seed: u32): void {
  let a: u32 = seed;
  for (let i: i32 = 0; i < 256; i += 1) permScratch[i] = u8(i);

  // Fisher-Yates, drawing exactly one float32-free double per swap, in the same
  // order as the JS generator, so the tables match entry for entry.
  for (let i: i32 = 255; i > 0; i -= 1) {
    a = a + 0x6d2b79f5;
    let t: u32 = a;
    t = (t ^ (t >>> 15)) * (t | 1);
    t = t ^ (t + (t ^ (t >>> 7)) * (t | 61));
    const r: f64 = f64(t ^ (t >>> 14)) / 4294967296.0;
    const j: i32 = i32(Math.floor(r * f64(i + 1)));
    const tmp: u8 = permScratch[i];
    permScratch[i] = permScratch[j];
    permScratch[j] = tmp;
  }
}

export function initNoise(stream: i32, seed: u32): void {
  if (stream < 0 || stream >= MAX_STREAMS) return;
  fillPermutation(seed);
  const base: i32 = stream * 512;
  for (let i: i32 = 0; i < 512; i += 1) {
    permTables[base + i] = permScratch[i & 255];
  }
}

const F2: f64 = 0.5 * (Math.sqrt(3.0) - 1.0);
const G2: f64 = (3.0 - Math.sqrt(3.0)) / 6.0;

export function noise2d(stream: i32, x: f64, y: f64): f64 {
  if (stream < 0 || stream >= MAX_STREAMS) return 0.0;
  const base: i32 = stream * 512;

  const s: f64 = (x + y) * F2;
  const i: i32 = i32(Math.floor(x + s));
  const j: i32 = i32(Math.floor(y + s));
  const t: f64 = f64(i + j) * G2;
  const x0: f64 = x - (f64(i) - t);
  const y0: f64 = y - (f64(j) - t);

  const i1: i32 = x0 > y0 ? 1 : 0;
  const j1: i32 = x0 > y0 ? 0 : 1;

  const x1: f64 = x0 - f64(i1) + G2;
  const y1: f64 = y0 - f64(j1) + G2;
  const x2: f64 = x0 - 1.0 + 2.0 * G2;
  const y2: f64 = y0 - 1.0 + 2.0 * G2;

  const ii: i32 = i & 255;
  const jj: i32 = j & 255;

  const gi0: i32 = i32(permTables[base + ii + i32(permTables[base + jj])]) & 7;
  const gi1: i32 = i32(permTables[base + ii + i1 + i32(permTables[base + jj + j1])]) & 7;
  const gi2: i32 = i32(permTables[base + ii + 1 + i32(permTables[base + jj + 1])]) & 7;

  let n0: f64 = 0.0;
  let n1: f64 = 0.0;
  let n2: f64 = 0.0;

  let t0: f64 = 0.5 - x0 * x0 - y0 * y0;
  if (t0 > 0.0) {
    t0 *= t0;
    n0 = t0 * t0 * (noiseGradX[gi0] * x0 + noiseGradY[gi0] * y0);
  }
  let t1: f64 = 0.5 - x1 * x1 - y1 * y1;
  if (t1 > 0.0) {
    t1 *= t1;
    n1 = t1 * t1 * (noiseGradX[gi1] * x1 + noiseGradY[gi1] * y1);
  }
  let t2: f64 = 0.5 - x2 * x2 - y2 * y2;
  if (t2 > 0.0) {
    t2 *= t2;
    n2 = t2 * t2 * (noiseGradX[gi2] * x2 + noiseGradY[gi2] * y2);
  }

  return 70.0 * (n0 + n1 + n2);
}

export function fbm(
  stream: i32,
  x: f64,
  y: f64,
  octaves: i32,
  lacunarity: f64,
  gain: f64,
): f64 {
  let amplitude: f64 = 1.0;
  let frequency: f64 = 1.0;
  let sum: f64 = 0.0;
  let norm: f64 = 0.0;
  for (let o: i32 = 0; o < octaves; o += 1) {
    sum += amplitude * noise2d(stream, x * frequency, y * frequency);
    norm += amplitude;
    amplitude *= gain;
    frequency *= lacunarity;
  }
  return sum / norm;
}

/* ------------------------------------------------------------------------- *
 * baked ambient occlusion (mirrors TerrainSystem._buildMesh's AO block)
 * ------------------------------------------------------------------------- */

/** ±2 and ±6 cell rings, in the same order the JS sums them. */
const RING_COUNT: i32 = 16;
const RING_DI: StaticArray<i32> = [2, -2, 0, 0, 2, -2, 2, -2, 6, -6, 0, 0, 6, -6, 6, -6];
const RING_DJ: StaticArray<i32> = [0, 0, 2, -2, 2, -2, -2, 2, 0, 0, 6, -6, 6, -6, -6, 6];

/** The wide ±14 cell (69 m) landform ring. */
const WIDE_COUNT: i32 = 8;
const WIDE_DI: StaticArray<i32> = [14, -14, 0, 0, 14, -14, 14, -14];
const WIDE_DJ: StaticArray<i32> = [0, 0, 14, -14, 14, -14, -14, 14];

/** JS Math.round: ties go toward +Infinity, not to even. */
function jsRound(v: f64): i32 {
  return i32(Math.floor(v + 0.5));
}

function clampIndex(v: i32, verts: i32): i32 {
  const last: i32 = verts - 1;
  return v < 0 ? 0 : v > last ? last : v;
}

/**
 * Darken every vertex colour by how far it sits below its neighbourhood.
 *
 * `verts` is VERTS (the grid is square). Heights are read from `bakeHeights`,
 * colours are read and written in place in `bakeColors`.
 */
export function bakeAO(verts: i32): void {
  if (verts < 1 || verts * verts > MAX_VERTS) return;

  for (let i: i32 = 0; i < verts; i += 1) {
    for (let j: i32 = 0; j < verts; j += 1) {
      const centre: f64 = f64(bakeHeights[i * verts + j]);

      let sum: f64 = 0.0;
      for (let r: i32 = 0; r < RING_COUNT; r += 1) {
        const gi: i32 = clampIndex(i + RING_DI[r], verts);
        const gj: i32 = clampIndex(j + RING_DJ[r], verts);
        sum += f64(bakeHeights[gi * verts + gj]);
      }
      const below: f64 = sum / f64(RING_COUNT) - centre;
      const tight: f64 = Math.max(1.0 - Math.max(0.0, below) * 0.055, 0.74);

      let wideSum: f64 = 0.0;
      for (let r: i32 = 0; r < WIDE_COUNT; r += 1) {
        const gi: i32 = clampIndex(i + WIDE_DI[r], verts);
        const gj: i32 = clampIndex(j + WIDE_DJ[r], verts);
        wideSum += f64(bakeHeights[gi * verts + gj]);
      }
      const wideBelow: f64 = wideSum / f64(WIDE_COUNT) - centre;
      const wide: f64 = Math.max(1.0 - Math.max(0.0, wideBelow) * 0.012, 0.82);

      // The JS reference stores the multiplier into a Float32Array before it is
      // applied, so the f64 product is rounded to f32 here too. Without this
      // cast the baked colours differ in the last bit of many vertices.
      const k: f64 = f64(f32(Math.min(1.0, tight * wide)));
      const index: i32 = (i * verts + j) * 3;
      bakeColors[index] = f32(f64(bakeColors[index]) * k);
      bakeColors[index + 1] = f32(f64(bakeColors[index + 1]) * k);
      bakeColors[index + 2] = f32(f64(bakeColors[index + 2]) * k);
    }
  }
}

/* ------------------------------------------------------------------------- *
 * trail corridor field (mirrors src/TrailField.js)
 *
 * For every grid vertex: the nearest resampled waypoint leg of every trail and
 * road that can possibly reach it, the inverse-distance blend of their graded
 * heights, and eight diffusion passes over that corridor. This is the one
 * generation pass whose cost is O(vertices × legs), so it is the one that most
 * benefits from leaving the JavaScript interpreter.
 *
 * The host packs the legs into the buffers below and reads the four result
 * grids back, so the whole sweep crosses the boundary six times, not once per
 * vertex.
 * ------------------------------------------------------------------------- */

const MAX_SEGMENTS: i32 = 16384;
const MAX_PATHS: i32 = 64;
/** x0, z0, dx, dz, lengthSq, h0, h1, width. */
const FLOATS_PER_SEGMENT: i32 = 8;

const tfSegments = new Float64Array(MAX_SEGMENTS * FLOATS_PER_SEGMENT);
const tfBounds = new Float64Array(MAX_PATHS * 4);
const tfSegStart = new Uint32Array(MAX_PATHS);
const tfSegCount = new Uint32Array(MAX_PATHS);

const tfDistance = new Float32Array(MAX_VERTS);
const tfHeight = new Float32Array(MAX_VERTS);
const tfCoreHeight = new Float32Array(MAX_VERTS);
const tfWidth = new Float32Array(MAX_VERTS);
const tfSmooth = new Float32Array(MAX_VERTS);

export function segmentAddress(): usize { return tfSegments.dataStart; }
export function boundsAddress(): usize { return tfBounds.dataStart; }
export function segStartAddress(): usize { return tfSegStart.dataStart; }
export function segCountAddress(): usize { return tfSegCount.dataStart; }
export function distanceAddress(): usize { return tfDistance.dataStart; }
export function heightAddress(): usize { return tfHeight.dataStart; }
export function coreHeightAddress(): usize { return tfCoreHeight.dataStart; }
export function widthAddress(): usize { return tfWidth.dataStart; }
export function maxSegments(): i32 { return MAX_SEGMENTS; }
export function maxPaths(): i32 { return MAX_PATHS; }

/**
 * |(a, b)| the way `Math.hypot` computes it: scale by the larger magnitude,
 * then root the sum of the squared normalised components. `sqrt(a*a + b*b)` is
 * not the same function — it overflows near 1e200 and rounds differently on
 * more than a third of the inputs the corridor sweep actually produces, which
 * would grade a different road on a wasm client than on a JS one.
 */
function hypot2(a: f64, b: f64): f64 {
  const x: f64 = Math.abs(a);
  const y: f64 = Math.abs(b);
  const m: f64 = x > y ? x : y;
  if (!isFinite(m) || m == 0.0) return m;
  const n1: f64 = a / m;
  const n2: f64 = b / m;
  return m * Math.sqrt(n1 * n1 + n2 * n2);
}

export function buildTrailField(
  verts: i32,
  halfSize: f64,
  element: f64,
  blendRadius: f64,
  pathCount: i32,
): void {
  if (verts < 2 || verts * verts > MAX_VERTS) return;
  if (pathCount < 0 || pathCount > MAX_PATHS) return;
  const limit: f32 = f32(blendRadius);

  for (let j: i32 = 0; j < verts; j += 1) {
    const z: f64 = -halfSize + f64(j) * element;
    for (let i: i32 = 0; i < verts; i += 1) {
      const x: f64 = -halfSize + f64(i) * element;
      const index: i32 = i * verts + j;

      let nearest: f64 = f64.POSITIVE_INFINITY;
      let found: bool = false;
      let nearestHeight: f64 = 0.0;
      let nearestWidth: f64 = 3.0;
      let heightSum: f64 = 0.0;
      let weightSum: f64 = 0.0;

      for (let p: i32 = 0; p < pathCount; p += 1) {
        const b: i32 = p * 4;
        if (
          x < tfBounds[b] || x > tfBounds[b + 1]
          || z < tfBounds[b + 2] || z > tfBounds[b + 3]
        ) continue;
        const start: i32 = i32(tfSegStart[p]);
        const count: i32 = i32(tfSegCount[p]);
        for (let s: i32 = 0; s < count; s += 1) {
          const o: i32 = (start + s) * FLOATS_PER_SEGMENT;
          const x0: f64 = tfSegments[o];
          const z0: f64 = tfSegments[o + 1];
          const dx: f64 = tfSegments[o + 2];
          const dz: f64 = tfSegments[o + 3];
          const lengthSq: f64 = tfSegments[o + 4];

          let t: f64 = ((x - x0) * dx + (z - z0) * dz) / lengthSq;
          if (t < 0.0) t = 0.0;
          else if (t > 1.0) t = 1.0;

          const d: f64 = hypot2(x - (x0 + dx * t), z - (z0 + dz * t));
          if (d > blendRadius && d >= nearest) continue;

          const h0: f64 = tfSegments[o + 5];
          const h1: f64 = tfSegments[o + 6];
          const h: f64 = h0 + (h1 - h0) * t;
          if (d < nearest) {
            nearest = d;
            found = true;
            nearestHeight = h;
            nearestWidth = tfSegments[o + 7];
          }
          if (d < blendRadius) {
            const w: f64 = 1.0 / ((d + 2.0) * (d + 2.0));
            heightSum += h * w;
            weightSum += w;
          }
        }
      }

      tfDistance[index] = found ? f32(nearest) : f32(1e9);
      tfHeight[index] = f32(weightSum > 0.0 ? heightSum / weightSum : nearestHeight);
      tfCoreHeight[index] = f32(nearestHeight);
      tfWidth[index] = f32(nearestWidth);
    }
  }

  // Start from the nearest authored grade, then diffuse only the corridor.
  const cells: i32 = verts * verts;
  for (let k: i32 = 0; k < cells; k += 1) {
    tfHeight[k] = tfCoreHeight[k];
    tfSmooth[k] = tfCoreHeight[k];
  }
  for (let pass: i32 = 0; pass < 8; pass += 1) {
    for (let i: i32 = 1; i < verts - 1; i += 1) {
      for (let j: i32 = 1; j < verts - 1; j += 1) {
        const index: i32 = i * verts + j;
        if (tfDistance[index] >= limit) continue;
        let sum: f64 = f64(tfHeight[index]) * 2.0;
        let weight: f64 = 2.0;
        const n0: i32 = index - verts;
        const n1: i32 = index + verts;
        const n2: i32 = index - 1;
        const n3: i32 = index + 1;
        if (tfDistance[n0] < limit) { sum += f64(tfHeight[n0]); weight += 1.0; }
        if (tfDistance[n1] < limit) { sum += f64(tfHeight[n1]); weight += 1.0; }
        if (tfDistance[n2] < limit) { sum += f64(tfHeight[n2]); weight += 1.0; }
        if (tfDistance[n3] < limit) { sum += f64(tfHeight[n3]); weight += 1.0; }
        tfSmooth[index] = f32(sum / weight);
      }
    }
    for (let k: i32 = 0; k < cells; k += 1) tfHeight[k] = tfSmooth[k];
  }
}
