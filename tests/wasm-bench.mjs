/* ============================================================================
 * WebAssembly terrain core — cost of the port, measured
 *
 * The claim "wasm is faster" is worth nothing without numbers on this machine,
 * so this prints the two backends side by side on exactly the work generation
 * does: fBm samples with the real landform frequencies, and the baked occlusion
 * sweep over the shipped 417² grid.
 *
 * Run: node tests/wasm-bench.mjs
 * ========================================================================== */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { createTerrainCore } from '../src/TerrainCore.js';
import { mulberry32, makeNoise2D, fbm } from '../src/Noise.js';

const here = dirname(fileURLToPath(import.meta.url));
const core = createTerrainCore(readFileSync(join(here, '..', 'src', 'wasm', 'terrain-core.wasm')));

const SEED = 20261113;
const wasmNoise = core.makeNoise(SEED);
const jsNoise = makeNoise2D(SEED);

// A fixed sample set, so both backends do identical work.
const SAMPLES = 400000;
const points = new Float64Array(SAMPLES * 2);
{
  const random = mulberry32(20261207);
  for (let i = 0; i < points.length; i += 1) points[i] = (random() * 2 - 1) * 1024;
}

// fBm at the frequencies the valley's own `_baseHeight` uses.
const FREQ = 0.0052;

function runFbm(noise) {
  let sink = 0;
  for (let i = 0; i < SAMPLES; i += 1) {
    sink += fbm(noise, points[i * 2] * FREQ, points[i * 2 + 1] * FREQ, 4);
  }
  return sink;
}

function time(label, fn, repeats = 3) {
  fn(); // warm
  let best = Infinity;
  for (let r = 0; r < repeats; r += 1) {
    const t0 = performance.now();
    fn();
    best = Math.min(best, performance.now() - t0);
  }
  console.log(`  ${label.padEnd(34)} ${best.toFixed(1).padStart(8)} ms`);
  return best;
}

console.log(`fBm, 4 octaves, ${SAMPLES.toLocaleString()} samples`);
const jsFbm = time('JavaScript reference', () => runFbm(jsNoise));
const wasmFbm = time('WebAssembly core', () => runFbm(wasmNoise));
console.log(`  → x${(jsFbm / wasmFbm).toFixed(2)} faster in wasm\n`);

const VERTS = 417;
const heights = new Float32Array(VERTS * VERTS);
{
  const random = mulberry32(11);
  for (let i = 0; i < heights.length; i += 1) heights[i] = random() * 60;
}
const colorsA = new Float32Array(VERTS * VERTS * 3).fill(0.6);
const colorsB = new Float32Array(colorsA);

console.log(`baked occlusion, ${VERTS}² vertices (the shipped grid)`);
const { bakeAmbientOcclusion } = await import('../src/Noise.js');
const jsAo = time('JavaScript reference', () => bakeAmbientOcclusion(heights, colorsA, VERTS), 2);
const wasmAo = time('WebAssembly core', () => core.bakeAO(heights, colorsB, VERTS), 2);
console.log(`  → x${(jsAo / wasmAo).toFixed(2)} faster in wasm`);

let same = true;
for (let i = 0; i < colorsA.length; i += 1) {
  if (!Object.is(colorsA[i], colorsB[i])) { same = false; break; }
}
console.log(`  → results bit-identical: ${same ? 'yes' : 'NO'}`);
if (!same) process.exit(1);

/* ---- trail-corridor field ---------------------------------------------- */

// Shaped like a world's road network: eleven resampled polylines of forty
// waypoints (≈430 legs) over the shipped grid. This is the O(vertices × legs)
// pass, not a sample loop, so it is the one that dominates a real boot.
{
  const { buildTrailFieldReference } = await import('../src/TrailField.js');
  const HALF = 1024;
  const ELEMENT = (HALF * 2) / (VERTS - 1);
  const BLEND = 16;
  const paths = [];
  const grades = [];
  const widths = [];
  const bounds = [];
  let s = 424242;
  const next = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
  for (let p = 0; p < 11; p += 1) {
    const path = [];
    const heights = [];
    const width = 2.5 + p * 0.7;
    let x = (next() * 2 - 1) * 700;
    let z = (next() * 2 - 1) * 700;
    let heading = next() * Math.PI * 2;
    for (let k = 0; k < 40; k += 1) {
      path.push([x, z]);
      heights.push(4 + 14 * Math.sin(x * 0.003 + p) + next());
      heading += (next() - 0.5) * 0.35;
      x += Math.cos(heading) * 28;
      z += Math.sin(heading) * 28;
    }
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (const [px, pz] of path) {
      if (px < minX) minX = px;
      if (px > maxX) maxX = px;
      if (pz < minZ) minZ = pz;
      if (pz > maxZ) maxZ = pz;
    }
    paths.push(path);
    grades.push(heights);
    widths.push(width);
    bounds.push({
      minX: minX - width - BLEND, maxX: maxX + width + BLEND,
      minZ: minZ - width - BLEND, maxZ: maxZ + width + BLEND,
    });
  }

  const input = { paths, heights: grades, widths, bounds, verts: VERTS, halfSize: HALF, element: ELEMENT, blendRadius: BLEND };
  console.log(`\ntrail corridor field, ${VERTS}² vertices, 11 paths (${11 * 39} legs)`);
  const jsField = time('JavaScript reference', () => buildTrailFieldReference(input), 1);
  const wasmField = time('WebAssembly core', () => core.buildTrailField(input), 2);
  console.log(`  → x${(jsField / wasmField).toFixed(2)} faster in wasm`);

  const a = await buildTrailFieldReference(input);
  const b = core.buildTrailField(input);
  let identical = true;
  for (const key of ['distance', 'height', 'coreHeight', 'width']) {
    for (let i = 0; i < a[key].length; i += 1) {
      if (!Object.is(a[key][i], b[key][i])) { identical = false; break; }
    }
  }
  console.log(`  → results bit-identical: ${identical ? 'yes' : 'NO'}`);
  if (!identical) process.exit(1);
}
