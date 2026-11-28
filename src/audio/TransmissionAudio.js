/* ============================================================================
 * TransmissionAudio — the gearbox tells you what it is doing
 *
 * Four things live here, all driven by the real drivetrain state:
 *   SHIFT      a mechanical thunk on gear engagement, sized by how much torque
 *              is going through it, plus the torque cut that makes a shift felt
 *   WHINE      gear-mesh whine whose pitch tracks road speed and gear, loudest
 *              in first and reverse, almost gone in top
 *   DIFF       a second, higher whine from the differential, only under load
 *   SHAFT      driveshaft rumble: a low irregular vibration that rises with
 *              speed and vanishes when the truck is stopped
 *   CLUTCH     slip noise when pulling away from rest, fading as the road speed
 *              catches the engine
 * ========================================================================== */

import { smoothParam, oneShotEnvelope } from './AudioMixer.js';

export class TransmissionAudio {
  constructor({ mixer, library }) {
    this.mixer = mixer;
    this.library = library;
    this.ctx = null;
    this._whineGain = null;
    this._lastGear = null;
    this._shiftAt = -Infinity;
    this._duck = 0;
    this._clutch = 0;
  }

  attach(ctx) {
    this.ctx = ctx;
    const ctx2 = this.ctx;
    const bus = this.mixer.busInputs.drivetrain;

    // ---- gear whine: pitched by road speed, not by RPM ----
    this.whineGain = ctx2.createGain();
    this.whineGain.gain.value = 0;
    this.whineGain.connect(bus);

    this.whineOsc = ctx2.createOscillator();
    this.whineOsc.type = 'triangle';
    this.whineOsc.frequency.value = 220;
    const whineBand = ctx2.createBiquadFilter();
    whineBand.type = 'bandpass';
    whineBand.frequency.value = 900;
    whineBand.Q.value = 4.5;
    this.whineOsc.connect(whineBand).connect(this.whineGain);
    this.whineOsc.start();

    // ---- differential: a thin, higher harmonic under load ----
    this.diffGain = ctx2.createGain();
    this.diffGain.gain.value = 0;
    this.diffGain.connect(bus);
    this.diffOsc = ctx2.createOscillator();
    this.diffOsc.type = 'sine';
    this.diffOsc.frequency.value = 640;
    this.diffOsc.connect(this.diffGain);
    this.diffOsc.start();

    // ---- driveshaft rumble ----
    this.shaftGain = ctx2.createGain();
    this.shaftGain.gain.value = 0;
    const shaftBand = ctx2.createBiquadFilter();
    shaftBand.type = 'lowpass';
    shaftBand.frequency.value = 160;
    this.mixer.noise().connect(shaftBand).connect(this.shaftGain).connect(bus);

    // ---- clutch slip ----
    this.clutchGain = ctx2.createGain();
    this.clutchGain.gain.value = 0;
    const clutchBand = ctx2.createBiquadFilter();
    clutchBand.type = 'bandpass';
    clutchBand.frequency.value = 1150;
    clutchBand.Q.value = 1.4;
    this.mixer.noise().connect(clutchBand).connect(this.clutchGain).connect(bus);
  }

  /** How much torque the shift cut should remove, 0..1, decaying over time. */
  get shiftCut() {
    return this._duck;
  }

