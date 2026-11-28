/* ================================================================== *
 *  Defender R380 / LT230 drivetrain
 *
 *  A pure state machine: gear, transfer range, engagement timing and the
 *  ratio that falls out of the two. No THREE, no CANNON, no DOM, no audio,
 *  no network, no clock of its own — `update(dt)` is stepped by whatever
 *  already owns the simulation clock, so the drivetrain can never tick on a
 *  different schedule from the physics.
 *
 *  Deliberately NOT here:
 *    - the engine torque curve, which stays in OffroadVehicle.js. It is a
 *      4.2 L curve and the whole vehicle was tuned against it; moving it
 *      would be a retune disguised as a refactor.
 *    - turbo spool, which already exists twice: TUNE.throttleRamp in the
 *      physics and the load-following spool in EngineAudio.
 *    - anti-stall, which is already structural: the engine speed is clamped
 *      to idleRpm, and the curve still makes ~264 Nm there, so load cannot
 *      stall this engine. Only fuel exhaustion and fording stop it.
 *    - the final drive, which stays a TUNE constant. The hook multiplies
 *      `ratio` by it exactly where the existing code already does.
 *
 *  What the physics hook needs from this file is only `ratio` and
 *  `driveScale` (1 when the driveline is closed, 0 in neutral or mid-shift).
 * ================================================================== */

/* R380 five-speed, forward ratios 1-5. Published Defender figures. */
export const R380_FORWARD = Object.freeze([4.39, 2.47, 1.53, 1.0, 0.77]);
export const R380_REVERSE = -4.09;

/* LT230 transfer box: permanent four-wheel drive, two ranges. */
export const LT230_RATIOS = Object.freeze({ high: 1.222, low: 3.321 });

export const DRIVETRAIN_GEARS = Object.freeze(['R', 'N', '1', '2', '3', '4', '5']);
export const DRIVETRAIN_RANGES = Object.freeze(['4H', '4L']);

export const DRIVETRAIN_TIMING = Object.freeze({
  // Clutch-out to clutch-in for one gear change. Matches the 0.35 s the
  // existing gearbox already uses for its own shift cooldown.
  shiftSeconds: 0.35,
  // A range change is a transfer-box change: stood still, out of gear.
  rangeSpeedLimit: 1.5,
  // Reverse is a crash gear on a real R380; refuse it while rolling.
  reverseSpeedLimit: 2.0,
});

function toNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

function nextInLadder(gear, direction) {
  const index = DRIVETRAIN_GEARS.indexOf(gear);
  if (index < 0) return direction > 0 ? '1' : 'N';
  const next = index + direction;
  if (next < 0 || next >= DRIVETRAIN_GEARS.length) return gear;
  return DRIVETRAIN_GEARS[next];
}

export class DefenderDrivetrain {
  constructor({ gear = 'N', range = '4H' } = {}) {
    this._initial = Object.freeze({
      gear: DRIVETRAIN_GEARS.includes(gear) ? gear : 'N',
      range: DRIVETRAIN_RANGES.includes(range) ? range : '4H',
    });
    this._restore();
  }

  /* ---------------- state ---------------- */

  get gear() {
    return this._gear;
  }

  /** The gear being selected: differs from `gear` only while a shift is in. */
  get targetGear() {
    return this._target;
  }

  get range() {
    return this._range;
  }

  get shifting() {
    return this._gear !== this._target || this._range !== this._targetRange;
  }

  get revision() {
    return this._revision;
  }

  /** Signed gearbox x transfer ratio. Zero in neutral. */
  get ratio() {
    return this.ratioFor(this._gear, this._range);
  }

  /** True while the engine is actually coupled to the wheels. */
  get connected() {
    return this._gear !== 'N' && !this.shifting;
  }

  /**
   * The whole force-side contract of this module: the hook multiplies by it.
   * Zero in neutral and mid-shift, which is what stops the existing engine
   * braking term from dragging the truck in neutral — that term keys off the
   * driven-wheel shares, not off the ratio, so it has to be gated explicitly.
   */
  get driveScale() {
    return this.connected ? 1 : 0;
  }

  get label() {
    if (this._gear === 'N') return 'N';
    if (this._gear === 'R') return 'R';
    return `${this._range}${this._gear}`;
  }

  ratioFor(gear, range) {
    const transfer = range === '4L' ? LT230_RATIOS.low : LT230_RATIOS.high;
    if (gear === 'N') return 0;
    if (gear === 'R') return R380_REVERSE * transfer;
    const index = DRIVETRAIN_GEARS.indexOf(gear) - DRIVETRAIN_GEARS.indexOf('1');
    const forward = R380_FORWARD[index];
    return Number.isFinite(forward) ? forward * transfer : 0;
  }

