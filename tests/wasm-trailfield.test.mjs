/* ============================================================================
 * WebAssembly trail-corridor field — bit-parity test
 *
 * `TerrainSystem._buildTrailField` is the boot's most expensive loop: for every
 * grid vertex it tests every resampled waypoint leg of every trail and road.
 * It now runs in `terrain-core.wasm`, and the world is only still deterministic
 * (`PROJECT.md` invariant 11) if the module produces the *same bits* as the
 * reference in `src/TrailField.js`.
 *
 * `hypot2` is checked separately because it replaces `Math.hypot` on both
 * paths: the engine's own algorithm is reimplemented so every browser grades
 * the same road, and `sqrt(a*a + b*b)` must not be used — it rounds differently
 * on more than a third of this domain's inputs.
 *
 * Run: node tests/wasm-trailfield.test.mjs
 * ========================================================================== */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { createTerrainCore } from '../src/TerrainCore.js';
import { buildTrailFieldReference, hypot2 } from '../src/TrailField.js';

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
check('module exports the trail-field entry points',
  typeof core.buildTrailField === 'function' && core.trailFieldCount === 0);

/* ---- hypot2 is the engine's hypot, not sqrt(a² + b²) ------------------- */

{
  let state = 0x9e3779b9;
  const random = () => {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    return state / 0x7fffffff;
  };
  let mismatch = null;
  let sqrtMismatch = 0;
  for (let i = 0; i < 200000; i += 1) {
    const scale = 10 ** (Math.floor(random() * 12) - 6);
    const a = (random() * 2 - 1) * scale;
    const b = (random() * 2 - 1) * scale;
    const ref = Math.hypot(a, b);
    if (!Object.is(ref, hypot2(a, b))) mismatch ??= { a, b, ref, got: hypot2(a, b) };
    if (!Object.is(ref, Math.sqrt(a * a + b * b))) sqrtMismatch += 1;
  }
  check('hypot2 matches Math.hypot bit for bit', mismatch === null,
    mismatch ? JSON.stringify(mismatch) : '');
  // Guards the reason hypot2 exists at all: plain Pythagoras is not the same
  // function once the operands leave the friendly range.
  check('plain sqrt(a²+b²) is not a substitute for Math.hypot', sqrtMismatch > 0,
    `it agreed on all 200000 samples`);
  check('hypot2 keeps ordinary distances exact', Object.is(hypot2(3, 4), 5));
}

/* ---- the corridor field itself ---------------------------------------- */

const VERTS = 137;
const HALF = 256;
const ELEMENT = (HALF * 2) / (VERTS - 1);
const BLEND = 16;

let seed = 20261113;
const next = () => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 4294967296;
};

/**
 * Paths shaped like the real ones: long resampled polylines with a few
 * duplicated waypoints (the resampler can emit them, and both implementations
 * must skip the same zero-length legs) and one path entirely outside the grid.
 */
function makeWorld(pathCount, pointsPerPath) {
  const paths = [];
  const heights = [];
  const widths = [];
  const bounds = [];
  for (let p = 0; p < pathCount; p += 1) {
    const path = [];
    const grades = [];
    const width = 2.5 + p * 0.7;
    let x = -HALF + next() * (HALF * 2 * 0.8);
    let z = -HALF + next() * (HALF * 2 * 0.8);
    let heading = next() * Math.PI * 2;
    for (let k = 0; k < pointsPerPath; k += 1) {
      path.push([x, z]);
      grades.push(3 + 11 * Math.sin(x * 0.004 + p) + 2 * next());
      if (k === 9 && p % 2 === 0) {
        // A duplicated waypoint: a degenerate leg for both implementations.
        path.push([x, z]);
        grades.push(grades[k]);
      }
      heading += (next() - 0.5) * 0.4;
      x += Math.cos(heading) * 7.5;
      z += Math.sin(heading) * 7.5;
    }
    paths.push(path);
    heights.push(grades);
    widths.push(width);

    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const [px, pz] of path) {
      if (px < minX) minX = px;
      if (px > maxX) maxX = px;
      if (pz < minZ) minZ = pz;
      if (pz > maxZ) maxZ = pz;
    }
    const margin = width + BLEND;
    bounds.push({
      minX: minX - margin, maxX: maxX + margin, minZ: minZ - margin, maxZ: maxZ + margin,
    });
  }
  return { paths, heights, widths, bounds };
}