  /** Called by the controller when the driver selects a gear or a range. */
  onShift({ from = null, to = null, gearIndex = 1, load = 0, kind = 'gear' } = {}) {
    if (!this.ctx) return;
    const ctx = this.ctx;
    const now = ctx.currentTime;
    if (now - this._shiftAt < 0.18) return;
    this._shiftAt = now;

    // The LT230 has no synchromesh and no clutch, so a range change is the lever
    // going through neutral and landing: one heavy, low clunk rather than the
    // light selector/synchro pair a gear shift makes.
    if (kind === 'range') {
      this._duck = Math.max(this._duck, 0.5 + Math.min(0.2, load * 0.3));

      const thump = ctx.createOscillator();
      thump.type = 'sine';
      thump.frequency.setValueAtTime(116, now);
      thump.frequency.exponentialRampToValueAtTime(38, now + 0.26);
      const thumpGain = ctx.createGain();
      oneShotEnvelope(thumpGain, now, 0.5, 0.006, 0.3);
      thump.connect(thumpGain).connect(this.mixer.busInputs.drivetrain);
      thump.start(now);
      thump.stop(now + 0.34);

      const clank = this.mixer.noise(now);
      const clankBand = ctx.createBiquadFilter();
      clankBand.type = 'bandpass';
      clankBand.frequency.value = 520;
      clankBand.Q.value = 1.1;
      const clankGain = ctx.createGain();
      oneShotEnvelope(clankGain, now + 0.004, 0.2, 0.004, 0.22);
      clank.connect(clankBand).connect(clankGain).connect(this.mixer.busInputs.drivetrain);
      this.mixer.track(clank, now + 0.3);

      this._lastGear = to ?? gearIndex;
      return;
    }

    // A shift under load is a bang; a shift off throttle is a click.
    const strength = 0.45 + Math.min(0.55, load);
    this._duck = Math.max(this._duck, 0.35 + load * 0.4);

    // Selector fork engagement.
    const osc = ctx.createOscillator();
    osc.type = 'square';
    osc.frequency.setValueAtTime(150 + Math.random() * 30, now);
    osc.frequency.exponentialRampToValueAtTime(64, now + 0.1);
    const band = ctx.createBiquadFilter();
    band.type = 'bandpass';
    band.frequency.value = 340;
    band.Q.value = 2.4;
    const gain = ctx.createGain();
    oneShotEnvelope(gain, now, 0.22 * strength, 0.005, 0.16);
    osc.connect(band).connect(gain).connect(this.mixer.busInputs.drivetrain);
    osc.start(now);
    osc.stop(now + 0.2);

    // Synchro tick.
    const tick = this.mixer.noise(now);
    const tickHigh = ctx.createBiquadFilter();
    tickHigh.type = 'highpass';
    tickHigh.frequency.value = 2200;
    const tickGain = ctx.createGain();
    oneShotEnvelope(tickGain, now + 0.01, 0.08 * strength, 0.003, 0.05);
    tick.connect(tickHigh).connect(tickGain).connect(this.mixer.busInputs.drivetrain);
    this.mixer.track(tick, now + 0.08);

    this._lastGear = to ?? gearIndex;
  }

  update(dt, s) {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    const speed = Math.max(0, s.speedMs);
    const driving = s.engineOn;

    // Torque cut recovers over roughly a third of a second.
    this._duck = Math.max(0, this._duck - dt * 3.2);

    // Gear-mesh whine comes from the driven gears, so it needs the engaged ratio:
    // 4L first is 15x 5th and a single `speed * constant` cannot say that.
    // `connected` is the controller's clutch state, which is what stops a
    // coasting truck whining in neutral — nothing is driving those gears.
    const reverse = s.engagedGear === 'R' || (typeof s.gearLabel === 'string' && /^r/i.test(s.gearLabel));
    const meshRatio = Number.isFinite(s.ratio) ? Math.abs(s.ratio) : null;
    const connected = s.connected == null ? true : !!s.connected;
    // 4H first (5.36:1) is the note the old whine was tuned around, so the
    // reference keeps everything else in its existing range; the level runs
    // logarithmically because the ratios are a geometric ladder.
    const REF_RATIO = 5.36;
    const lowGear = meshRatio === null
      ? 0.5
      : Math.max(0, Math.min(1, Math.log(meshRatio / 0.94) / Math.log(15.5)));
    const gearLevel = reverse ? 0.9 : 0.08 + 0.2 * lowGear;
    const speedFactor = Math.min(1, speed / 26);
    const whineOn = driving && connected;
    smoothParam(this.whineGain.gain, whineOn ? gearLevel * speedFactor * 0.05 : 0, now, 0.12);
    // Input-shaft speed is road speed x ratio, so the pitch tracks the mesh and
    // not just the wheels: 30 km/h in 4L first is a different note to 30 km/h in
    // 4H fifth. Capped so a crawl in low range cannot shriek.
    const meshSpeed = meshRatio === null ? speed : speed * (meshRatio / REF_RATIO);
    smoothParam(
      this.whineOsc.frequency,
      (reverse ? 300 : 150) + Math.min(900, meshSpeed * (reverse ? 46 : 30)),
      now,
      0.1,
    );

    // Differential only complains under load or when AWD/diff-lock is engaged.
    const diffLoad = s.load * (s.diffLock ? 1 : 0.55);
    smoothParam(this.diffGain.gain, driving ? diffLoad * speedFactor * 0.022 : 0, now, 0.16);
    smoothParam(this.diffOsc.frequency, 420 + speed * 34, now, 0.12);

    // Driveshaft rumble: irregular, low, gone at a standstill.
    const shaft = Math.min(1, speed / 34) * (0.4 + s.load * 0.6);
    smoothParam(this.shaftGain.gain, driving ? shaft * 0.035 : 0, now, 0.2);

    // Clutch slip: moving off from rest with throttle down.
    // No clutch slip through an open driveline: a throttle blip in neutral is
    // the engine, not a clutch taking up drive.
    const slipTarget = driving && connected && speed < 4.5 && s.throttle > 0.15 ? Math.min(1, s.throttle) * (1 - speed / 4.5) : 0;
    this._clutch += (slipTarget - this._clutch) * Math.min(1, dt * 6);
    smoothParam(this.clutchGain.gain, this._clutch * 0.05, now, 0.1);
  }
}
