/* ============================================================================
 * WebAssembly terrain core — bit-parity test
 *
 * The world is deterministic (`PROJECT.md` invariant 11): two clients, a save
 * and a replay must agree on the ground. Moving generation into wasm is only
 * safe if the module produces the *same bits* as the JavaScript reference, so
 * this test compares them exactly — `Object.is`, not a tolerance — over the
 * real grid size and real seed.
 *
 * Run: node tests/wasm-terrain.test.mjs
 * ========================================================================== */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { createTerrainCore } from '../src/TerrainCore.js';
import { mulberry32, makeNoise2D, fbm, bakeAmbientOcclusion } from '../src/Noise.js';

const here = dirname(fileURLToPath(import.meta.url));
const wasmPath = join(here, '..', 'src', 'wasm', 'terrain-core.wasm');

let passed = 0;
const failures = [];
function check(name, condition, detail = '') {
  if (condition) {
    passed += 1;
  } else {
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
  }
}

const core = createTerrainCore(readFileSync(wasmPath));
check('module exports the core API', core.backend === 'wasm');

/* ---- noise: tables, values, fBm ---------------------------------------- */

const SEEDS = [20261113, 1337, 0, 0xffffffff, 0x9e3779b9];
const SAMPLES = 4000;

for (const seed of SEEDS) {
  const wasmNoise = core.makeNoise(seed);
  const jsNoise = makeNoise2D(seed);
  const random = mulberry32(seed ^ 0x5bf03635);

  let worstNoise = 0;
  let noiseMismatch = null;
  for (let i = 0; i < SAMPLES; i += 1) {
    // Mixed magnitudes: metres (large), the atlas design space (tens) and the
    // fine scatter frequencies (~0.03) are all used by real landforms.
    const x = (random() * 2 - 1) * 1200;
    const y = (random() * 2 - 1) * 1200;
    const a = wasmNoise(x, y);
    const b = jsNoise(x, y);
    if (!Object.is(a, b)) {
      noiseMismatch ??= { x, y, a, b };
      worstNoise = Math.max(worstNoise, Math.abs(a - b));
    }
  }
  check(`noise2d bit-identical (seed ${seed})`, noiseMismatch === null,
    noiseMismatch ? `first at (${noiseMismatch.x}, ${noiseMismatch.y}): wasm ${noiseMismatch.a} vs js ${noiseMismatch.b}` : '');

  for (const octaves of [2, 3, 4, 5]) {
    let fbmMismatch = null;
    for (let i = 0; i < 600; i += 1) {
      const x = random() * 300 - 150;
      const y = random() * 300 - 150;
      const a = fbm(wasmNoise, x, y, octaves);
      const b = fbm(jsNoise, x, y, octaves);
      if (!Object.is(a, b)) {
        fbmMismatch ??= { x, y, a, b };
      }
    }
    check(`fbm bit-identical, ${octaves} octaves (seed ${seed})`, fbmMismatch === null,
      fbmMismatch ? `(${fbmMismatch.x}, ${fbmMismatch.y}): wasm ${fbmMismatch.a} vs js ${fbmMismatch.b}` : '');
  }
}

/* ---- a real heightfield, through the world's own seed ------------------ */

const VERTS = 417; // 416 cells over 2048 m: the shipped grid
const heights = new Float32Array(VERTS * VERTS);
{
  const noiseA = core.makeNoise(20261113);
  const jsA = makeNoise2D(20261113);
  const random = mulberry32(7);
  let mismatch = 0;
  for (let v = 0; v < heights.length; v += 1) {
    const x = (random() * 2 - 1) * 1024;
    const z = (random() * 2 - 1) * 1024;
    const a = fbm(noiseA, x * 0.005, z * 0.005, 4);
    heights[v] = 7 + a * 20;
    if (!Object.is(a, fbm(jsA, x * 0.005, z * 0.005, 4))) mismatch += 1;
  }
  check('full-grid heights bit-identical', mismatch === 0, `${mismatch} of ${heights.length} vertices differ`);
}

/* ---- baked occlusion over the real grid -------------------------------- */

{
  const baseColors = new Float32Array(VERTS * VERTS * 3);
  const random = mulberry32(99);
  for (let i = 0; i < baseColors.length; i += 1) baseColors[i] = random();

  const jsColors = new Float32Array(baseColors);
  bakeAmbientOcclusion(heights, jsColors, VERTS);

  const wasmColors = new Float32Array(baseColors);
  check('bakeAO accepts the shipped grid', core.bakeAO(heights, wasmColors, VERTS) === true);

  let diff = 0;
  let firstAt = -1;
  let worst = 0;
  for (let i = 0; i < jsColors.length; i += 1) {
    if (!Object.is(jsColors[i], wasmColors[i])) {
      diff += 1;
      if (firstAt < 0) firstAt = i;
      worst = Math.max(worst, Math.abs(jsColors[i] - wasmColors[i]));
    }
  }
  check('bakeAO bit-identical', diff === 0,
    `${diff} of ${jsColors.length} channels differ, first at ${firstAt}, worst ${worst}`);
  check('bakeAO actually darkened the ground', wasmColors[0] < baseColors[0] || wasmColors[7] < baseColors[7]);

  // A grid one vertex larger than the module's scratch must be refused, not
  // silently corrupted.
  check('bakeAO refuses an oversized grid', core.bakeAO(heights, wasmColors, 500) === false);
}

/* ---- the module is self-contained -------------------------------------- */

{
  const bytes = readFileSync(wasmPath);
  check('wasm binary is small enough to ship', bytes.length < 64 * 1024, `${bytes.length} bytes`);
  check('wasm magic header', bytes[0] === 0x00 && bytes[1] === 0x61 && bytes[2] === 0x73 && bytes[3] === 0x6d);
}

/* ---- report ------------------------------------------------------------ */

if (failures.length) {
  console.error(`wasm terrain core: ${passed} passed, ${failures.length} FAILED`);
  for (const failure of failures) console.error(`  ✗ ${failure}`);
  process.exit(1);
}
console.log(`wasm terrain core: ${passed} checks passed, bit-identical to the JavaScript reference`);
