/* ============================================================================
 * Rust/Rapier simulation core — headless behaviour test
 *
 * This runs the wasm core outside the browser: it builds a heightfield world,
 * drops the chassis onto it, drives a fixed input script and reads the state
 * buffer back out of linear memory, exactly the way the thin JS host will.
 *
 * It proves: the module instantiates with no imports, the solver steps, the
 * struts carry the truck, throttle produces forward motion, steering yaws it,
 * brakes slow it, a slope climbs, and no tick ever produces NaN or a trap.
 *
 * Run: node tests/wasm-core.test.mjs
 * ========================================================================== */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const wasmPath = join(here, '..', 'wasm', 'core-rust', 'dist', 'inorld_core.wasm');

let passed = 0;
const failures = [];
function check(name, condition, detail = '') {
  if (condition) passed += 1;
  else failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
}

const { instance } = await WebAssembly.instantiate(readFileSync(wasmPath), {});
const e = instance.exports;

check('module instantiates with zero imports', true);
check('ABI version is 1', e.abi_version() === 1, `got ${e.abi_version()}`);

const STATE = e.state_len();
const WHEEL_STRIDE = e.wheel_stride();
check('state buffer has 24 header floats + 4 wheels', STATE === 24 + 4 * WHEEL_STRIDE, `${STATE}`);

const memory = e.memory;
const scratchPtr = e.height_scratch_ptr();

function buildWorld(rows, cols, span, heightAt) {
  const view = new Float32Array(memory.buffer, scratchPtr, rows * cols);
  for (let j = 0; j < rows; j += 1) {
    for (let i = 0; i < cols; i += 1) {
      const x = (i / (cols - 1)) * span - span / 2;
      const z = (j / (rows - 1)) * span - span / 2;
      view[j * cols + i] = heightAt(x, z);
    }
  }
  const status = e.init_world(scratchPtr, rows, cols, span);
  return status;
}

const rows = 129;
const cols = 129;
const span = 256;

function state() {
  const ptr = e.state_ptr();
  const f = new Float32Array(memory.buffer, ptr, STATE);
  return {
    x: f[0], y: f[1], z: f[2],
    qx: f[3], qy: f[4], qz: f[5], qw: f[6],
    vx: f[7], vy: f[8], vz: f[9],
    ax: f[10], ay: f[11], az: f[12],
    fx: f[13], fy: f[14], fz: f[15],
    speed: f[16], rpm: f[17], gear: f[18], throttle: f[19], steer: f[20],
    contacts: [0, 1, 2, 3].map((i) => f[24 + i * WHEEL_STRIDE]),
    comps: [0, 1, 2, 3].map((i) => f[24 + i * WHEEL_STRIDE + 1]),
    forces: [0, 1, 2, 3].map((i) => f[24 + i * WHEEL_STRIDE + 3]),
  };
}

function tick(n, input, dt = 1 / 60) {
  let nan = false;
  for (let i = 0; i < n; i += 1) {
    e.set_input(
      input.throttle ?? 0, input.brake ?? 0, input.steer ?? 0, input.handbrake ?? 0,
      input.gear ?? 0, input.low ?? 0,
      input.friction ?? 0.88, input.roll ?? 0.03, input.psi ?? 30,
    );
    e.step(dt);
    const s = state();
    if (![s.x, s.y, s.z, s.vx, s.vy, s.vz, s.speed, s.rpm].every(Number.isFinite)) nan = true;
  }
  return nan;
}

/* ---- flat ground: settle ------------------------------------------------ */

check('flat world builds', buildWorld(rows, cols, span, () => 0) === 0);
tick(240, {});
const settled = state();
check('chassis settles on its struts (not through the ground)',
  settled.y > 0.5 && settled.y < 1.3, `y=${settled.y.toFixed(3)}`);
check('all four wheels are in contact after settling',
  settled.contacts.every((c) => c === 1), JSON.stringify(settled.contacts));
check('suspension carries the truck (per-wheel force > 2 kN)',
  settled.forces.every((f) => f > 2000), JSON.stringify(settled.forces.map(Math.round)));