async function compare(name, world) {
  const input = {
    ...world,
    verts: VERTS,
    halfSize: HALF,
    element: ELEMENT,
    blendRadius: BLEND,
  };
  const reference = await buildTrailFieldReference(input);
  const built = core.buildTrailField(input);
  check(`${name}: module produced a field`, built !== null);
  if (!built) return null;

  let firstDiff = null;
  for (const key of ['distance', 'height', 'coreHeight', 'width']) {
    const a = reference[key];
    const b = built[key];
    if (a.length !== b.length) {
      check(`${name}: ${key} length`, false, `${a.length} vs ${b.length}`);
      continue;
    }
    let differing = 0;
    for (let i = 0; i < a.length; i += 1) {
      if (!Object.is(a[i], b[i])) {
        differing += 1;
        firstDiff ??= { key, i, js: a[i], wasm: b[i] };
      }
    }
    check(`${name}: ${key} bit-identical (${a.length} values)`, differing === 0,
      differing ? `${differing} differ, first ${JSON.stringify(firstDiff)}` : '');
  }
  return built;
}

const small = await compare('two paths', makeWorld(2, 24));
const five = await compare('five paths, duplicate legs', makeWorld(5, 40));
const many = await compare('eleven paths', makeWorld(11, 60));

/* ---- field semantics --------------------------------------------------- */

if (five) {
  // The corner is far from every synthetic path: the sentinel, not a real
  // distance, is what tells generation "no corridor here".
  const corner = five.distance[0];
  check('unreached vertices carry the 1e9 sentinel', corner === 1e9, `got ${corner}`);

  let reachable = 0;
  let maxDistance = 0;
  for (let i = 0; i < five.distance.length; i += 1) {
    if (five.distance[i] < 1e9) {
      reachable += 1;
      maxDistance = Math.max(maxDistance, five.distance[i]);
    }
  }
  check('corridor reach is plausible', reachable > 0 && maxDistance < 400,
    `${reachable} vertices, max ${maxDistance}`);

  let widthsOk = true;
  for (let i = 0; i < five.width.length; i += 1) {
    if (five.width[i] < 2.5 || five.width[i] > 3.2 + 4 * 0.7) widthsOk = false;
  }
  check('width grid carries authored widths', widthsOk);

  // The diffusion pass must move the graded corridor away from the raw
  // nearest-grade copy wherever two paths run close together.
  let smoothed = 0;
  for (let i = 0; i < five.height.length; i += 1) {
    if (!Object.is(five.height[i], five.coreHeight[i])) smoothed += 1;
  }
  check('grade diffusion ran', smoothed > 0, `${smoothed} vertices blended`);
}

/* ---- refusals ---------------------------------------------------------- */

{
  const oversize = core.buildTrailField({
    paths: [[[0, 0], [1, 1]]],
    heights: [[0, 1]],
    widths: [3],
    bounds: [{ minX: -1, maxX: 2, minZ: -1, maxZ: 2 }],
    verts: 2000,
    halfSize: 100,
    element: 0.1,
    blendRadius: 16,
  });
  check('a grid larger than the module scratch is refused', oversize === null);

  const shortGrades = core.buildTrailField({
    paths: [[[0, 0], [1, 1], [2, 2]]],
    heights: [[0, 1]],
    widths: [3],
    bounds: [{ minX: -1, maxX: 2, minZ: -1, maxZ: 2 }],
    verts: 8,
    halfSize: 4,
    element: 1,
    blendRadius: 2,
  });
  check('a grade array shorter than its path is refused', shortGrades === null);
}

/* ---- report ------------------------------------------------------------ */

if (failures.length) {
  console.error(`\n${failures.length} FAILED of ${passed + failures.length}:`);
  for (const failure of failures) console.error(`  ✗ ${failure}`);
  process.exit(1);
}
console.log(`wasm trail field: ${passed} checks passed`);
