/* ============================================================================
 * TrailField — the nearest-track corridor field, in WebAssembly
 *
 * `_buildTrailField` used to be the heaviest JavaScript loop in the boot: for
 * every one of the 417 × 417 grid vertices it walks every resampled waypoint
 * leg of every trail and road (tens of millions of segment tests), then runs
 * eight diffusion passes over the graded corridor. It is pure f64 maths over
 * flat arrays, so it belongs in `terrain-core.wasm` beside the noise and the
 * baked occlusion.
 *
 * `hypot2` is not `Math.sqrt(a*a + b*b)`: that overflows on large values and
 * rounds differently from `Math.hypot`, and a different distance is a different
 * road. It is the engine's own scale-then-root algorithm, written out so the
 * JavaScript fallback and the module perform the same operations in the same
 * order on every browser instead of trusting each engine's `Math.hypot`.
 * `tests/wasm-trailfield.test.mjs` asserts bit equality between the two.
 * ========================================================================== */

import { terrainCore } from './TerrainCore.js';

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const lerp = (a, b, t) => a + (b - a) * t;

/**
 * `Math.hypot(a, b)` without depending on the engine's implementation.
 * Matches V8's scale-then-root algorithm bit for bit (asserted in the test);
 * both inputs are finite in this domain, which is why the NaN/infinity
 * corners collapse to simply returning the larger magnitude.
 */
export function hypot2(a, b) {
  const x = Math.abs(a);
  const y = Math.abs(b);
  const m = x > y ? x : y;
  if (!Number.isFinite(m) || m === 0) return m;
  const n1 = a / m;
  const n2 = b / m;
  return m * Math.sqrt(n1 * n1 + n2 * n2);
}

/**
 * JavaScript reference implementation — the fallback, and the definition the
 * WebAssembly kernel is checked against.
 *
 * Inputs mirror `TerrainSystem`'s own fields:
 *   paths[j]    = [[x, z], …] resampled waypoints
 *   heights[j]  = graded height per waypoint, same length
 *   widths[j]   = corridor width
 *   bounds[j]   = { minX, maxX, minZ, maxZ } with the blend margin already added
 * `onRow` is awaited between grid rows so a slow machine can still paint the
 * loader; the wasm path finishes inside one task.
 */
export async function buildTrailFieldReference({
  paths, heights, widths, bounds, verts, halfSize, element, blendRadius, onRow,
}) {
  const count = verts * verts;
  const distance = new Float32Array(count);
  const height = new Float32Array(count);
  const coreHeight = new Float32Array(count);
  const width = new Float32Array(count);
  const BLEND_RADIUS = blendRadius;
  const outWidths = widths;

  for (let j = 0; j < verts; j += 1) {
    if (onRow) await onRow();
    const z = -halfSize + j * element;
    for (let i = 0; i < verts; i += 1) {
      const x = -halfSize + i * element;
      const index = i * verts + j;
      let nearest = Infinity;
      let nearestHeight = 0;
      let nearestWidth = 3;
      let heightSum = 0;
      let weightSum = 0;

      for (let p = 0; p < paths.length; p += 1) {
        const box = bounds[p];
        if (x < box.minX || x > box.maxX || z < box.minZ || z > box.maxZ) continue;
        const path = paths[p];
        const grades = heights[p];
        for (let k = 1; k < path.length; k += 1) {
          const [x0, z0] = path[k - 1];
          const [x1, z1] = path[k];
          const dx = x1 - x0;
          const dz = z1 - z0;
          const lengthSq = dx * dx + dz * dz;
          if (lengthSq < 1e-6) continue;
          const t = clamp01(((x - x0) * dx + (z - z0) * dz) / lengthSq);
          const d = hypot2(x - (x0 + dx * t), z - (z0 + dz * t));
          if (d > BLEND_RADIUS && d >= nearest) continue;
          const h = lerp(grades[k - 1], grades[k], t);
          if (d < nearest) {
            nearest = d;
            nearestHeight = h;
            nearestWidth = outWidths[p] ?? 3;
          }
          if (d < BLEND_RADIUS) {
            const w = 1 / ((d + 2) * (d + 2));
            heightSum += h * w;
            weightSum += w;
          }
        }
      }

      distance[index] = nearest === Infinity ? 1e9 : nearest;
      height[index] = weightSum > 0 ? heightSum / weightSum : nearestHeight;
      coreHeight[index] = nearestHeight;
      width[index] = nearestWidth;
    }
  }

  height.set(coreHeight);
  const smoothHeight = new Float32Array(height);
  for (let pass = 0; pass < 8; pass += 1) {
    for (let i = 1; i < verts - 1; i += 1) {
      for (let j = 1; j < verts - 1; j += 1) {
        const index = i * verts + j;
        if (distance[index] >= BLEND_RADIUS) continue;
        let sum = height[index] * 2;
        let weight = 2;
        const neighbours = [index - verts, index + verts, index - 1, index + 1];
        for (const neighbour of neighbours) {
          if (distance[neighbour] >= BLEND_RADIUS) continue;
          sum += height[neighbour];
          weight += 1;
        }
        smoothHeight[index] = sum / weight;
      }
    }
    height.set(smoothHeight);
  }

  return { distance, height, coreHeight, width, backend: 'js' };
}

/**
 * Build the field the fast way: the WebAssembly kernel when it is loaded, the
 * reference above otherwise. Always the same bits, so a client without wasm
 * grades the same roads.
 */
export async function buildTrailField(field) {
  if (terrainCore) {
    const packed = terrainCore.buildTrailField(field);
    if (packed) return packed;
  }
  return buildTrailFieldReference(field);
}