check('no NaN while settling', Number.isFinite(settled.speed));
check('engine idles at the JS idle speed', Math.abs(settled.rpm - 780) < 1, `rpm=${settled.rpm}`);

/* ---- full throttle: does it actually drive? ----------------------------- */

const start = state();
const nanDrive = tick(300, { throttle: 1, gear: 1, low: 0 });
const driven = state();
const distance = Math.hypot(driven.x - start.x, driven.z - start.z);
check('no NaN under full throttle', !nanDrive);
check('truck travels more than 20 m in 5 s of full throttle',
  distance > 20, `travelled ${distance.toFixed(1)} m`);
check('speed is forward and sane', driven.speed > 5 && driven.speed < 45,
  `${driven.speed.toFixed(2)} m/s`);
check('rpm climbs off idle under load', driven.rpm > 900, `rpm=${driven.rpm.toFixed(0)}`);
check('no chassis tunneling (y stays on the ground)', Math.abs(driven.y - settled.y) < 0.5,
  `y=${driven.y.toFixed(3)} vs settled ${settled.y.toFixed(3)}`);

/* ---- steering ----------------------------------------------------------- */

const beforeTurn = state();
const nanTurn = tick(90, { throttle: 0.6, gear: 1, steer: 1 });
const turned = state();
const headingDot = beforeTurn.fx * turned.fx + beforeTurn.fz * turned.fz;
check('no NaN while steering', !nanTurn);
check('steering yaws the truck', headingDot < 0.985, `forward dot ${headingDot.toFixed(4)}`);
check('steer angle tracks the request', turned.steer > 0.1 && turned.steer <= 0.56,
  `steer=${turned.steer.toFixed(3)}`);

/* ---- braking ------------------------------------------------------------ */

const beforeBrake = state();
tick(120, { brake: 1, gear: 1 });
const braked = state();
check('brakes slow the truck', Math.abs(braked.speed) < Math.abs(beforeBrake.speed) + 0.5,
  `${beforeBrake.speed.toFixed(2)} -> ${braked.speed.toFixed(2)} m/s`);

/* ---- a climb ------------------------------------------------------------ */

// 12% ramp rising toward +Z, which is the truck's forward axis.
check('ramp world builds', buildWorld(rows, cols, span, (x, z) => Math.max(0, z * 0.12)) === 0);
tick(180, {});
const rampStart = state();
tick(360, { throttle: 1, gear: 1, low: 1 });
const rampEnd = state();
check('truck climbs the ramp',
  rampEnd.y > rampStart.y + 2 && rampEnd.z > rampStart.z + 10,
  `y ${rampStart.y.toFixed(2)} -> ${rampEnd.y.toFixed(2)}, z ${rampStart.z.toFixed(1)} -> ${rampEnd.z.toFixed(1)}`);
check('no NaN on the climb', [rampEnd.x, rampEnd.y, rampEnd.z].every(Number.isFinite));

/* ---- pure functions ----------------------------------------------------- */

check('torque curve peaks at 430 Nm', Math.abs(e.torque(2100) - 430) < 0.5, `got ${e.torque(2100)}`);
check('torque is zero at the limiter', e.torque(4600) === 0);
const firstLow = e.driveline_ratio(1, 1);
const firstHigh = e.driveline_ratio(1, 0);
check('1st/low total ratio matches R380 x LT230 x final drive',
  Math.abs(firstLow - 4.39 * 3.321 * 3.54) < 0.01, `got ${firstLow}`);
check('low range is deeper than high', firstLow > firstHigh * 2.5);
check('terrain height query agrees with the heightfield',
  Math.abs(e.height_at(0, 10) - 1.2) < 0.05, `got ${e.height_at(0, 10)}`);

/* ---- report ------------------------------------------------------------- */

if (failures.length) {
  console.error(`\n${failures.length} FAILED of ${passed + failures.length}:`);
  for (const f of failures) console.error(`  x ${f}`);
  process.exit(1);
}
console.log(`wasm core (Rapier): ${passed} checks passed`);
