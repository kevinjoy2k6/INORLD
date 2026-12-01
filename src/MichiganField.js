/* ============================================================================
 * MichiganField — the built world of Black River
 *
 *  TerrainSystem owns the ground; this owns what people put on it: the town,
 *  the farm, the mill, the works and the dam, the three permanent crossings,
 *  the upgrade crates and the garage you can actually use. Everything static
 *  is merged per settlement and per material, then hidden as a whole once the
 *  camera is past its draw distance, so a nine-building town is a handful of
 *  draw calls instead of a hundred and none of them cost anything from a ridge
 *  away.
 *
 *  The permanent bridges are flush with the graded causeway the terrain builds
 *  across them (see MichiganAtlas `fordFloorAt`): driving over the deck is
 *  driving on the road, so no special collider is needed. The Old Bridge is the
 *  exception — it is a real span over deep water, built by MissionManager when
 *  the second plank load arrives.
 * ========================================================================== */

import * as THREE from 'three';
import * as CANNON from 'cannon-es';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { POIS, BRIDGES, UPGRADES, MAP } from './Atlas.js';

const UPGRADE_KEY = `INORLD_UPGRADES_${MAP.id}`;
const CULL_DISTANCE = 520;

/** Where each kind of building stands relative to its POI. */
const SITE_OFFSETS = {
  garage: { dx: 0, dz: -20 },
  warehouse: { dx: 0, dz: -20 },
  store: { dx: 0, dz: -18 },
  farm: { dx: -26, dz: -12 },
  mill: { dx: -26, dz: -14 },
  factory: { dx: 0, dz: -24 },
  dam: { dx: 0, dz: 22 },
  bridge: { dx: 0, dz: 0 },
};

export class MichiganField {
  constructor({ scene, terrain, world, groundMaterial, vehicle = null, onToast = null }) {
    this.scene = scene;
    this.terrain = terrain;
    this.world = world;
    this.groundMaterial = groundMaterial;
    this.vehicle = vehicle;
    this.onToast = onToast;

    this.group = new THREE.Group();
    this.group.name = 'MichiganField';
    this.scene.add(this.group);

    this.sites = [];
    this.bodies = [];
    this.upgrades = [];
    this.found = new Set();
    this.noticed = new Set();
    this._garageTimer = 0;
    this._time = 0;

    this.materials = this._createMaterials();
    this._restore();

    this._buildBridges();
    this._buildSettlements();
    this._buildUpgrades();
  }

  setToaster(fn) {
    this.onToast = fn;
  }

  _toast(text) {
    if (this.onToast) this.onToast(text);
  }

  /* ---------------- materials ---------------- */

  _createMaterials() {
    const standard = (color, extra = {}) => new THREE.MeshStandardMaterial({
      color,
      roughness: 0.92,
      flatShading: true,
      ...extra,
    });
    return {
      wall: standard(0x9a8a6e),
      wallDark: standard(0x6d6a5c),
      barn: standard(0x8e4034),
      roof: standard(0x4b5057),
      roofRust: standard(0x7a5541),
      timber: standard(0x6b5337),
      concrete: standard(0xb4b1a4),
      metal: standard(0x8d959a, { metalness: 0.3, roughness: 0.6 }),
      dark: standard(0x2f3438),
      door: standard(0x4e453a),
      sign: standard(0xe0b45c, { emissive: 0x9a6a18, emissiveIntensity: 0.25 }),
      crate: standard(0x5f6266, { metalness: 0.35, roughness: 0.55 }),
      crateLid: standard(0xf0c568, { emissive: 0xc68a24, emissiveIntensity: 0.9 }),
    };
  }

  /* ---------------- static building helpers ---------------- */