  /* ---------------- controls ---------------- */

  /**
   * Select a gear. The ratio does not change until the shift has taken
   * `shiftSeconds` to complete, which is what gives the hook a real
   * interruption instead of an instant ratio step.
   */
  selectGear(gear, { speed = 0, range = null, immediate = false } = {}) {
    if (!DRIVETRAIN_GEARS.includes(gear)) return { ok: false, reason: 'unknown-gear' };
    if (range !== null && !DRIVETRAIN_RANGES.includes(range)) {
      return { ok: false, reason: 'unknown-range' };
    }

    const moving = Math.abs(toNumber(speed));
    if (gear === 'R' && moving > DRIVETRAIN_TIMING.reverseSpeedLimit) {
      return { ok: false, reason: 'moving' };
    }

    const targetRange = range === null ? this._targetRange : range;

    // A converter shift has no clutch gap, and the legacy control surface
    // changes range and gear as one action, which is what a clutch-out shift
    // already is. Both land whole.
    if (immediate) {
      const changed = this._gear !== gear || this._range !== targetRange;
      this._gear = gear;
      this._range = targetRange;
      this._target = gear;
      this._targetRange = targetRange;
      this._timer = 0;
      if (changed) this._revision += 1;
      return { ok: true, immediate: true };
    }

    // Choosing the engaged gear again cancels a shift rather than starting one.
    if (gear === this._gear && targetRange === this._range) {
      const wasShifting = this.shifting;
      this._target = this._gear;
      this._targetRange = this._range;
      this._timer = 0;
      return { ok: true, immediate: true, cancelled: wasShifting };
    }

    if (gear === this._target && targetRange === this._targetRange) {
      return { ok: false, reason: 'already-selected' };
    }

    this._target = gear;
    this._targetRange = targetRange;
    this._timer = DRIVETRAIN_TIMING.shiftSeconds;
    return { ok: true, immediate: false, seconds: this._timer };
  }

  shiftUp({ speed = 0 } = {}) {
    return this.selectGear(nextInLadder(this._target, 1), { speed });
  }

  shiftDown({ speed = 0 } = {}) {
    return this.selectGear(nextInLadder(this._target, -1), { speed });
  }

  /**
   * Change transfer range. The LT230 has no synchromesh, so this needs the
   * gearbox in neutral and the truck all but stopped. Refusing it here keeps
   * the ratio from jumping under load, which is the only way a range change
   * could produce a torque spike.
   */
  selectRange(range, { speed = 0 } = {}) {
    if (!DRIVETRAIN_RANGES.includes(range)) return { ok: false, reason: 'unknown-range' };
    if (range === this._range) return { ok: false, reason: 'already-in-range' };
    if (this._gear !== 'N' || this.shifting) return { ok: false, reason: 'not-in-neutral' };
    if (Math.abs(toNumber(speed)) > DRIVETRAIN_TIMING.rangeSpeedLimit) {
      return { ok: false, reason: 'moving' };
    }

    this._range = range;
    this._targetRange = range;
    this._revision += 1;
    return { ok: true };
  }

  /* ---------------- simulation ---------------- */

  /** Step engagement. Called from inside the fixed-step vehicle update. */
  update(dt) {
    const step = Number(dt);
    if (!Number.isFinite(step) || step <= 0 || !this.shifting) return this;

    // Two exact half-steps do not sum to the whole in binary floating point,
    // so the landing test needs a tolerance or the last frame of every shift
    // leaks into the next tick.
    this._timer = Math.max(0, this._timer - step);
    if (this._timer <= 1e-6) {
      this._timer = 0;
      this._gear = this._target;
      this._range = this._targetRange;
      this._revision += 1;
    }
    return this;
  }

  reset() {
    this._restore();
    return this;
  }

  _restore() {
    this._gear = this._initial.gear;
    this._target = this._initial.gear;
    this._range = this._initial.range;
    this._targetRange = this._initial.range;
    this._timer = 0;
    this._revision = 0;
  }

  getTelemetry() {
    return {
      gear: this._gear,
      targetGear: this._target,
      range: this._range,
      label: this.label,
      ratio: this.ratio,
      connected: this.connected,
      shifting: this.shifting,
      revision: this._revision,
    };
  }
}

export default DefenderDrivetrain;
