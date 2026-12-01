/* ============================================================================
 * MissionManager — shared scouting and the world's shared haul
 *
 *  SCOUT  — Watchtowers sit on high ground. Driving inside a tower's radius
 *           marks it found for the whole squad: the beacon goes out and the
 *           world's fog is pushed back a little further for everyone.
 *
 *  HAUL   — one pickup, one delivery, two loads. The valley hauls timber from a
 *           Lumber Mill to a broken river bridge, and the second load builds the
 *           span. The dune sea hauls fuel drums from a salt-pan dump to a dead
 *           relay mast, and the second load lights the mast. The pickup and the
 *           drop are the same two zones either way — a world that names
 *           `WORLD_DEF.missions.haul` replaces the valley's mill and bridge,
 *           including their site positions, labels and toasts.
 *
 *           A solo driver needs two trips (one load each); a squad of two can
 *           load both loads in one convoy run. Finishing permanently builds the
 *           crossing (or lights the mast) for every player in the room.
 *
 * Progress is serialised by getState()/setState() for the join handshake and
 * every change is broadcast as a `mission-event` through NetworkManager.
 *
 * A solo expedition also writes itself to localStorage (`INORLD_EXPEDITION`), so
 * scouted towers, the delivered timber count and the finished bridge survive a
 * reload. Co-op still comes from the host: a joiner is handed the room's state
 * in `host-sync` and never writes that state over its own local expedition.
 * ========================================================================== */

import * as THREE from 'three';
import { WATCHTOWERS, MAP, WORLD_DEF } from './Atlas.js';
import * as CANNON from 'cannon-es';

const BUNDLES_NEEDED = 2;
const BUNDLE_MIN = 1;

/* The valley's haul, and the shape every other world's haul has to fill. */
const TIMBER_KIT = {
  id: 'timber',
  label: 'TIMBER',
  pickupLabel: 'MILL',
  pickupName: 'Lumber Mill',
  pickupRadius: 11,
  dropLabel: 'BRIDGE',
  dropName: 'Broken River Bridge',
  dropRadius: 13,
  loadToast: 'LOADED 1 TIMBER BUNDLE',
  convoyToast: (n) => `LOADED ${n} TIMBER BUNDLES — CONVOY RUN`,
  deliverToast: (d) => `DELIVERED ${d}/${BUNDLES_NEEDED} — ONE MORE LOAD`,
  completeToast: 'BRIDGE BUILT — RIVER CROSSING OPEN',
};
const HAUL_KIT = { ...TIMBER_KIT, ...(WORLD_DEF.missions?.haul || {}) };

// Two worlds, two expeditions. The valley keeps the original key so an existing
// save still loads; every other world gets its own, because a dune-sea save must
// not hand the valley a lit relay mast (or the reverse).
const STORAGE_KEY = MAP.id === 'valley' ? 'INORLD_EXPEDITION' : `INORLD_EXPEDITION_${MAP.id}`;
const SAVE_VERSION = 1;

/** Stored numbers come from a browser that may be on an older/newer build. */
function clampInt(value, min, max) {
  const n = Math.trunc(Number(value));
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, n));
}

export class MissionManager {
  constructor({
    terrain,
    vehicle,
    trailer,
    scene,
    world,
    groundMaterial,
    networkManager = null,
  }) {
    this.terrain = terrain;
    this.vehicle = vehicle;
    this.trailer = trailer;
    this.scene = scene;
    this.world = world;
    this.groundMaterial = groundMaterial;
    this.networkManager = networkManager;

    this.kit = HAUL_KIT;
    this.watchtowers = [];
    this.discovered = new Set();

    // `millZone` is the haul pickup and `bridgeZone` its delivery, whatever the
    // world calls them: the names predate the second map and every consumer
    // (keep-outs, points of interest, the HUD) already reads them.
    this.millZone = null;
    this.bridgeZone = null;
    this.timberLoaded = false;
    this.bundlesInTrailer = 0;
    this.bundlesDelivered = 0;
    this.bridgeBuilt = false;

    this.bridgeMesh = null;
    this.bridgeBody = null;

    this.onToaster = null;
    this.onStateChange = null;

    this._lastTowerCount = 0;
    this._lastDelivered = 0;
    this._bridgeSite = null;
  }

  setToaster(fn) {
    this.onToaster = fn;
  }

  _toast(text, kind) {
    if (this.onToaster) this.onToaster(text, kind);
  }

  /* ================================================================== *
   *  setup
   * ================================================================== */

