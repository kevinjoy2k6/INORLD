/* Focused validation for the pure R380/LT230 controller.
 *
 * Run: node tests/defender-drivetrain.test.mjs
 *
 * Nothing here touches THREE, CANNON or the DOM: the controller is a state
 * machine, so the whole specification can be checked in plain Node.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  DefenderDrivetrain,
  DRIVETRAIN_GEARS,
  DRIVETRAIN_RANGES,
  DRIVETRAIN_TIMING,
  LT230_RATIOS,
  R380_FORWARD,
  R380_REVERSE,
} from '../src/DefenderDrivetrain.js';

/* Baseline overall ratios of the gearbox currently in OffroadVehicle.js:
 * ratio x finalDrive (4.1). Only the two ends of the ladder matter — they are
 * what the trucks' launch, climb and top speed were tuned against. */
const BASELINE = {
  finalDrive: 4.1,
  firstLow: 1.95 * 2.28 * 4.1, // 'L'  = 18.23
  deepLow: 2.8 * 2.28 * 4.1, //   'L-' = 26.17, the deepest gear today
  topHigh: 0.78 * 4.1, //         'H'  = 3.20
};
const DEFENDER_FINAL_DRIVE = 3.54;

const close = (actual, expected, tolerance, message) => {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${message}: expected ${expected} +/- ${tolerance}, got ${actual}`,
  );
};

/** Selects a gear and advances the shift to completion. */
function engage(drivetrain, gear) {
  const result = drivetrain.selectGear(gear);
  assert.equal(result.ok, true, `selecting ${gear} should be accepted`);
  drivetrain.update(DRIVETRAIN_TIMING.shiftSeconds);
  assert.equal(drivetrain.gear, gear, `${gear} should be engaged after the shift`);
  return drivetrain;
}

const cases = [];
const test = (name, fn) => cases.push([name, fn]);

/* ---------------- ratios ---------------- */

test('4H ratios are the R380 ladder through the LT230 high range', () => {
  const drivetrain = new DefenderDrivetrain({ gear: '1', range: '4H' });
  R380_FORWARD.forEach((ratio, index) => {
    const gear = String(index + 1);
    assert.equal(
      drivetrain.ratioFor(gear, '4H'),
      ratio * LT230_RATIOS.high,
      `gear ${gear} at 4H`,
    );
  });
});

test('4L is exactly the low-range multiple of 4H', () => {
  const drivetrain = new DefenderDrivetrain();
  const multiple = LT230_RATIOS.low / LT230_RATIOS.high;
  for (const gear of ['1', '2', '3', '4', '5']) {
    close(
      drivetrain.ratioFor(gear, '4L'),
      drivetrain.ratioFor(gear, '4H') * multiple,
      1e-9,
      `${gear} low range`,
    );
  }
});

test('the ladder descends from first to fifth', () => {
  const drivetrain = new DefenderDrivetrain();
  let previous = Infinity;
  for (const gear of ['1', '2', '3', '4', '5']) {
    const ratio = drivetrain.ratioFor(gear, '4H');
    assert.ok(ratio < previous, `gear ${gear} must be taller than the one below`);
    previous = ratio;
  }
});

test('reverse is negative and neutral is zero', () => {
  const drivetrain = new DefenderDrivetrain();
  assert.equal(drivetrain.ratioFor('R', '4H'), R380_REVERSE * LT230_RATIOS.high);
  assert.ok(drivetrain.ratioFor('R', '4H') < 0);
  assert.equal(drivetrain.ratioFor('N', '4H'), 0);
  assert.equal(drivetrain.ratioFor('N', '4L'), 0);
});

test('the 4H ladder keeps the tuned ratio envelope at a 3.54 final drive', () => {
  // The truck was tuned against 18.23 in first and 3.20 in top. With the
  // Defender's 3.54 diff the R380/LT230 covers land within a few per cent of
  // both ends, which is what lets the torque curve and the anti-squat work
  // stay untouched.
  const drivetrain = new DefenderDrivetrain();
  const first = drivetrain.ratioFor('1', '4H') * DEFENDER_FINAL_DRIVE;
  const top = drivetrain.ratioFor('5', '4H') * DEFENDER_FINAL_DRIVE;
  close(first, BASELINE.firstLow, BASELINE.firstLow * 0.06, 'first gear');
  close(top, BASELINE.topHigh, BASELINE.topHigh * 0.06, 'top gear');
});

test('4L first is roughly twice as deep as the deepest gear the truck has today', () => {
  // Documented on purpose: this is the ratio most likely to expose a launch
  // problem once the hook lands, so the number is pinned rather than assumed.
  // 51.61 against L- at 26.17 is 1.97x, which is where the "about twice" in
  // PROJECT.md comes from.
  const drivetrain = new DefenderDrivetrain();
  const crawl = drivetrain.ratioFor('1', '4L') * DEFENDER_FINAL_DRIVE;
  close(crawl, BASELINE.deepLow * 1.97, BASELINE.deepLow * 0.1, '4L first');
  assert.ok(crawl > BASELINE.deepLow * 1.9, '4L first must be the deepest gear by far');
});

/* ---------------- engagement ---------------- */

test('a new controller is in neutral, 4H, with no torque path', () => {
  const drivetrain = new DefenderDrivetrain();
  assert.equal(drivetrain.gear, 'N');
  assert.equal(drivetrain.range, '4H');
  assert.equal(drivetrain.ratio, 0);
  assert.equal(drivetrain.connected, false);
  assert.equal(drivetrain.driveScale, 0);
  assert.equal(drivetrain.shifting, false);
  assert.equal(drivetrain.label, 'N');
});

test('a shift takes time before the ratio changes', () => {
  const drivetrain = new DefenderDrivetrain();
  const result = drivetrain.selectGear('2');
  assert.equal(result.ok, true);
  assert.equal(result.immediate, false);

  assert.equal(drivetrain.gear, 'N', 'neutral is still engaged mid-shift');
  assert.equal(drivetrain.targetGear, '2');
  assert.equal(drivetrain.shifting, true);
  assert.equal(drivetrain.ratio, 0);
  assert.equal(drivetrain.driveScale, 0, 'the driveline is open mid-shift');

  drivetrain.update(DRIVETRAIN_TIMING.shiftSeconds / 2);
  assert.equal(drivetrain.gear, 'N', 'half a shift is not a shift');

  drivetrain.update(DRIVETRAIN_TIMING.shiftSeconds / 2);
  assert.equal(drivetrain.gear, '2');
  assert.equal(drivetrain.shifting, false);
  assert.equal(drivetrain.driveScale, 1);
  assert.equal(drivetrain.ratio, R380_FORWARD[1] * LT230_RATIOS.high);
});

test('the revision counts engaged changes only', () => {
  const drivetrain = new DefenderDrivetrain();
  assert.equal(drivetrain.revision, 0);
  drivetrain.selectGear('3');
  assert.equal(drivetrain.revision, 0, 'a pending shift is not a change yet');
  drivetrain.update(DRIVETRAIN_TIMING.shiftSeconds);
  assert.equal(drivetrain.revision, 1);
  drivetrain.selectGear('4');
  drivetrain.update(DRIVETRAIN_TIMING.shiftSeconds);
  assert.equal(drivetrain.revision, 2);
});

test('one large step completes a shift without overshooting', () => {
  const drivetrain = new DefenderDrivetrain();
  drivetrain.selectGear('1');
  drivetrain.update(5);
  assert.equal(drivetrain.gear, '1');
  assert.equal(drivetrain.shifting, false);

  const revision = drivetrain.revision;
  drivetrain.update(5);
  assert.equal(drivetrain.revision, revision, 'a settled drivetrain has no timer left to run');
});

test('re-selecting the engaged gear cancels the shift', () => {
  const drivetrain = new DefenderDrivetrain({ gear: '3' });
  drivetrain.selectGear('5');
  assert.equal(drivetrain.shifting, true);
  const cancelled = drivetrain.selectGear('3');
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.cancelled, true);
  assert.equal(drivetrain.shifting, false);
  assert.equal(drivetrain.gear, '3');
  assert.equal(drivetrain.ratio, R380_FORWARD[2] * LT230_RATIOS.high);
});

test('re-selecting a pending target is rejected rather than restarted', () => {
  const drivetrain = new DefenderDrivetrain();
  drivetrain.selectGear('4');
  drivetrain.update(0.1);
  const again = drivetrain.selectGear('4');
  assert.equal(again.ok, false);
  assert.equal(again.reason, 'already-selected');
  drivetrain.update(DRIVETRAIN_TIMING.shiftSeconds);
  assert.equal(drivetrain.gear, '4');
});

test('sequential shifting walks R, N, 1-5 and stops at the ends', () => {
  const drivetrain = new DefenderDrivetrain();
  drivetrain.shiftUp();
  assert.equal(drivetrain.targetGear, '1');
  drivetrain.update(DRIVETRAIN_TIMING.shiftSeconds);

  drivetrain.shiftUp();
  assert.equal(drivetrain.targetGear, '2');
  drivetrain.update(DRIVETRAIN_TIMING.shiftSeconds);

  drivetrain.shiftDown();
  assert.equal(drivetrain.targetGear, '1');
  drivetrain.update(DRIVETRAIN_TIMING.shiftSeconds);

  drivetrain.shiftDown();
  assert.equal(drivetrain.targetGear, 'N');

  const down = drivetrain.shiftDown({ speed: 0 });
  assert.equal(down.ok, true);
  assert.equal(drivetrain.targetGear, 'R', 'neutral steps down into reverse');

  // R is the bottom of the ladder: another down is a no-op, not a wrap.
  const bottom = drivetrain.shiftDown();
  assert.equal(bottom.reason, 'already-selected');

  drivetrain.selectGear('5');
  drivetrain.update(DRIVETRAIN_TIMING.shiftSeconds);
  const top = drivetrain.shiftUp();
  assert.equal(top.ok, true, 'fifth is already engaged, so the request is a no-op');
  assert.equal(top.immediate, true);
  assert.equal(drivetrain.gear, '5');
  assert.equal(drivetrain.targetGear, '5');
});

/* ---------------- interlocks ---------------- */

test('reverse is refused while rolling', () => {
  const drivetrain = new DefenderDrivetrain();
  const moving = drivetrain.selectGear('R', { speed: 3 });
  assert.equal(moving.ok, false);
  assert.equal(moving.reason, 'moving');
  assert.equal(drivetrain.targetGear, 'N', 'a refused request changes nothing');

  const stopped = drivetrain.selectGear('R', { speed: 0 });
  assert.equal(stopped.ok, true);
});

test('tailgating the reverse interlock allows a crawl', () => {
  const drivetrain = new DefenderDrivetrain();
  const crawling = drivetrain.selectGear('R', { speed: 1.2 });
  assert.equal(crawling.ok, true, 'below the limit reverse is allowed');
});

test('a range change needs neutral', () => {
  const drivetrain = new DefenderDrivetrain();
  engage(drivetrain, '1');
  const refused = drivetrain.selectRange('4L', { speed: 0 });
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'not-in-neutral');
  assert.equal(drivetrain.range, '4H');
  assert.equal(drivetrain.ratioFor('1', '4H'), R380_FORWARD[0] * LT230_RATIOS.high);
});

test('a range change needs the truck stopped', () => {
  const drivetrain = new DefenderDrivetrain();
  const moving = drivetrain.selectRange('4L', { speed: 4 });
  assert.equal(moving.ok, false);
  assert.equal(moving.reason, 'moving');
  assert.equal(drivetrain.range, '4H', 'a refused range change changes nothing');

  const stopped = drivetrain.selectRange('4L', { speed: 0 });
  assert.equal(stopped.ok, true);
  assert.equal(drivetrain.range, '4L');
});

test('a range change is refused while a shift is still in progress', () => {
  const drivetrain = new DefenderDrivetrain({ gear: '1' });
  drivetrain.selectGear('N');
  const refused = drivetrain.selectRange('4L', { speed: 0 });
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'not-in-neutral');
});

test('the same range is rejected, unknown ranges never apply', () => {
  const drivetrain = new DefenderDrivetrain();
  assert.equal(drivetrain.selectRange('4H').reason, 'already-in-range');
  assert.equal(drivetrain.selectRange('4X').reason, 'unknown-range');
  assert.equal(drivetrain.range, '4H');
});

test('unknown gears are rejected and leave the state alone', () => {
  const drivetrain = new DefenderDrivetrain({ gear: '2' });
  for (const gear of ['0', '6', 'L', 'AUTO', 'H', '', null, undefined]) {
    const result = drivetrain.selectGear(gear);
    assert.equal(result.ok, false, `${String(gear)} must be refused`);
    assert.equal(result.reason, 'unknown-gear');
  }
  assert.equal(drivetrain.gear, '2');
  assert.equal(drivetrain.targetGear, '2');
});

test('an invalid construction falls back to neutral 4H', () => {
  const drivetrain = new DefenderDrivetrain({ gear: 'AUTO', range: '2H' });
  assert.equal(drivetrain.gear, 'N');
  assert.equal(drivetrain.range, '4H');
});

/* ---------------- the force-side contract ---------------- */

test('neutral cuts both propulsion and the engine-brake term', () => {
  // The existing engine braking keys off the driven-wheel shares, not the
  // ratio, so a neutral that only zeroed the ratio would still drag the truck.
  const drivetrain = new DefenderDrivetrain();
  engage(drivetrain, '2');
  assert.equal(drivetrain.connected, true);
  assert.equal(drivetrain.driveScale, 1);
  assert.notEqual(drivetrain.ratio, 0);

  engage(drivetrain, 'N');
  assert.equal(drivetrain.connected, false);
  assert.equal(drivetrain.driveScale, 0);
  assert.equal(drivetrain.ratio, 0);
});

test('the controller exposes ratio and driveScale and nothing torque-shaped', () => {
  const telemetry = new DefenderDrivetrain({ gear: '4', range: '4L' }).getTelemetry();
  assert.deepEqual(Object.keys(telemetry).sort(), [
    'connected', 'gear', 'label', 'range', 'ratio', 'revision', 'shifting', 'targetGear',
  ]);
  for (const forbidden of ['torque', 'rpm', 'boost', 'antiStall', 'stall']) {
    assert.equal(forbidden in telemetry, false, `${forbidden} must not be a controller output`);
  }
  assert.equal(telemetry.label, '4L4');
});

test('labels read the way a Defender owner would say them', () => {
  const drivetrain = new DefenderDrivetrain();
  assert.equal(drivetrain.label, 'N');
  engage(drivetrain, 'R');
  assert.equal(drivetrain.label, 'R');
  engage(drivetrain, 'N');
  drivetrain.selectRange('4L');
  engage(drivetrain, '3');
  assert.equal(drivetrain.label, '4L3');
});

/* ---------------- legacy control surface ---------------- */

test('a gear and range change can land together, as one clutch-out shift', () => {
  const drivetrain = new DefenderDrivetrain({ gear: '2', range: '4L' });
  const startingRatio = R380_FORWARD[1] * LT230_RATIOS.low;
  assert.equal(drivetrain.ratio, startingRatio);

  const result = drivetrain.selectGear('5', { range: '4H' });
  assert.equal(result.ok, true);
  assert.equal(drivetrain.shifting, true);
  assert.equal(drivetrain.range, '4L', 'the range must not move mid-shift');
  assert.equal(drivetrain.ratio, startingRatio, 'the ratio must not jump mid-shift');

  drivetrain.update(DRIVETRAIN_TIMING.shiftSeconds);
  assert.equal(drivetrain.gear, '5');
  assert.equal(drivetrain.range, '4H');
  assert.equal(drivetrain.ratio, R380_FORWARD[4] * LT230_RATIOS.high);
});

test('a range-only change still has to complete a shift', () => {
  const drivetrain = new DefenderDrivetrain({ gear: '3', range: '4L' });
  drivetrain.selectGear('3', { range: '4H' });
  assert.equal(drivetrain.shifting, true, 'same gear, different range is still a shift');
  assert.equal(drivetrain.ratio, R380_FORWARD[2] * LT230_RATIOS.low);
  drivetrain.update(DRIVETRAIN_TIMING.shiftSeconds);
  assert.equal(drivetrain.shifting, false);
  assert.equal(drivetrain.ratio, R380_FORWARD[2] * LT230_RATIOS.high);
});

test('an immediate selection skips the timer and counts once', () => {
  const drivetrain = new DefenderDrivetrain();
  const result = drivetrain.selectGear('3', { immediate: true });
  assert.equal(result.ok, true);
  assert.equal(result.immediate, true);
  assert.equal(drivetrain.gear, '3');
  assert.equal(drivetrain.shifting, false);
  assert.equal(drivetrain.connected, true);
  assert.equal(drivetrain.ratio, R380_FORWARD[2] * LT230_RATIOS.high);
  assert.equal(drivetrain.revision, 1);

  drivetrain.selectGear('3', { immediate: true, range: '4H' });
  assert.equal(drivetrain.revision, 1, 'selecting what is already engaged is not a change');
});

test('an immediate selection still respects the reverse interlock', () => {
  const drivetrain = new DefenderDrivetrain();
  const refused = drivetrain.selectGear('R', { immediate: true, speed: 9 });
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'moving');
  assert.equal(drivetrain.gear, 'N');
});

test('an unknown range in a combined request is refused', () => {
  const drivetrain = new DefenderDrivetrain({ gear: '2', range: '4H' });
  const result = drivetrain.selectGear('3', { range: '2H' });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'unknown-range');
  assert.equal(drivetrain.targetGear, '2');
  assert.equal(drivetrain.range, '4H');
});

/* ---------------- determinism, time, reset ---------------- */

test('a non-positive or non-finite dt never advances a shift', () => {
  const drivetrain = new DefenderDrivetrain();
  drivetrain.selectGear('1');
  for (const dt of [0, -1, NaN, Infinity, null]) {
    drivetrain.update(dt);
    assert.equal(drivetrain.shifting, true, `dt ${String(dt)} must be a no-op`);
  }
  drivetrain.update(DRIVETRAIN_TIMING.shiftSeconds);
  assert.equal(drivetrain.gear, '1');
});

test('identical input scripts produce identical telemetry', () => {
  const run = () => {
    const drivetrain = new DefenderDrivetrain();
    const trace = [];
    const script = [
      ['gear', '1'], ['step', 0.1], ['step', 0.3], ['gear', '3'], ['step', 0.35],
      ['gear', '2'], ['step', 0.05], ['range', '4L', 0], ['gear', 'N'], ['step', 0.35],
      ['range', '4L', 0], ['gear', 'R'], ['step', 0.35], ['reset'],
    ];
    for (const [op, value, speed] of script) {
      if (op === 'gear') drivetrain.selectGear(value, { speed: 0 });
      else if (op === 'step') drivetrain.update(value);
      else if (op === 'range') drivetrain.selectRange(value, { speed: speed ?? 0 });
      else if (op === 'reset') drivetrain.reset();
      trace.push(drivetrain.getTelemetry());
    }
    return trace;
  };
  assert.deepEqual(run(), run());
});

test('reset cancels a pending shift and restores the construction state', () => {
  const drivetrain = new DefenderDrivetrain();
  engage(drivetrain, '2');
  drivetrain.selectRange('4L');
  engage(drivetrain, '5');
  drivetrain.selectGear('1');
  assert.equal(drivetrain.shifting, true);

  drivetrain.reset();
  assert.equal(drivetrain.gear, 'N');
  assert.equal(drivetrain.targetGear, 'N');
  assert.equal(drivetrain.range, '4H');
  assert.equal(drivetrain.shifting, false);
  assert.equal(drivetrain.ratio, 0);
  assert.equal(drivetrain.driveScale, 0);
  assert.equal(drivetrain.revision, 0);

  drivetrain.update(1);
  assert.equal(drivetrain.gear, 'N', 'a cancelled shift must not land later');
});

test('reset honours a non-default construction state', () => {
  const drivetrain = new DefenderDrivetrain({ gear: '2', range: '4H' });
  engage(drivetrain, '5');
  drivetrain.reset();
  assert.equal(drivetrain.gear, '2');
  assert.equal(drivetrain.range, '4H');
});

test('timing constants are the documented ones', () => {
  assert.equal(DRIVETRAIN_TIMING.shiftSeconds, 0.35);
  assert.deepEqual(DRIVETRAIN_RANGES, ['4H', '4L']);
  assert.deepEqual(DRIVETRAIN_GEARS, ['R', 'N', '1', '2', '3', '4', '5']);
  assert.equal(LT230_RATIOS.high, 1.222);
  assert.equal(LT230_RATIOS.low, 3.321);
});

/* ---------------- purity ---------------- */

test('the module stays pure: no imports, no host objects, no clock, no randomness', () => {
  const source = readFileSync(
    fileURLToPath(new URL('../src/DefenderDrivetrain.js', import.meta.url)),
    'utf8',
  );
  const forbidden = [
    [/^import\s/m, 'import'],
    [/\brequire\s*\(/, 'require'],
    [/\bTHREE\./, 'THREE'],
    [/\bCANNON\./, 'CANNON'],
    [/\bwindow\./, 'window'],
    [/\bdocument\./, 'document'],
    [/\bnavigator\./, 'navigator'],
    [/\bMath\.random\b/, 'Math.random'],
    [/\bDate\.now\b/, 'Date.now'],
    [/\bperformance\.now\b/, 'performance.now'],
    [/\brequestAnimationFrame\b/, 'requestAnimationFrame'],
    [/\bsetTimeout\b/, 'setTimeout'],
    [/\bfetch\s*\(/, 'fetch'],
  ];
  for (const [pattern, name] of forbidden) {
    assert.equal(pattern.test(source), false, `the controller must not reference ${name}`);
  }
});

/* ---------------- runner ---------------- */

let passed = 0;
const failed = [];
for (const [name, fn] of cases) {
  try {
    fn();
    passed += 1;
    console.log(`ok   ${name}`);
  } catch (error) {
    failed.push([name, error]);
    console.log(`FAIL ${name}`);
    console.log(`     ${error.message.split('\n')[0]}`);
  }
}

console.log('');
console.log(`${passed + failed.length} checks, ${passed} passed, ${failed.length} failed`);
if (failed.length > 0) {
  console.log('');
  for (const [name] of failed) console.log(`failing: ${name}`);
  process.exitCode = 1;
}
