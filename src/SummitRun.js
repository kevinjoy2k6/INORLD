/* ============================================================================
 * SummitRun — the hill climb the game is named after
 *
 *  Six crests are read straight out of the heightfield at boot: local maxima
 *  that actually stand above their surroundings, whose steepest 12 m spoke is
 *  something a truck can climb, and that are not inside a mission zone or on
 *  top of the spawn. They are ordered nearest-first from the spawn, so the run
 *  is a journey outward and upward rather than a list of random peaks.
 *
 *  Each crest carries a marker: a low ring on the ground, a pole and pennant,
 *  and a soft light column that is only lit on the stage you are driving to.
 *  Reach the active crest and the next one lights up; nothing is ever gatekept
 *  behind a timer, so the drive stays as relaxed as the rest of the game.
 *
 *  Progress and the best time persist per world (`INORLD_SUMMIT_<map>`); a
 *  corrupt save is ignored rather than reset. The run is local: co-op players
 *  each carry their own, because a squad sharing one hill climb would need a
 *  host-authoritative state the mission protocol does not carry yet.
 *
 *  Physics cost is zero — the markers are look-only, no colliders — and the
 *  only per-frame work is one distance check against the active stage plus a
 *  pennant flutter.
 * ========================================================================== */

import * as THREE from 'three';
import { MAP, WORLD, regionAt } from './Atlas.js';

const STAGE_COUNT = 6;
const STAGE_RADIUS = 18; // metres from the crest that counts as standing on it
const SCAN_STEP = 22; // heightfield sample spacing when looking for crests
const MIN_GAP = 240; // metres between two chosen summits
const MIN_PROMINENCE = 4; // metres above the ground 60 m out
const MAX_SLOPE = 0.5; // steepest 12 m spoke a truck is expected to climb
const SPAWN_CLEAR = 140; // keep the first crest off the spawn pad
const KEEP_OUT = 70; // metres around a mission zone a summit may not sit in

const STORAGE_KEY = `INORLD_SUMMIT_${MAP.id}`;

const COLOUR_ACTIVE = 0xe5a93c;
const COLOUR_DONE = 0x5e8c6a;