  _box(group, material, size, position, rotationY = 0, rotationX = 0) {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(size[0], size[1], size[2]), material);
    mesh.position.set(position[0], position[1], position[2]);
    mesh.rotation.set(rotationX, rotationY, 0);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    group.add(mesh);
    return mesh;
  }

  _cylinder(group, material, radiusTop, radiusBottom, height, segments, position) {
    const mesh = new THREE.Mesh(
      new THREE.CylinderGeometry(radiusTop, radiusBottom, height, segments),
      material,
    );
    mesh.position.set(position[0], position[1], position[2]);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    group.add(mesh);
    return mesh;
  }

  /** Merge every mesh in `source` into one mesh per material under a new group. */
  _bake(source, center) {
    source.updateMatrixWorld(true);
    const buckets = new Map();
    source.traverse((child) => {
      if (!child.isMesh) return;
      const geometry = child.geometry.clone();
      geometry.applyMatrix4(child.matrixWorld);
      const list = buckets.get(child.material);
      if (list) list.push(geometry);
      else buckets.set(child.material, [geometry]);
    });

    const site = new THREE.Group();
    for (const [material, geometries] of buckets) {
      const merged = geometries.length === 1
        ? geometries[0]
        : mergeGeometries(geometries, false) || geometries[0];
      const mesh = new THREE.Mesh(merged, material);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      site.add(mesh);
    }
    this.group.add(site);
    this.sites.push({ group: site, x: center.x, z: center.z });
    return site;
  }

  _addBuildingCollider(x, z, yaw, width, depth, height) {
    const body = new CANNON.Body({
      mass: 0,
      material: this.groundMaterial,
      shape: new CANNON.Box(new CANNON.Vec3(width / 2, height / 2, depth / 2)),
    });
    body.position.set(x, this.terrain.getHeightAt(x, z) + height / 2, z);
    body.quaternion.setFromEuler(0, yaw, 0);
    body.aabbNeedsUpdate = true;
    body.updateAABB();
    this.world.addBody(body);
    this.bodies.push(body);
  }

  /* ---------------- the permanent crossings ---------------- */

  _buildBridges() {
    for (const bridge of BRIDGES) {
      const group = new THREE.Group();
      group.position.set(bridge.x, 0, bridge.z);
      group.rotation.y = bridge.yaw;

      const style = bridge.style;
      const deckMat = style === 'timber'
        ? this.materials.timber
        : style === 'dam'
          ? this.materials.concrete
          : this.materials.metal;
      const railMat = style === 'timber' ? this.materials.timber : this.materials.metal;

      const half = bridge.length / 2;
      const step = 2.6;
      let previous = null;

      for (let z = -half; z <= half + 0.01; z += step) {
        // The corridor is graded to the deck already; follow the finished
        // ground so a deck at either abutment never floats or buries itself.
        const wx = bridge.x + Math.sin(bridge.yaw) * z;
        const wz = bridge.z + Math.cos(bridge.yaw) * z;
        const h = this.terrain.getHeightAt(wx, wz);
        this._box(group, deckMat, [bridge.width, 0.16, step + 0.06], [0, h + 0.02, z]);

        if (style === 'timber') {
          // Cross planks read as timber rather than a steel plate.
          for (const side of [-1, 1]) {
            this._box(group, railMat, [0.14, 1.05, 0.14], [side * bridge.width * 0.46, h + 0.5, z]);
          }
        } else {
          for (const side of [-1, 1]) {
            this._box(group, railMat, [0.18, 0.9, step + 0.1], [side * bridge.width * 0.46, h + 0.6, z]);
          }
        }

        if (previous && Math.abs(previous.h - h) > 0.15) {
          // A short riser fills the gap between deck segments on a grade.
          this._box(
            group,
            this.materials.concrete,
            [bridge.width, Math.abs(previous.h - h) + 0.2, step],
            [0, (previous.h + h) / 2, z - step / 2],
          );
        }
        previous = { h, z };

        // Piers every third segment, only where the deck clears the water.
        const water = this.terrain.waterLevel ?? 1.1;
        if (Math.abs(Math.round(z / step)) % 3 === 0 && h > water + 1.2) {
          this._box(
            group,
            this.materials.concrete,
            [1.2, h - water, 1.2],
            [0, (h + water) / 2 - 0.2, z],
          );
        }
      }

      if (style === 'dam') {
        // Two control towers and a low parapet: a dam reads as a dam.
        for (const side of [-1, 1]) {
          const z = side * bridge.length * 0.28;
          const wx = bridge.x + Math.sin(bridge.yaw) * z;
          const wz = bridge.z + Math.cos(bridge.yaw) * z;
          const h = this.terrain.getHeightAt(wx, wz);
          this._box(group, this.materials.concrete, [3.2, 6.4, 4.2], [side * 2.2, h + 3.2, z]);
          this._box(group, this.materials.dark, [2.4, 1.4, 0.2], [side * 2.2, h + 4.6, z + 2.15]);
        }
      }

      this.group.add(group);
      this.sites.push({ group, x: bridge.x, z: bridge.z });
    }
  }

  /* ---------------- settlements ---------------- */

  _buildSettlements() {
    for (const poi of POIS) {
      if (poi.kind === 'bridge') continue;
      const offset = SITE_OFFSETS[poi.kind] || SITE_OFFSETS.warehouse;
      const x = poi.x + Math.cos(poi.yaw || 0) * offset.dx - Math.sin(poi.yaw || 0) * offset.dz;
      const z = poi.z + Math.sin(poi.yaw || 0) * offset.dx + Math.cos(poi.yaw || 0) * offset.dz;
      const y = this.terrain.getHeightAt(x, z);
      const group = new THREE.Group();
      group.position.set(x, y, z);
      group.rotation.y = poi.yaw || 0;

      switch (poi.kind) {
        case 'garage':
          this._garage(group);
          break;
        case 'warehouse':
          this._warehouse(group);
          break;
        case 'store':
          this._store(group);
          break;
        case 'farm':
          this._farm(group);
          break;
        case 'mill':
          this._mill(group);
          break;
        case 'factory':
          this._factory(group);
          break;
        case 'dam':
          this._dam(group);
          break;
        default:
          this._warehouse(group);
          break;
      }

      this._bake(group, { x, z });

      // One footprint collider per building, oriented with it.
      const footprint = this._footprint(poi.kind);
      this._addBuildingCollider(
        x + Math.sin(poi.yaw || 0) * footprint.dz,
        z + Math.cos(poi.yaw || 0) * footprint.dz,
        poi.yaw || 0,
        footprint.w,
        footprint.d,
        footprint.h,
      );
    }
  }

  _footprint(kind) {
    switch (kind) {
      case 'garage': return { w: 18, d: 13, h: 6.5, dz: 0 };
      case 'warehouse': return { w: 20, d: 13, h: 7.5, dz: 0 };
      case 'store': return { w: 12, d: 10, h: 5, dz: 0 };
      case 'farm': return { w: 17, d: 11, h: 7, dz: 0 };
      case 'mill': return { w: 18, d: 13, h: 8, dz: 0 };
      case 'factory': return { w: 26, d: 15, h: 8, dz: 0 };
      case 'dam': return { w: 14, d: 12, h: 8, dz: 0 };
      default: return { w: 16, d: 12, h: 6, dz: 0 };
    }
  }

  _garage(g) {
    this._box(g, this.materials.wall, [18, 5.4, 13], [0, 2.7, 0]);
    this._box(g, this.materials.roof, [19, 0.4, 14], [0, 5.6, 0], 0, 0.04);
    // Two roll-up bays facing the forecourt.
    for (const x of [-4.6, 4.6]) {
      this._box(g, this.materials.door, [6.4, 4.2, 0.25], [x, 2.2, 6.55]);
      this._box(g, this.materials.dark, [6.8, 0.35, 0.5], [x, 4.4, 6.6]);
    }
    // Sign band over the doors.
    this._box(g, this.materials.sign, [9.5, 1.2, 0.3], [0, 5.0, 6.7]);
    // Pumps on the forecourt.
    for (const x of [-1.6, 1.6]) {
      this._box(g, this.materials.metal, [0.9, 1.7, 0.7], [x, 0.85, 10.2]);
      this._box(g, this.materials.dark, [0.6, 0.5, 0.1], [x, 1.35, 10.58]);
    }
    this._box(g, this.materials.concrete, [12, 0.22, 7], [0, 0.11, 10]);
  }

  _warehouse(g) {
    this._box(g, this.materials.wallDark, [20, 6.4, 13], [0, 3.2, 0]);
    this._box(g, this.materials.roof, [21, 0.35, 13.8], [0, 6.55, 0], 0, 0.05);
    this._box(g, this.materials.concrete, [20, 1.1, 3.4], [0, 0.55, 8.2]);
    for (const x of [-6, 0, 6]) {
      this._box(g, this.materials.door, [4, 4.2, 0.22], [x, 2.4, 6.55]);
      this._box(g, this.materials.sign, [4.2, 0.4, 0.26], [x, 4.8, 6.58]);
    }
    // Shipping containers parked beside the dock.
    for (const [i, color] of [[0, 0x8a5a3a], [1, 0x3f5f74]].entries()) {
      this._box(
        g,
        new THREE.MeshStandardMaterial({ color, roughness: 0.9, flatShading: true }),
        [7, 2.6, 2.7],
        [-7 + i * 5.4, 1.3, 12.5],
      );
    }
  }

  _store(g) {
    this._box(g, this.materials.wall, [12, 4.2, 10], [0, 2.1, 0]);
    this._box(g, this.materials.sign, [8, 1.1, 0.3], [0, 4.0, 5.1]);
    this._box(g, this.materials.roof, [13, 0.3, 11], [0, 4.35, 0], 0, 0.05);
    this._box(g, this.materials.door, [3.2, 3, 0.2], [0, 1.5, 5.02]);
    // A trailer for sale out front.
    this._box(g, this.materials.metal, [4.6, 1.4, 2.2], [0, 1.05, 9.4]);
    this._box(g, this.materials.dark, [0.4, 0.5, 0.4], [-2.2, 0.45, 9.4]);
    this._box(g, this.materials.dark, [0.4, 0.5, 0.4], [2.2, 0.45, 9.4]);
    this._cylinder(g, this.materials.concrete, 0.25, 0.25, 0.3, 8, [-2.2, 0.3, 10.3]);
    this._cylinder(g, this.materials.concrete, 0.25, 0.25, 0.3, 8, [2.2, 0.3, 10.3]);
  }

  _farm(g) {
    this._box(g, this.materials.barn, [17, 6, 11], [0, 3, 0]);
    // Gable roof: two plates leaning into a ridge.
    this._box(g, this.materials.roof, [17.6, 0.35, 6.6], [0, 7.3, -2.8], 0, 0.5);
    this._box(g, this.materials.roof, [17.6, 0.35, 6.6], [0, 7.3, 2.8], 0, -0.5);
    this._box(g, this.materials.door, [4.4, 4.6, 0.24], [0, 2.3, 5.55]);
    this._box(g, this.materials.dark, [0.2, 4.6, 0.3], [0, 2.3, 5.7]);
    // Silo and farmhouse.
    this._cylinder(g, this.materials.metal, 2.3, 2.3, 10, 10, [11, 5, 1]);
    this._cylinder(g, this.materials.roof, 0.2, 2.5, 1.4, 10, [11, 10.7, 1]);
    this._box(g, this.materials.wall, [8, 4.4, 7], [-13, 2.2, 2]);
    this._box(g, this.materials.roof, [8.8, 0.3, 7.8], [-13, 4.55, 2], 0, 0.06);
    // Fence line along the yard.
    for (let i = -3; i <= 3; i += 1) {
      this._box(g, this.materials.timber, [0.16, 1.2, 0.16], [i * 3.4, 0.6, 12]);
    }
    this._box(g, this.materials.timber, [21, 0.12, 0.12], [0, 1.05, 12]);
  }

  _mill(g) {
    this._box(g, this.materials.wallDark, [18, 6.2, 13], [0, 3.1, 0]);
    this._box(g, this.materials.roofRust, [19, 0.35, 14], [0, 6.35, 0], 0, 0.06);
    this._box(g, this.materials.door, [7, 5, 0.24], [2, 2.5, 6.55]);
    // Sawdust stack and log deck.
    this._cylinder(g, this.materials.timber, 2.6, 3.1, 2.4, 10, [-9, 1.2, 9]);
    for (let row = 0; row < 3; row += 1) {
      for (let i = 0; i < 4 - row; i += 1) {
        const log = new THREE.Mesh(
          new THREE.CylinderGeometry(0.42, 0.46, 9, 6),
          this.materials.timber,
        );
        log.rotation.z = Math.PI / 2;
        log.position.set(-5 + i * 0.95 + row * 0.47, 0.5 + row * 0.82, 10.5);
        log.castShadow = true;
        g.add(log);
      }
    }
    // The water tower the yard is known by.
    for (const [dx, dz] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
      this._box(g, this.materials.timber, [0.22, 9, 0.22], [-15 + dx * 0.9, 4.5, -9 + dz * 0.9]);
    }
    this._cylinder(g, this.materials.timber, 2.6, 2.6, 3.2, 10, [-15, 12, -9]);
    this._cylinder(g, this.materials.roof, 0.2, 2.8, 1.2, 10, [-15, 14.2, -9]);
  }

  _factory(g) {
    this._box(g, this.materials.wallDark, [26, 6.8, 15], [0, 3.4, 0]);
    // Sawtooth roof: four lean-to plates.
    for (let i = 0; i < 4; i += 1) {
      this._box(g, this.materials.roof, [6.8, 0.3, 15.6], [-9.4 + i * 6.4, 7.2, 0], 0, 0.35);
    }
    for (const x of [-8, 0, 8]) {
      this._box(g, this.materials.door, [5, 4.6, 0.24], [x, 2.4, 7.55]);
    }
    // Stacks.
    for (const x of [-10, 0, 10]) {
      this._cylinder(g, this.materials.concrete, 1.1, 1.4, 12, 8, [x, 12.0, -6]);
    }
    this._box(g, this.materials.concrete, [24, 1.2, 3], [0, 0.6, 9]);
  }

  _dam(g) {
    this._box(g, this.materials.concrete, [14, 7, 12], [0, 3.5, 0]);
    this._box(g, this.materials.dark, [12, 2.2, 0.24], [0, 3.8, 6.05]);
    this._box(g, this.materials.sign, [6, 0.9, 0.3], [0, 6.4, 6.1]);
    this._box(g, this.materials.roof, [15, 0.4, 13], [0, 7.2, 0], 0, 0.03);
    // Spillway gates beside the control house.
    for (const side of [-1, 1]) {
      this._box(g, this.materials.metal, [2.4, 3.4, 1.2], [side * 8, 1.7, 2]);
    }
  }

  /* ---------------- upgrade crates ---------------- */

  _buildUpgrades() {
    for (const def of UPGRADES) {
      const group = new THREE.Group();
      const y = this.terrain.getHeightAt(def.x, def.z);
      group.position.set(def.x, y + 0.55, def.z);

      const base = new THREE.Mesh(new THREE.BoxGeometry(1.3, 0.8, 1.3), this.materials.crate);
      base.castShadow = true;
      base.receiveShadow = true;
      group.add(base);

      const lid = new THREE.Mesh(new THREE.BoxGeometry(1.36, 0.14, 1.36), this.materials.crateLid);
      lid.position.y = 0.44;
      group.add(lid);

      // A thin beacon so a crate is visible through the trees.
      const beacon = new THREE.Mesh(
        new THREE.CylinderGeometry(0.06, 0.06, 4.2, 6),
        new THREE.MeshBasicMaterial({ color: 0xf0c568, transparent: true, opacity: 0.32, depthWrite: false }),
      );
      beacon.position.y = 2.5;
      group.add(beacon);

      group.visible = !this.found.has(def.id);
      this.group.add(group);
      this.upgrades.push({ def, group, baseY: y + 0.55 });
    }
  }

  _discover(upgrade) {
    if (this.found.has(upgrade.def.id)) return;
    this.found.add(upgrade.def.id);
    upgrade.group.visible = false;
    this._persist();

    if (upgrade.def.accessory && this.vehicle?.setAccessory) {
      this.vehicle.setAccessory(upgrade.def.accessory, true);
    }
    this._toast(`UPGRADE FOUND — ${upgrade.def.name.toUpperCase()}`);
  }

  _restore() {
    try {
      const stored = JSON.parse(window.localStorage.getItem(UPGRADE_KEY) || '[]');
      if (Array.isArray(stored)) {
        for (const id of stored) if (typeof id === 'string') this.found.add(id);
      }
    } catch {
      /* a blocked or malformed save just starts the map fresh */
    }
  }

  _persist() {
    try {
      window.localStorage.setItem(UPGRADE_KEY, JSON.stringify(Array.from(this.found)));
    } catch {
      /* private mode: upgrades still work for this session */
    }
  }

  /* ---------------- per-frame ---------------- */

  update(camera, dt = 0, vehicle = this.vehicle) {
    this._time += dt;
    const cx = camera.position.x;
    const cz = camera.position.z;

    for (const site of this.sites) {
      site.group.visible = Math.hypot(site.x - cx, site.z - cz) < CULL_DISTANCE;
    }

    for (const upgrade of this.upgrades) {
      if (this.found.has(upgrade.def.id)) continue;
      upgrade.group.rotation.y += dt * 0.7;
      upgrade.group.position.y = upgrade.baseY + Math.sin(this._time * 1.8) * 0.1;
      if (vehicle && Math.hypot(
        vehicle.body.position.x - upgrade.def.x,
        vehicle.body.position.z - upgrade.def.z,
      ) < 9) {
        this._discover(upgrade);
      }
    }

    if (vehicle) {
      this._garageTimer = Math.max(0, this._garageTimer - dt);
      const px = vehicle.body.position.x;
      const pz = vehicle.body.position.z;

      for (const poi of POIS) {
        if (this.noticed.has(poi.id)) continue;
        const reach = (poi.radius || 20) * 0.65;
        if (Math.hypot(px - poi.x, pz - poi.z) < reach) {
          this.noticed.add(poi.id);
          this._toast(poi.name.toUpperCase());
        }
      }

      // The garage is a service point, not just a sign: park on the forecourt
      // and it tops the tank up and clears the chassis flag the camp uses.
      // There is no damage model to reset, so it does not claim a repair.
      const garage = POIS.find((poi) => poi.id === 'garage');
      if (garage && this._garageTimer <= 0
        && Math.hypot(px - garage.x, pz - garage.z) < (garage.radius || 20)) {
        this._garageTimer = 25;
        if (Number.isFinite(vehicle.fuel) && Number.isFinite(vehicle.fuelCapacity)) {
          vehicle.fuel = Math.min(vehicle.fuelCapacity, vehicle.fuel + 25);
        }
        vehicle.chassisDamage = 0;
        this._toast('SMITHVILLE GARAGE — FUEL & SERVICE');
      }
    }
  }

  dispose() {
    this.scene.remove(this.group);
    for (const body of this.bodies) this.world.removeBody(body);
    this.bodies.length = 0;
  }
}