  setup() {
    const terrain = this.terrain;
    const spawn = terrain.spawn.position;

    /* ---- watchtowers: one per region, sited by the world atlas ---- */
    const towerDefs = WATCHTOWERS.map((def) => ({
      id: def.id,
      name: def.name,
      x: def.x,
      z: def.z,
    }));

    this.watchtowers = towerDefs.map((def) => {
      const y = terrain.getHeightAt(def.x, def.z) || 0;
      const tw = {
        id: def.id,
        name: def.name,
        pos: new THREE.Vector3(def.x, y, def.z),
        radius: 13,
      };
      this._buildWatchtower(tw);
      return tw;
    });

    if (this.kit.sites) {
      /* ---- a world that names its own pickup and drop ---- */
      const pick = this.kit.sites.pickup;
      const drop = this.kit.sites.drop;
      this.millZone = {
        id: 'pickup',
        name: this.kit.pickupName,
        pos: new THREE.Vector3(pick.x, terrain.getHeightAt(pick.x, pick.z) || 0, pick.z),
        radius: this.kit.pickupRadius,
      };
      this.bridgeZone = {
        id: 'drop',
        name: this.kit.dropName,
        pos: new THREE.Vector3(drop.x, terrain.getHeightAt(drop.x, drop.z) || 0, drop.z),
        yaw: this.kit.sites.yaw || 0,
        radius: this.kit.dropRadius,
      };
      this._bridgeSite = { pos: this.bridgeZone.pos.clone(), yaw: this.bridgeZone.yaw };
      this._buildDepot(this.millZone);
      if (this.kit.structure === 'bridge') {
        // A river crossing rather than a relay: broken abutments stand from the
        // first load, and the deck is what the second load buys.
        this._bridgeKind = 'plank';
        this._buildPlankBridge(this.bridgeZone);
        this._buildPlankSpan(this.bridgeZone);
      } else {
        this._buildRelay(this.bridgeZone);
        this._buildRelayMast(this.bridgeZone);
      }
    } else {
      /* ---- lumber mill, on the hardpack near spawn ---- */
      const millX = spawn.x + 8;
      const millZ = spawn.z - 14;
      this.millZone = {
        id: 'mill',
        name: 'Lumber Mill',
        pos: new THREE.Vector3(millX, terrain.getHeightAt(millX, millZ) || 0, millZ),
        radius: 11,
      };
      this._buildMill(this.millZone);

      /* ---- broken bridge: the nearest river crossing to spawn ---- */
      this._bridgeSite = this._findRiverCrossing(spawn);
      this.bridgeZone = {
        id: 'bridge',
        name: 'Broken River Bridge',
        pos: this._bridgeSite.pos.clone(),
        yaw: this._bridgeSite.yaw,
        radius: 13,
      };
      this._buildBrokenBridge(this.bridgeZone);
      this._buildBridgeSpan(this.bridgeZone);
    }

    // Everything the save refers to now exists, so the last expedition can be
    // put back: towers, delivered loads and the span itself.
    this._restoreLocal();
  }

  /* ================================================================== *
   *  placement helpers
   * ================================================================== */

  _findRiverCrossing(spawn) {
    const terrain = this.terrain;
    let best = null;
    let bestDist = Infinity;

    // Coarse scan over the terrain: cheapest water cell close to the trail.
    const step = 8;
    const half = 190;
    for (let x = -half; x <= half; x += step) {
      for (let z = -half; z <= half; z += step) {
        const surf = terrain.getSurfaceAt ? terrain.getSurfaceAt(x, z) : null;
        if (!surf) continue;
        if (surf.biome !== 'water') continue;
        const d = Math.hypot(x - spawn.x, z - spawn.z);
        // Far enough that hauling timber is a real trip, not a lap of the spawn.
        if (d < bestDist && d > 70) {
          bestDist = d;
          best = { x, z };
        }
      }
    }

    if (!best) {
      // No water found (dry seed): fall back to a fixed site beside the trail.
      return {
        pos: new THREE.Vector3(spawn.x - 40, terrain.getHeightAt(spawn.x - 40, spawn.z + 30) || 0, spawn.z + 30),
        yaw: 0,
      };
    }

    // Orient the span across the flow: sample two neighbouring cells.
    const axisX = terrain.getSurfaceAt(best.x + 6, best.z)?.biome === 'water';
    const yaw = axisX ? Math.PI / 2 : 0;
    const y = terrain.getHeightAt(best.x, best.z);

    return { pos: new THREE.Vector3(best.x, y, best.z), yaw };
  }

  /* ================================================================== *
   *  watchtower visual
   * ================================================================== */