/** mm:ss, the same shape the mission toasts use. */
export function formatDuration(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const minutes = Math.floor(total / 60);
  return `${String(minutes).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

export class SummitRun {
  constructor({ terrain, vehicle, scene, keepOut = [], toast = null }) {
    this.terrain = terrain;
    this.vehicle = vehicle;
    this.scene = scene;
    this.keepOut = (keepOut || []).filter((p) => p && Number.isFinite(p.x) && Number.isFinite(p.z));
    this.onToaster = toast;

    this.cleared = 0;
    this.elapsed = 0;
    this.running = false;
    this.finished = false;
    this.best = null;

    this.stages = this._plan();

    this.group = new THREE.Group();
    this.group.name = 'summit-run';
    this._buildMarkers();
    if (this.scene) this.scene.add(this.group);

    this._load();
    this._syncMarkers();
  }

  /* ================================================================== *
   *  the route
   * ================================================================== */

  /**
   * Read the crests out of the heightfield. The grid is sampled once and the
   * local-maximum test runs on those samples, so the expensive lookups are the
   * ~7 400 grid points rather than every pair of ring and spoke samples.
   */
  _plan() {
    const terrain = this.terrain;
    const half = terrain.halfSize;
    const margin = 80;
    const span = Math.max(120, half - margin);
    const water = (WORLD && Number.isFinite(WORLD.waterLevel) ? WORLD.waterLevel : 1.1) + 4;
    const spawn = (terrain.spawn && terrain.spawn.position) || new THREE.Vector3();

    const count = Math.max(3, Math.floor((span * 2) / SCAN_STEP) + 1);
    const at = (i) => -span + i * SCAN_STEP;
    const grid = new Float32Array(count * count);
    for (let j = 0; j < count; j += 1) {
      for (let i = 0; i < count; i += 1) {
        grid[j * count + i] = terrain.getHeightAt(at(i), at(j));
      }
    }

    const candidates = [];
    for (let j = 1; j < count - 1; j += 1) {
      for (let i = 1; i < count - 1; i += 1) {
        const h = grid[j * count + i];
        if (!Number.isFinite(h) || h < water) continue;

        // Highest point of its 22 m neighbourhood, or it is just a hillside.
        let isPeak = true;
        for (let dj = -1; dj <= 1 && isPeak; dj += 1) {
          for (let di = -1; di <= 1; di += 1) {
            if (!di && !dj) continue;
            if (grid[(j + dj) * count + (i + di)] >= h) {
              isPeak = false;
              break;
            }
          }
        }
        if (!isPeak) continue;

        const x = at(i);
        const z = at(j);
        if (Math.hypot(x - spawn.x, z - spawn.z) < SPAWN_CLEAR) continue;
        if (this.keepOut.some((p) => Math.hypot(x - p.x, z - p.z) < (p.r || KEEP_OUT))) continue;

        let rim = 0;
        for (const [dx, dz] of [[60, 0], [-60, 0], [0, 60], [0, -60]]) {
          rim += terrain.getHeightAt(x + dx, z + dz);
        }
        const prominence = h - rim / 4;
        if (prominence < MIN_PROMINENCE) continue;

        let steepest = 0;
        for (let a = 0; a < 8; a += 1) {
          const angle = (a * Math.PI) / 4;
          const drop = Math.abs(
            h - terrain.getHeightAt(x + Math.cos(angle) * 12, z + Math.sin(angle) * 12),
          );
          if (drop > steepest) steepest = drop;
        }
        if (steepest / 12 > MAX_SLOPE) continue;

        candidates.push({ x, z, y: h, prominence, score: h + prominence * 3 });
      }
    }

    // Highest and most prominent first, spaced out so two stages are never the
    // same hill with a different flag. Relax the gap once if the country is too
    // small or too flat to place six.
    const chosen = [];
    for (const gap of [MIN_GAP, MIN_GAP * 0.6, MIN_GAP * 0.35]) {
      chosen.length = 0;
      for (const cand of candidates.sort((a, b) => b.score - a.score)) {
        if (chosen.length >= STAGE_COUNT) break;
        if (chosen.some((p) => Math.hypot(p.x - cand.x, p.z - cand.z) < gap)) continue;
        chosen.push(cand);
      }
      if (chosen.length >= Math.min(STAGE_COUNT, 3)) break;
    }

    // Nearest first: the first stage is a short climb, the last one is the far
    // side of the world, which is what "over the hill" is asking for.
    chosen.sort(
      (a, b) =>
        Math.hypot(a.x - spawn.x, a.z - spawn.z) - Math.hypot(b.x - spawn.x, b.z - spawn.z),
    );

    // Two crests in the same region would otherwise both be "… summit", and a
    // toast the player cannot tell apart is not a stage.
    const perRegion = new Map();
    return chosen.map((peak, index) => {
      const region = regionAt(peak.x, peak.z);
      const label = region && region.label ? region.label : 'Backcountry';
      const ordinal = (perRegion.get(label) || 0) + 1;
      perRegion.set(label, ordinal);
      return {
        index,
        x: peak.x,
        z: peak.z,
        y: peak.y,
        prominence: peak.prominence,
        name: ordinal === 1 ? `${label} summit` : `${label} summit ${ordinal}`,
        distance: Math.hypot(peak.x - spawn.x, peak.z - spawn.z),
        ring: null,
        beam: null,
        pennant: null,
        pole: null,
      };
    });
  }

  /* ================================================================== *
   *  markers
   * ================================================================== */

  _buildMarkers() {
    const ringGeo = new THREE.TorusGeometry(3.6, 0.14, 6, 30);
    const poleGeo = new THREE.CylinderGeometry(0.07, 0.1, 6.2, 6);
    const pennantGeo = new THREE.PlaneGeometry(2.2, 0.95);
    const beamGeo = new THREE.CylinderGeometry(0.9, 3.2, 54, 10, 1, true);
    const beaconGeo = new THREE.OctahedronGeometry(1.5, 0);

    for (const stage of this.stages) {
      const holder = new THREE.Group();
      holder.name = `summit-${stage.index + 1}`;
      holder.position.set(stage.x, stage.y, stage.z);

      const ringMat = new THREE.MeshBasicMaterial({
        color: COLOUR_ACTIVE,
        transparent: true,
        opacity: 0.7,
        depthWrite: false,
      });
      const ring = new THREE.Mesh(ringGeo, ringMat);
      ring.rotation.x = -Math.PI / 2;
      ring.position.y = 0.12;

      const poleMat = new THREE.MeshBasicMaterial({ color: 0x2a2b28 });
      const pole = new THREE.Mesh(poleGeo, poleMat);
      pole.position.y = 3.1;

      const pennantMat = new THREE.MeshBasicMaterial({
        color: COLOUR_ACTIVE,
        side: THREE.DoubleSide,
        transparent: true,
        opacity: 0.9,
      });
      const pennant = new THREE.Mesh(pennantGeo, pennantMat);
      pennant.position.set(1.15, 5.6, 0);

      const beamMat = new THREE.MeshBasicMaterial({
        color: COLOUR_ACTIVE,
        transparent: true,
        opacity: 0.1,
        depthWrite: false,
        side: THREE.DoubleSide,
        blending: THREE.AdditiveBlending,
        fog: false,
      });
      const beam = new THREE.Mesh(beamGeo, beamMat);
      beam.position.y = 27;

      // The column is only a haze in daylight; the solid diamond is what the eye
      // actually finds over a crest, and it turns so it never reads as scenery.
      const beaconMat = new THREE.MeshBasicMaterial({
        color: COLOUR_ACTIVE,
        transparent: true,
        opacity: 0.95,
        fog: false,
      });
      const beacon = new THREE.Mesh(beaconGeo, beaconMat);
      // Just above the pennant, not high in the sky: on a steep climb the crest
      // sits near the top of the frame already, and a marker overhead is the one
      // place the chase camera never looks.
      beacon.position.y = 7.2;

      holder.add(ring, pole, pennant, beam, beacon);
      this.group.add(holder);

      stage.holder = holder;
      stage.ring = ring;
      stage.ringMat = ringMat;
      stage.pole = pole;
      stage.pennant = pennant;
      stage.pennantMat = pennantMat;
      stage.beam = beam;
      stage.beamMat = beamMat;
      stage.beacon = beacon;
      stage.beaconMat = beaconMat;
    }
  }

  _syncMarkers() {
    for (const stage of this.stages) {
      if (!stage.holder) continue;
      const done = stage.index < this.cleared;
      const active = stage.index === this.cleared;

      stage.ringMat.color.setHex(done ? COLOUR_DONE : COLOUR_ACTIVE);
      stage.pennantMat.color.setHex(done ? COLOUR_DONE : COLOUR_ACTIVE);
      stage.ringMat.opacity = done ? 0.28 : active ? 0.85 : 0.4;
      stage.pennantMat.opacity = done ? 0.35 : active ? 0.9 : 0.45;
      stage.beam.visible = active && !this.finished;
      stage.beamMat.opacity = 0.1;
      stage.beacon.visible = active && !this.finished;
      stage.beaconMat.color.setHex(COLOUR_ACTIVE);
    }
  }

  /* ================================================================== *
   *  progress
   * ================================================================== */

  update(dt, now = 0) {
    if (!this.stages.length) return;
    const body = this.vehicle && this.vehicle.body ? this.vehicle.body.position : null;
    if (!body) return;

    const stage = this.stages[this.cleared];
    if (!stage) return;

    // The lit pole breathes so it reads as the live objective at distance.
    if (stage.beam.visible) {
      stage.beamMat.opacity = 0.07 + 0.05 * (0.5 + 0.5 * Math.sin(now * 0.0022));
    }
    if (stage.beacon.visible) {
      stage.beacon.rotation.y += dt * 1.1;
      stage.beacon.position.y = 7.2 + Math.sin(now * 0.002) * 0.24;
    }
    stage.pennant.rotation.y = Math.sin(now * 0.0016 + stage.index) * 0.16;

    if (this.running) this.elapsed += dt;

    stage.distance = Math.hypot(stage.x - body.x, stage.z - body.z);
    if (stage.distance < STAGE_RADIUS) this._reach(stage);
  }

  _reach(stage) {
    this.cleared = Math.min(this.stages.length, stage.index + 1);

    if (this.cleared === 1) {
      // The clock starts on the first crest, not on the spawn: the drive out of
      // the garage is not part of the climb.
      this.elapsed = 0;
      this.running = true;
    }

    if (this.cleared >= this.stages.length) {
      this.running = false;
      this.finished = true;
      const achieved = Math.round(this.elapsed * 10) / 10;
      this.best = this.best == null ? achieved : Math.min(this.best, achieved);
      this._toast(`SUMMIT RUN CLEARED — ${formatDuration(this.elapsed)}`, 'good');
      if (this.best < this.elapsed) {
        this._toast(`BEST ${formatDuration(this.best)}`, 'good');
      }
    } else {
      this._toast(
        `STAGE ${this.cleared}/${this.stages.length} — ${stage.name.toUpperCase()} · `
          + `${Math.round(stage.y)} M · ${formatDuration(this.elapsed)}`,
        'good',
      );
    }

    this._save();
    this._syncMarkers();
  }

  /** Everything the expedition pill needs, formatted once per HUD tick. */
  getStatus() {
    const stage = this.stages[this.cleared] || null;
    const body = this.vehicle && this.vehicle.body ? this.vehicle.body.position : null;
    const distance = stage && body
      ? Math.hypot(stage.x - body.x, stage.z - body.z)
      : 0;
    return {
      cleared: this.cleared,
      total: this.stages.length,
      finished: this.finished,
      name: stage ? stage.name : null,
      elevation: stage ? Math.round(stage.y) : 0,
      distance,
      distanceText: distance >= 1000
        ? `${(distance / 1000).toFixed(1)} KM`
        : `${Math.round(distance)} M`,
      elapsed: this.elapsed,
      elapsedText: formatDuration(this.elapsed),
      best: this.best,
      bestText: this.best == null ? '—' : formatDuration(this.best),
    };
  }

  /* ================================================================== *
   *  persistence
   * ================================================================== */

  _load() {
    try {
      const raw = JSON.parse(window.localStorage.getItem(STORAGE_KEY) || 'null');
      if (!raw || typeof raw !== 'object') return;
      const cleared = Math.trunc(Number(raw.cleared));
      if (Number.isFinite(cleared) && cleared > 0) {
        this.cleared = Math.min(this.stages.length, cleared);
      }
      const best = Number(raw.best);
      if (Number.isFinite(best) && best > 0) this.best = best;
      this.finished = this.cleared >= this.stages.length;
    } catch {
      /* a corrupt save must never stop the drive */
    }
  }

  _save() {
    try {
      window.localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({ cleared: this.cleared, best: this.best }),
      );
    } catch {
      /* storage disabled (private mode): the run still works for this session */
    }
  }

  _toast(text) {
    if (this.onToaster) this.onToaster(text);
  }
}