  _buildWatchtower(tw) {
    const group = new THREE.Group();
    group.position.copy(tw.pos);

    const wood = new THREE.MeshStandardMaterial({ color: 0x8b7355, roughness: 0.9 });
    const dark = new THREE.MeshStandardMaterial({ color: 0x5d4a34, roughness: 0.95 });

    // Four legs.
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.16, 4.4, 6), dark);
        leg.position.set(sx * 0.75, 2.2, sz * 0.75);
        leg.castShadow = true;
        group.add(leg);
      }
    }

    // Deck.
    const deck = new THREE.Mesh(new THREE.BoxGeometry(2.3, 0.16, 2.3), wood);
    deck.position.y = 4.4;
    deck.castShadow = true;
    deck.receiveShadow = true;
    group.add(deck);

    // Cab roof.
    const roof = new THREE.Mesh(new THREE.ConeGeometry(1.9, 1.1, 4), new THREE.MeshStandardMaterial({ color: 0x3f4a3a, roughness: 0.9 }));
    roof.position.y = 5.6;
    roof.rotation.y = Math.PI / 4;
    roof.castShadow = true;
    group.add(roof);

    // Signal beacon.
    const beaconMat = new THREE.MeshStandardMaterial({
      color: 0xe0685c,
      emissive: 0xe0685c,
      emissiveIntensity: 0.9,
    });
    const beacon = new THREE.Mesh(new THREE.SphereGeometry(0.19, 8, 8), beaconMat);
    beacon.position.y = 6.3;
    group.add(beacon);

    group.position.y = tw.pos.y;
    this.scene.add(group);
    tw.group = group;
    tw.beaconMat = beaconMat;
  }

  /* ================================================================== *
   *  lumber mill visual
   * ================================================================== */

  _buildMill(zone) {
    const group = new THREE.Group();
    group.position.copy(zone.pos);

    const wood = new THREE.MeshStandardMaterial({ color: 0x8b7355, roughness: 0.9 });
    const logMat = new THREE.MeshStandardMaterial({ color: 0x6d5433, roughness: 0.95 });

    // Saw bench.
    const bench = new THREE.Mesh(new THREE.BoxGeometry(3.2, 0.35, 1.2), wood);
    bench.position.y = 0.6;
    bench.castShadow = true;
    bench.receiveShadow = true;
    group.add(bench);

    // Legs.
    for (const sx of [-1.3, 1.3]) {
      const leg = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.6, 0.9), wood);
      leg.position.set(sx, 0.3, 0);
      group.add(leg);
    }

    // The bundle stack that shrinks as timber is hauled away.
    const stack = new THREE.Group();
    stack.position.set(-2.6, 0, 0);
    for (let row = 0; row < 2; row += 1) {
      for (let i = 0; i < 3; i += 1) {
        const log = new THREE.Mesh(new THREE.CylinderGeometry(0.19, 0.19, 3.0, 7), logMat);
        log.rotation.z = Math.PI / 2;
        log.position.set(0, 0.25 + row * 0.38, (i - 1) * 0.42);
        log.castShadow = true;
        stack.add(log);
      }
    }
    group.add(stack);
    zone.stack = stack;

    // Sign post.
    const post = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.07, 1.6, 6), wood);
    post.position.set(1.7, 0.8, 0.6);
    group.add(post);
    const sign = new THREE.Mesh(
      new THREE.BoxGeometry(1.1, 0.5, 0.06),
      new THREE.MeshStandardMaterial({ color: 0xd9c79a, roughness: 0.8 }),
    );
    sign.position.set(1.7, 1.5, 0.6);
    group.add(sign);

    this.scene.add(group);
    zone.group = group;
  }

  /* ================================================================== *
   *  fuel depot visual (a haul pickup that is not a sawmill)
   * ================================================================== */

  _buildDepot(zone) {
    const group = new THREE.Group();
    group.position.copy(zone.pos);

    const steel = new THREE.MeshStandardMaterial({ color: 0x7a6a55, roughness: 0.85, metalness: 0.25 });
    const rust = new THREE.MeshStandardMaterial({ color: 0x8a4a2a, roughness: 0.95 });
    const board = new THREE.MeshStandardMaterial({ color: 0xd9c79a, roughness: 0.8 });

    // The tank this site hands out, on two timber cradles.
    const tank = new THREE.Mesh(new THREE.CylinderGeometry(1.1, 1.1, 2.8, 10), steel);
    tank.rotation.z = Math.PI / 2;
    tank.position.y = 1.3;
    tank.castShadow = true;
    group.add(tank);
    for (const sx of [-1, 1]) {
      const cradle = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.7, 1.5), rust);
      cradle.position.set(sx, 0.35, 0);
      group.add(cradle);
    }

    // The drum stack that shrinks as the loads are hauled away.
    const stack = new THREE.Group();
    stack.position.set(2.9, 0, 0.6);
    for (let i = 0; i < 3; i += 1) {
      const drum = new THREE.Mesh(new THREE.CylinderGeometry(0.42, 0.42, 0.95, 8), rust);
      drum.position.set((i % 2) * 0.9, 0.48, i < 2 ? 0 : 0.85);
      drum.castShadow = true;
      stack.add(drum);
    }
    group.add(stack);
    zone.stack = stack;

    // Sign post.
    const post = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.07, 1.6, 6), steel);
    post.position.set(-1.9, 0.8, 0.7);
    group.add(post);
    const sign = new THREE.Mesh(new THREE.BoxGeometry(1.3, 0.5, 0.06), board);
    sign.position.set(-1.9, 1.5, 0.7);
    group.add(sign);

    this.scene.add(group);
    zone.group = group;
  }

  /* ================================================================== *
   *  dead relay mast (the delivery point before the loads arrive)
   * ================================================================== */

  _buildRelay(zone) {
    const group = new THREE.Group();
    group.position.copy(zone.pos);
    group.rotation.y = zone.yaw;

    const steel = new THREE.MeshStandardMaterial({ color: 0x6f6a62, roughness: 0.9, metalness: 0.2 });
    const rust = new THREE.MeshStandardMaterial({ color: 0x7d4a30, roughness: 0.95 });
    const board = new THREE.MeshStandardMaterial({ color: 0xd9c79a, roughness: 0.8 });

    // A leaning, unpowered pylon: the thing the fuel runs are for.
    const pylon = new THREE.Group();
    pylon.rotation.z = 0.16;
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        const leg = new THREE.Mesh(new THREE.BoxGeometry(0.16, 5.6, 0.16), steel);
        leg.position.set(sx * 0.55, 2.8, sz * 0.55);
        leg.castShadow = true;
        pylon.add(leg);
      }
    }
    for (const y of [1.2, 3.2, 5.0]) {
      const brace = new THREE.Mesh(new THREE.BoxGeometry(1.25, 0.1, 1.25), rust);
      brace.position.y = y;
      pylon.add(brace);
    }
    const deadLamp = new THREE.Mesh(
      new THREE.SphereGeometry(0.22, 8, 8),
      new THREE.MeshStandardMaterial({ color: 0x4a4038, roughness: 0.9 }),
    );
    deadLamp.position.y = 5.9;
    pylon.add(deadLamp);
    group.add(pylon);

    // An empty cradle beside the mast: where the drums go.
    const cradle = new THREE.Mesh(new THREE.BoxGeometry(2.6, 0.4, 1.4), steel);
    cradle.position.set(2.6, 0.5, 0);
    cradle.receiveShadow = true;
    group.add(cradle);

    // Warning barrier at the approach.
    for (const side of [-1, 1]) {
      const post = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.06, 1.1, 6), board);
      post.position.set(side * 1.7, 1.9, -2.6);
      group.add(post);
    }
    const bar = new THREE.Mesh(new THREE.BoxGeometry(3.5, 0.16, 0.08), new THREE.MeshStandardMaterial({ color: 0xd9922b, roughness: 0.7 }));
    bar.position.set(0, 2.35, -2.6);
    group.add(bar);

    this.scene.add(group);
    zone.group = group;
  }

  /* ---- the mast that appears when both loads are delivered ---- */

  _buildRelayMast(zone) {
    const mast = new THREE.Group();
    mast.position.copy(zone.pos);
    mast.rotation.y = zone.yaw;

    const steel = new THREE.MeshStandardMaterial({ color: 0x8a8378, roughness: 0.85, metalness: 0.3 });
    const lampMat = new THREE.MeshStandardMaterial({
      color: 0xffc46b,
      emissive: 0xffa733,
      emissiveIntensity: 1.4,
    });

    // Upright lattice, four legs and three braces.
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        const leg = new THREE.Mesh(new THREE.BoxGeometry(0.14, 7.2, 0.14), steel);
        leg.position.set(sx * 0.72, 3.6, sz * 0.72);
        leg.castShadow = true;
        mast.add(leg);
      }
    }
    for (const y of [1.4, 3.6, 5.8]) {
      const brace = new THREE.Mesh(new THREE.BoxGeometry(1.55, 0.09, 1.55), steel);
      brace.position.y = y;
      mast.add(brace);
    }

    // The lit lamp and its guard ring.
    const lamp = new THREE.Mesh(new THREE.SphereGeometry(0.3, 10, 10), lampMat);
    lamp.position.y = 7.5;
    mast.add(lamp);
    const ring = new THREE.Mesh(
      new THREE.TorusGeometry(0.52, 0.05, 6, 16),
      new THREE.MeshStandardMaterial({ color: 0x5d5348, roughness: 0.9 }),
    );
    ring.rotation.x = Math.PI / 2;
    ring.position.y = 7.5;
    mast.add(ring);

    mast.visible = false;
    this.scene.add(mast);
    this.bridgeMesh = mast;
  }

  /* ================================================================== *
   *  broken bridge visual (pillars + a gap)
   * ================================================================== */

  _buildBrokenBridge(zone) {
    const group = new THREE.Group();
    group.position.copy(zone.pos);
    group.rotation.y = zone.yaw;

    const stone = new THREE.MeshStandardMaterial({ color: 0x6f665b, roughness: 0.95 });
    const plank = new THREE.MeshStandardMaterial({ color: 0x8b7355, roughness: 0.9 });

    for (const side of [-1, 1]) {
      // Abutment.
      const abut = new THREE.Mesh(new THREE.BoxGeometry(1.6, 1.4, 4.4), stone);
      abut.position.set(side * 4.2, 0.7, 0);
      abut.castShadow = true;
      abut.receiveShadow = true;
      group.add(abut);

      // A few surviving planks, cantilevered and broken.
      for (let i = 0; i < 3; i += 1) {
        const p = new THREE.Mesh(new THREE.BoxGeometry(0.9, 0.1, 0.9), plank);
        p.position.set(side * (3.2 - i * 0.9), 1.45, (i - 1) * 1.1);
        p.rotation.z = side * (0.05 + i * 0.05);
        p.castShadow = true;
        group.add(p);
      }
    }

    // Warning barrier at the near edge.
    for (const side of [-1, 1]) {
      const post = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.06, 1.1, 6), plank);
      post.position.set(side * 1.6, 1.9, -2.4);
      group.add(post);
    }
    const bar = new THREE.Mesh(new THREE.BoxGeometry(3.4, 0.16, 0.08), new THREE.MeshStandardMaterial({ color: 0xd9922b, roughness: 0.7 }));
    bar.position.set(0, 2.35, -2.4);
    group.add(bar);

    this.scene.add(group);
    zone.group = group;
  }

  /* ---- the span that appears when both bundles are delivered ---- */

  _buildBridgeSpan(zone) {
    const span = new THREE.Group();
    span.position.copy(zone.pos);
    span.rotation.y = zone.yaw;

    const beamMat = new THREE.MeshStandardMaterial({ color: 0x7d6142, roughness: 0.9 });
    const deckMat = new THREE.MeshStandardMaterial({ color: 0xa89273, roughness: 0.95 });
    const railMat = new THREE.MeshStandardMaterial({ color: 0x6b5a44, roughness: 0.9 });

    // Beams along the span.
    for (const side of [-1, 1]) {
      const beam = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.3, 8.6), beamMat);
      beam.position.set(side * 1.35, 1.42, 0);
      beam.castShadow = true;
      span.add(beam);
    }

    // Decking.
    for (let z = -4.1; z <= 4.1; z += 0.46) {
      const plank = new THREE.Mesh(new THREE.BoxGeometry(3.3, 0.1, 0.4), deckMat);
      plank.position.set(0, 1.6, z);
      plank.castShadow = true;
      plank.receiveShadow = true;
      span.add(plank);
    }

    // Railings.
    for (const side of [-1, 1]) {
      for (const y of [1.95, 2.25]) {
        const rail = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.08, 8.4), railMat);
        rail.position.set(side * 1.55, y, 0);
        span.add(rail);
      }
      for (let z = -4; z <= 4; z += 1.35) {
        const post = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.06, 0.85, 6), railMat);
        post.position.set(side * 1.55, 1.98, z);
        span.add(post);
      }
    }

    span.visible = false;
    this.scene.add(span);
    this.bridgeMesh = span;
  }

  /* ---- a plank span over a real river: broken, then rebuilt ---- */

  _spanSpec() {
    return this.kit.span || { length: 12, width: 3.6, deckLift: 1.4 };
  }

  /** Absolute height of the finished deck, above both banks and the water. */
  _bridgeDeckY(zone) {
    const spec = this._spanSpec();
    const water = this.terrain?.waterLevel ?? 1.1;
    const yaw = zone.yaw || 0;
    const farX = zone.pos.x + Math.sin(yaw) * (spec.length ?? 12);
    const farZ = zone.pos.z + Math.cos(yaw) * (spec.length ?? 12);
    const farBank = this.terrain?.getHeightAt ? this.terrain.getHeightAt(farX, farZ) : zone.pos.y;
    // A span that met only the near bank would leave the far ramp climbing a
    // step; the deck clears the higher of the two abutments.
    const banks = Math.max(zone.pos.y, Number.isFinite(farBank) ? farBank : zone.pos.y);
    return Math.max(banks + (spec.deckLift ?? 1.4), water + 2.4);
  }

  _buildPlankBridge(zone) {
    const group = new THREE.Group();
    group.position.copy(zone.pos);
    group.rotation.y = zone.yaw;

    const stone = new THREE.MeshStandardMaterial({ color: 0x77736a, roughness: 0.96 });
    const plank = new THREE.MeshStandardMaterial({ color: 0x8b7355, roughness: 0.9 });
    const warning = new THREE.MeshStandardMaterial({ color: 0xd9922b, roughness: 0.7 });
    const spec = this._spanSpec();
    const length = Math.max(8, spec.length ?? 12);
    const width = spec.width ?? 4.8;

    // One abutment at each end of the future span.
    for (const z of [0, length]) {
      const abut = new THREE.Mesh(new THREE.BoxGeometry(width + 2.8, 1.8, 3.4), stone);
      abut.position.set(0, 0.1, z);
      abut.castShadow = true;
      abut.receiveShadow = true;
      group.add(abut);
    }

    // The broken south lip: a few planks hanging over the water.
    for (let i = 0; i < 4; i += 1) {
      const broken = new THREE.Mesh(new THREE.BoxGeometry(0.9, 0.12, width * 0.4), plank);
      broken.position.set((i - 1.5) * 0.95, 1.05 - i * 0.22, 1.4 + i * 0.5);
      broken.rotation.z = (i - 1.5) * 0.09;
      broken.castShadow = true;
      group.add(broken);
    }

    // Barricade across the approach.
    for (const side of [-1, 1]) {
      const post = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.07, 1.2, 6), plank);
      post.position.set(side * 1.7, 1.2, -2.4);
      group.add(post);
    }
    const bar = new THREE.Mesh(new THREE.BoxGeometry(3.6, 0.18, 0.1), warning);
    bar.position.set(0, 1.72, -2.4);
    group.add(bar);

    this.scene.add(group);
    zone.group = group;
  }

  _buildPlankSpan(zone) {
    const spec = this._spanSpec();
    const length = Math.max(8, spec.length ?? 12);
    const width = spec.width ?? 4.8;
    const deckY = this._bridgeDeckY(zone) - zone.pos.y;
    this._plankSpan = { length, width };

    const span = new THREE.Group();
    span.position.copy(zone.pos);
    span.rotation.y = zone.yaw;

    const beamMat = new THREE.MeshStandardMaterial({ color: 0x6d5637, roughness: 0.92 });
    const deckMat = new THREE.MeshStandardMaterial({ color: 0xa89273, roughness: 0.95 });
    const railMat = new THREE.MeshStandardMaterial({ color: 0x6b5a44, roughness: 0.9 });

    // Longitudinal beams under the planks.
    for (const side of [-1, 1]) {
      const beam = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.32, length), beamMat);
      beam.position.set(side * (width / 2 - 0.25), deckY - 0.24, length / 2);
      beam.castShadow = true;
      span.add(beam);
    }

    // Decking.
    for (let z = 0.28; z < length; z += 0.55) {
      const plank = new THREE.Mesh(new THREE.BoxGeometry(width, 0.12, 0.5), deckMat);
      plank.position.set(0, deckY, z);
      plank.castShadow = true;
      plank.receiveShadow = true;
      span.add(plank);
    }

    // Railings down both sides.
    for (const side of [-1, 1]) {
      for (const y of [0.55, 1.0]) {
        const rail = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.08, length), railMat);
        rail.position.set(side * (width / 2 - 0.08), deckY + y, length / 2);
        span.add(rail);
      }
      for (let z = 0.6; z < length; z += 2.4) {
        const post = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.06, 1.1, 6), railMat);
        post.position.set(side * (width / 2 - 0.08), deckY + 0.55, z);
        span.add(post);
      }
    }

    // Approach ramps from each bank up to the deck.
    const rampLength = 16;
    for (const [centerZ, pitch] of [
      [-rampLength / 2, -Math.atan2(deckY, rampLength)],
      [length + rampLength / 2, Math.atan2(deckY, rampLength)],
    ]) {
      const ramp = new THREE.Mesh(new THREE.BoxGeometry(width, 0.18, rampLength), deckMat);
      ramp.position.set(0, deckY / 2, centerZ);
      ramp.rotation.x = pitch;
      ramp.castShadow = true;
      ramp.receiveShadow = true;
      span.add(ramp);
    }

    span.visible = false;
    this.scene.add(span);
    this.bridgeMesh = span;
  }

  _addPlankBridgeCollider() {
    if (this.bridgeBody || !this._plankSpan) return;
    const zone = this.bridgeZone;
    const { length, width } = this._plankSpan;
    const deckY = this._bridgeDeckY(zone);
    const yaw = zone.yaw || 0;
    const sin = Math.sin(yaw);
    const cos = Math.cos(yaw);

    const add = (localZ, y, pitch, halfLength) => {
      const body = new CANNON.Body({
        mass: 0,
        material: this.groundMaterial,
        shape: new CANNON.Box(new CANNON.Vec3(width / 2, 0.15, halfLength)),
      });
      body.position.set(zone.pos.x + sin * localZ, y, zone.pos.z + cos * localZ);
      // Yaw the box onto the span first, then pitch it about its own local X:
      // setFromEuler alone composes the other way round and rolls the ramps.
      const qYaw = new CANNON.Quaternion();
      qYaw.setFromEuler(0, yaw, 0);
      const qPitch = new CANNON.Quaternion();
      qPitch.setFromEuler(pitch, 0, 0);
      qYaw.mult(qPitch, body.quaternion);
      body.aabbNeedsUpdate = true;
      body.updateAABB();
      this.world.addBody(body);
      if (!this.bridgeBody) this.bridgeBody = body;
      else (this.bridgeRampBodies ||= []).push(body);
    };

    add(length / 2, deckY - 0.15, 0, length / 2);
    const rampLength = 16;
    const lift = deckY - zone.pos.y;
    add(-rampLength / 2, deckY / 2 - 0.15, -Math.atan2(lift, rampLength), rampLength / 2);
    add(length + rampLength / 2, deckY / 2 - 0.15, Math.atan2(lift, rampLength), rampLength / 2);
  }

  _addBridgeCollider() {
    if (this.bridgeBody) return;
    if (this._bridgeKind === 'plank') {
      this._addPlankBridgeCollider();
      return;
    }
    const zone = this.bridgeZone;
    const body = new CANNON.Body({
      mass: 0,
      material: this.groundMaterial,
      shape: new CANNON.Box(new CANNON.Vec3(1.8, 0.12, 4.4)),
    });
    body.position.set(zone.pos.x, zone.pos.y + 1.62, zone.pos.z);
    body.quaternion.setFromEuler(0, zone.yaw, 0);
    body.aabbNeedsUpdate = true;
    body.updateAABB();
    this.world.addBody(body);
    this.bridgeBody = body;
  }

  /* ================================================================== *
   *  per-frame checks
   * ================================================================== */

  /**
   * What the player should do next, as one place both the HUD and the squad can
   * agree on. A 2 km valley with no minimap needs a direction, not just a
   * counter: the trailer comes first when loaded, then the nearest unscouted
   * tower, then the next load.
   */
  nextObjective(position = null) {
    const p = position || this.vehicle.body.position;
    const nearest = (zones, keep) => {
      let best = null;
      let bestDistance = Infinity;
      for (const zone of zones) {
        if (!zone || (keep && !keep(zone))) continue;
        const distance = Math.hypot(zone.pos.x - p.x, zone.pos.z - p.z);
        if (distance < bestDistance) {
          bestDistance = distance;
          best = zone;
        }
      }
      return best ? { zone: best, distance: bestDistance } : null;
    };

    if (this.bundlesInTrailer > 0 && !this.bridgeBuilt) {
      const drop = nearest([this.bridgeZone]);
      if (drop) return { kind: 'deliver', label: this.kit.dropLabel, ...drop };
    }

    const tower = nearest(this.watchtowers, (tw) => !this.discovered.has(tw.id));
    if (tower) return { kind: 'scout', label: 'TOWER', ...tower };

    if (this.bundlesDelivered < BUNDLES_NEEDED && !this.bridgeBuilt) {
      const load = nearest([this.millZone]);
      if (load) return { kind: 'load', label: this.kit.pickupLabel, ...load };
    }

    return null;
  }

  update(dt, now = 0) {
    const v = this.vehicle.body.position;

    // ---- scouting
    for (const tw of this.watchtowers) {
      const found = this.discovered.has(tw.id);
      const d = Math.hypot(tw.pos.x - v.x, tw.pos.z - v.z);
      if (!found && d < tw.radius) this.discoverTower(tw.id);

      if (tw.beaconMat) {
        const pulse = found ? 0.05 : 0.55 + 0.45 * Math.sin(now * 0.004 + tw.pos.x * 0.01);
        tw.beaconMat.emissiveIntensity = pulse;
      }
    }

    // ---- timber loading at the mill
    if (this.bundlesInTrailer < BUNDLES_NEEDED && this.bundlesDelivered < BUNDLES_NEEDED) {
      const dm = Math.hypot(this.millZone.pos.x - v.x, this.millZone.pos.z - v.z);
      if (dm < this.millZone.radius) this.loadTimber();
    }

    // ---- timber delivery at the bridge
    if (this.bundlesInTrailer > 0 && !this.bridgeBuilt) {
      const dd = Math.hypot(this.bridgeZone.pos.x - v.x, this.bridgeZone.pos.z - v.z);
      if (dd < this.bridgeZone.radius) this.deliverTimber();
    }
  }

  /* ================================================================== *
   *  scouting
   * ================================================================== */

  discoverTower(towerId) {
    if (this.discovered.has(towerId)) return false;
    const tw = this.watchtowers.find((t) => t.id === towerId);
    if (!tw) return false;

    this.discovered.add(towerId);
    this._applyFogReveal(this.discovered.size);

    this._toast(`SCOUTED ${this.discovered.size}/${this.watchtowers.length} — ${tw.name.toUpperCase()}`, 'good');
    this._notify();

    this.networkManager?.sendMissionEvent('discover', { towerId });
    return true;
  }

  /** Each tower permanently pushes the fog wall back for the whole squad. */
  _applyFogReveal(count) {
    const fog = this.scene.fog;
    if (!fog) return;
    const base = this._fogBase || (this._fogBase = { near: fog.near, far: fog.far });
    fog.near = base.near + count * 26;
    fog.far = base.far + count * 120;
  }

  /* ================================================================== *
   *  timber
   * ================================================================== */

  _squadSize() {
    return this.networkManager ? 1 + this.networkManager.remotePlayerCount : 1;
  }

  loadTimber() {
    if (this.bundlesInTrailer >= BUNDLES_NEEDED) return;
    if (this.bundlesDelivered + this.bundlesInTrailer >= BUNDLES_NEEDED) return;

    // A convoy loads both bundles at once; solo takes one trip per bundle.
    const capacity = Math.max(BUNDLE_MIN, Math.min(BUNDLES_NEEDED, this._squadSize()));
    const room = BUNDLES_NEEDED - this.bundlesDelivered;
    const take = Math.max(0, Math.min(capacity, room));
    if (take <= 0) return;

    this.bundlesInTrailer = take;
    this.timberLoaded = true;
    this._syncTrailerVisual();

    this._toast(take > 1 ? this.kit.convoyToast(take) : this.kit.loadToast, 'good');
    this._notify();
    this.networkManager?.sendMissionEvent('timber-load', { bundles: take });
  }

  unloadTimber() {
    if (!this.bundlesInTrailer) return;
    this.bundlesInTrailer = 0;
    this.timberLoaded = false;
    this._syncTrailerVisual();
    this._persistLocal();
    this.networkManager?.sendMissionEvent('timber-load', { bundles: 0 });
  }

  deliverTimber() {
    if (!this.bundlesInTrailer) return;
    const amount = this.bundlesInTrailer;

    this.bundlesInTrailer = 0;
    this.timberLoaded = false;
    this.bundlesDelivered = Math.min(BUNDLES_NEEDED, this.bundlesDelivered + amount);
    this._syncTrailerVisual();

    if (this.bundlesDelivered >= BUNDLES_NEEDED) {
      this.buildBridge(false);
    } else {
      this._toast(this.kit.deliverToast(this.bundlesDelivered), 'good');
    }

    this._notify();
    this.networkManager?.sendMissionEvent('timber-deliver', {
      bundles: amount,
      delivered: this.bundlesDelivered,
    });
  }

  /** The side effects of a finished bridge, silent so a save can replay them. */
  _applyBridgeBuilt() {
    this.bridgeBuilt = true;
    this.bundlesDelivered = BUNDLES_NEEDED;
    if (this.bridgeMesh) this.bridgeMesh.visible = true;
    this._addBridgeCollider();
    if (this.millZone?.stack) this.millZone.stack.visible = false;
  }

  buildBridge(broadcast = true) {
    if (this.bridgeBuilt) return;
    this._applyBridgeBuilt();

    this._toast(this.kit.completeToast, 'good');
    this._notify();
    if (broadcast) this.networkManager?.sendMissionEvent('timber-deliver', { bundles: 0, delivered: BUNDLES_NEEDED });
  }

  _syncTrailerVisual() {
    if (!this.trailer) return;
    if (typeof this.trailer.setLoaded === 'function') {
      this.trailer.setLoaded(this.bundlesInTrailer > 0);
    }
  }

  /* ================================================================== *
   *  network
   * ================================================================== */

  applyEvent(sourceId, payload) {
    if (!payload) return;
    const type = payload.event ?? payload.type;
    if (!type) return;

    switch (type) {
      case 'discover': {
        const tw = this.watchtowers.find((t) => t.id === payload.towerId);
        if (tw && !this.discovered.has(tw.id)) {
          this.discovered.add(tw.id);
          this._applyFogReveal(this.discovered.size);
          this._toast(`TEAMMATE SCOUTED ${tw.name.toUpperCase()}`);
          this._notify();
        }
        break;
      }

      case 'timber-load': {
        const bundles = Number(payload.bundles) || 0;
        // A teammate hauling does not move OUR trailer; only our own load shows.
        if (payload.playerId === this.networkManager?.localPeerId) break;
        this._toast(bundles > 0 ? `TEAMMATE LOADED ${bundles} BUNDLE${bundles > 1 ? 'S' : ''}` : 'TIMBER UNLOADED');
        break;
      }

      case 'timber-deliver': {
        const delivered = Number(payload.delivered) || 0;
        if (delivered >= BUNDLES_NEEDED) {
          if (!this.bridgeBuilt) {
            this._toast('TEAMMATE FINISHED THE BRIDGE', 'good');
            this.buildBridge(true);
          }
        } else if (delivered > this.bundlesDelivered) {
          this.bundlesDelivered = delivered;
          this._toast(`DELIVERED ${delivered}/${BUNDLES_NEEDED}`);
          this._notify();
        }
        break;
      }

      default:
        break;
    }
  }

  /* ================================================================== *
   *  local persistence
   * ================================================================== */

  /**
   * Co-op mission state belongs to the host. A joiner's copy is whatever the
   * host's `host-sync` delivered, so writing it back would erase this player's
   * own expedition after one session with a squad. Solo play and hosting save.
   */
  _canPersist() {
    return this.networkManager?.role !== 'joiner';
  }

  _persistLocal() {
    if (!this._canPersist()) return;
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify({
        v: SAVE_VERSION,
        discovered: [...this.discovered],
        bundlesDelivered: this.bundlesDelivered,
        bundlesInTrailer: this.bundlesInTrailer,
        bridgeBuilt: this.bridgeBuilt,
        savedAt: Date.now(),
      }));
    } catch {
      // Private mode or a full quota: the expedition simply does not persist.
    }
  }

  _notify() {
    this._persistLocal();
    this.onStateChange?.(this.getState());
  }

  /** Put a saved expedition back, silently. Runs once, after setup(). */
  _restoreLocal() {
    let saved = null;
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (!raw) return false;
      saved = JSON.parse(raw);
    } catch {
      return false;
    }
    if (!saved || typeof saved !== 'object') return false;

    // A tower that this build no longer has is dropped rather than trusted.
    const known = new Set(this.watchtowers.map((tw) => tw.id));
    const discovered = Array.isArray(saved.discovered)
      ? saved.discovered.filter((id) => known.has(id))
      : [];
    this.discovered = new Set(discovered);
    if (this.discovered.size) this._applyFogReveal(this.discovered.size);

    this.bundlesDelivered = clampInt(saved.bundlesDelivered, 0, BUNDLES_NEEDED);
    this.bundlesInTrailer = clampInt(
      saved.bundlesInTrailer,
      0,
      BUNDLES_NEEDED - this.bundlesDelivered,
    );
    this.timberLoaded = this.bundlesInTrailer > 0;
    this._syncTrailerVisual();

    if (saved.bridgeBuilt || this.bundlesDelivered >= BUNDLES_NEEDED) {
      this._applyBridgeBuilt();
    }

    this._lastTowerCount = this.discovered.size;
    this._lastDelivered = this.bundlesDelivered;
    return true;
  }

  /* ================================================================== *
   *  serialisation
   * ================================================================== */

  getState() {
    return {
      discovered: [...this.discovered],
      bundlesDelivered: this.bundlesDelivered,
      bridgeBuilt: this.bridgeBuilt,
      timberLoaded: this.bundlesInTrailer > 0,
      bundlesInTrailer: this.bundlesInTrailer,
    };
  }

  setState(state) {
    if (!state) return;

    this.discovered = new Set(state.discovered || []);
    this._applyFogReveal(this.discovered.size);

    this.bundlesDelivered = Math.min(BUNDLES_NEEDED, Number(state.bundlesDelivered) || 0);
    const built = !!state.bridgeBuilt || this.bundlesDelivered >= BUNDLES_NEEDED;

    if (built) {
      this.bridgeBuilt = false; // allow buildBridge to run its side effects
      this.buildBridge(false);
    }

    this._lastTowerCount = this.discovered.size;
    this._lastDelivered = this.bundlesDelivered;
  }

  /* ---- HUD convenience ---- */
  getProgress() {
    return {
      towers: this.discovered.size,
      towersTotal: this.watchtowers.length,
      haulLabel: this.kit.label,
      bundlesDelivered: this.bundlesDelivered,
      bundlesTotal: BUNDLES_NEEDED,
      bridgeBuilt: this.bridgeBuilt,
    };
  }
}
