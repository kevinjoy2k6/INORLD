/* ============================================================================
 * MichiganAtlas — the third world: Black River, Michigan
 *
 *  An original, approximate low-poly interpretation of SnowRunner's first
 *  region, authored in world metres like the dune sea. Nothing here is ripped
 *  from the game; the shapes and names are a reconstruction of its geography:
 *
 *    SMITHVILLE        the town and garage south of the river: storage yard,
 *                      trailer store and the start of every haul.
 *    BLACK RIVER FARM  flat, muddy farmland in the south-west, with the barn,
 *                      silo and a trail out past the old bridge.
 *    LUMBER COUNTRY    wooded hills in the north-west, the mill that loads the
 *                      planks and a haul road back down to the river.
 *    NORTHWOODS        higher forest north of the river, crossed by two trails
 *                      and watched from a fire tower.
 *    DAM COUNTRY       the industrial east: factory, warehouse and the concrete
 *                      Smithville Dam crossing, on a raised bench.
 *
 *  The river is the spine of the map. Three crossings are permanent (Mountain,
 *  Wooden and the dam); the Old Bridge is a gap until two plank loads are
 *  delivered, which is this world's haul. `WORLD_DEF.fordFloorAt` raises the
 *  graded approach of each permanent crossing to its deck so a trail crosses
 *  the water on the bridge instead of fording it.
 * ========================================================================== */

export const ID = 'michigan';
export const LABEL = 'Black River, Michigan';
export const SEED = 219845;

export const WORLD_SCALE = 3.2;

export const WORLD = {
  size: 640 * WORLD_SCALE,
  half: 320 * WORLD_SCALE,
  waterLevel: 1.1,
};

/* ------------------------------------------------------------------ *
 *  The river
 *
 *  One meander with a slow bend and a shorter wobble, so the channel is
 *  legible from a ridge but never straight. Authored in world metres.
 * ------------------------------------------------------------------ */

export function riverZ(x) {
  return -10 + 62 * Math.sin(x * 0.00125 + 0.6) + 20 * Math.sin(x * 0.0037 - 0.4);
}

export function riverHalfWidthAt(x) {
  return 26 + 7 * (0.5 + 0.5 * Math.sin(x * 0.0021 + 1.3));
}

/** Yaw whose local +z points across the river (north), perpendicular to flow. */
function riverCrossingYaw(x) {
  const slope = (riverZ(x + 2) - riverZ(x - 2)) / 4;
  return Math.atan2(-slope, 1);
}

/* ------------------------------------------------------------------ *
 *  Permanent crossings
 *
 *  `deck` is the absolute grade the approach is pinned to; the corridor and
 *  the bridge deck both sit on it, so there is no step at either abutment.
 * ------------------------------------------------------------------ */

export const BRIDGES = [
  {
    id: 'mountain-bridge',
    name: 'Mountain Bridge',
    x: -300,
    z: riverZ(-300),
    yaw: riverCrossingYaw(-300),
    length: 76,
    width: 5.4,
    deck: 5.6,
    style: 'steel',
    road: 'mountain-road',
  },
  {
    id: 'wooden-bridge',
    name: 'Wooden Bridge',
    x: 60,
    z: riverZ(60),
    yaw: riverCrossingYaw(60),
    length: 70,
    width: 5.0,
    deck: 5.8,
    style: 'timber',
    road: 'wooden-road',
  },
  {
    id: 'smithville-dam',
    name: 'Smithville Dam',
    x: 620,
    z: riverZ(620),
    yaw: riverCrossingYaw(620),
    length: 96,
    width: 7.0,
    deck: 8.6,
    style: 'dam',
    road: 'dam-road',
  },
];

/* ------------------------------------------------------------------ *
 *  Regions
 * ------------------------------------------------------------------ */

export const REGIONS = [
  {
    id: 'dam',
    label: 'Dam Country',
    mood: 'grey morning',
    bounds: { x: [440, 1024], z: [-40, 420] },
    ground: { base: 'hardpack', steepAbove: 0.78, steep: 'rock' },
    palette: {
      ground: 0x7c837a,
      groundAlt: 0x939a8e,
      dirt: 0x9a9689,
      accent: 0xd9a94e,
      fog: 0xc4cec8,
      skyTint: 0xcfe4f0,
      sunTint: 0xfff2dc,
      ambient: 0x5d6460,
      exposure: 1.0,
      bloom: 0.1,
    },
  },
  {
    id: 'industry',
    label: 'Riverside Works',
    mood: 'flat overcast',
    bounds: { x: [200, 1024], z: [-420, 140] },
    ground: { base: 'hardpack', steepAbove: 0.72, steep: 'rock' },
    palette: {
      ground: 0x6f7368,
      groundAlt: 0x8a8d7e,
      dirt: 0x8f897a,
      accent: 0xd9a94e,
      fog: 0xc6cec7,
      skyTint: 0xcfe4f0,
      sunTint: 0xfff2dc,
      ambient: 0x5a6158,
      exposure: 1.0,
      bloom: 0.1,
    },
  },
  {
    id: 'smithville',
    label: 'Smithville',
    mood: 'soft morning',
    bounds: { x: [-240, 220], z: [-400, 130] },
    ground: { base: 'hardpack', steepAbove: 0.7, steep: 'rock' },
    palette: {
      ground: 0x7d7c62,
      groundAlt: 0x959472,
      dirt: 0x9c8a68,
      accent: 0xe0b45c,
      fog: 0xcbd2c2,
      skyTint: 0xcfe4f0,
      sunTint: 0xfff1d6,
      ambient: 0x5c6354,
      exposure: 1.02,
      bloom: 0.1,
    },
  },
  {
    id: 'lumber',
    label: 'Lumber Country',
    mood: 'gold afternoon',
    bounds: { x: [-1024, -240], z: [0, 1024] },
    ground: { base: 'hardpack', steepAbove: 0.64, steep: 'rock' },
    palette: {
      ground: 0x44583c,
      groundAlt: 0x5c6c46,
      dirt: 0x8b7452,
      accent: 0xd9a94e,
      fog: 0xc3ccb9,
      skyTint: 0xcfe3ee,
      sunTint: 0xffe8bd,
      ambient: 0x4c5747,
      exposure: 0.98,
      bloom: 0.11,
    },
  },
  {
    id: 'northwoods',
    label: 'Northwoods',
    mood: 'long light',
    bounds: { x: [-240, 440], z: [130, 1024] },
    ground: { base: 'hardpack', steepAbove: 0.62, steep: 'rock' },
    palette: {
      ground: 0x4b5f40,
      groundAlt: 0x62724c,
      dirt: 0x8e7854,
      accent: 0xd9a94e,
      fog: 0xc3ccb9,
      skyTint: 0xcfe3ee,
      sunTint: 0xffecc8,
      ambient: 0x4d584a,
      exposure: 0.98,
      bloom: 0.11,
    },
  },
  {
    id: 'farmland',
    label: 'Black River Farm',
    mood: 'hazy morning',
    bounds: { x: [-1024, -240], z: [-1024, 0] },
    ground: { base: 'hardpack', steepAbove: 0.7, steep: 'rock' },
    palette: {
      ground: 0x6c7a44,
      groundAlt: 0x879156,
      dirt: 0x9c8760,
      accent: 0xe0b45c,
      fog: 0xcbd2c2,
      skyTint: 0xcfe4f0,
      sunTint: 0xfff1d6,
      ambient: 0x5c6354,
      exposure: 1.02,
      bloom: 0.1,
    },
  },
];

export function regionAt(x, z) {
  for (const region of REGIONS) {
    const [x0, x1] = region.bounds.x;
    const [z0, z1] = region.bounds.z;
    if (x >= x0 && x <= x1 && z >= z0 && z <= z1) return region;
  }
  return REGIONS[REGIONS.length - 1];
}

/* ------------------------------------------------------------------ *
 *  Roads
 * ------------------------------------------------------------------ */

export const ROADS = [
  {
    id: 'smithville-main',
    name: 'Smithville Road',
    kind: 'road',
    width: 7.0,
    points: [
      [-900, -180], [-780, -175], [-660, -166], [-560, -160], [-470, -168],
      [-380, -160], [-300, -150], [-260, -185], [-190, -205], [-120, -210],
      [-60, -218], [-10, -230], [40, -232], [110, -222], [180, -205],
      [240, -185], [300, -170], [360, -160], [420, -155], [480, -158],
      [520, -150],
    ],
  },
  {
    id: 'farm-road',
    name: 'Farm Road',
    kind: 'road',
    width: 5.4,
    points: [
      [-560, -160], [-575, -130], [-600, -96], [-615, -70], [-620, -56],
    ],
  },
  {
    id: 'mountain-road',
    name: 'Mountain Road',
    kind: 'road',
    width: 6.2,
    points: [
      [-300, -150], [-300, -110], [-300, -70], [-300, -40], [-300, -16],
      [-300, 20], [-300, 60], [-300, 110], [-300, 160], [-300, 220],
      [-300, 280],
    ],
  },
  {
    id: 'wooden-road',
    name: 'Wooden Bridge Road',
    kind: 'road',
    width: 5.8,
    points: [
      [190, -200], [150, -140], [110, -90], [80, -40], [60, -11], [60, 25],
      [60, 61], [75, 110], [110, 160], [160, 210], [220, 260],
    ],
  },
  {
    id: 'dam-road',
    name: 'Dam Road',
    kind: 'road',
    width: 6.0,
    points: [
      [520, -150], [560, -110], [590, -50], [610, 10], [620, 25], [620, 70],
      [620, 115], [640, 160], [680, 210], [740, 250],
    ],
  },
  {
    id: 'lumber-haul',
    name: 'Lumber Haul',
    kind: 'trail',
    width: 3.6,
    points: [
      [-300, 220], [-400, 250], [-520, 270], [-640, 250], [-740, 210],
      [-800, 150], [-780, 90], [-710, 50], [-640, 10], [-615, -20],
    ],
  },
  {
    id: 'north-forest',
    name: 'North Forest Trail',
    kind: 'trail',
    width: 3.2,
    points: [
      [-300, 280], [-220, 330], [-120, 390], [-20, 420], [80, 400],
      [160, 350], [200, 300], [220, 260],
    ],
  },
  {
    id: 'farm-loop',
    name: 'Farm Loop',
    kind: 'trail',
    width: 3.2,
    points: [
      [-900, -180], [-870, -270], [-760, -330], [-620, -330], [-500, -290],
      [-430, -250], [-430, -210], [-470, -180], [-560, -160],
    ],
  },
];

/* ------------------------------------------------------------------ *
 *  Local trails: two lines nobody signs
 * ------------------------------------------------------------------ */

const LOCAL_TRAILS = [
  {
    id: 'dam-service',
    width: 3.0,
    points: [
      [620, 115], [680, 120], [740, 100], [800, 60], [850, 10], [860, -50],
    ],
  },
  {
    id: 'north-cut',
    width: 2.9,
    points: [
      [220, 260], [300, 300], [360, 380], [380, 470], [420, 540],
    ],
  },
];

/* ------------------------------------------------------------------ *
 *  Points of interest
 *
 *  The HUD, the trail atlas and the field all read this one list. `kind`
 *  selects the building group MichiganField stands there.
 * ------------------------------------------------------------------ */

export const POIS = [
  { id: 'garage', name: 'Smithville Garage', x: -40, z: -250, kind: 'garage', radius: 22, yaw: 0.1 },
  { id: 'town-storage', name: 'Town Storage', x: 40, z: -238, kind: 'warehouse', radius: 18, yaw: -0.15 },
  { id: 'trailer-store', name: 'Trailer Store', x: -132, z: -212, kind: 'store', radius: 15, yaw: 0.35 },
  { id: 'farm', name: 'Black River Farm', x: -430, z: -205, kind: 'farm', radius: 26, yaw: 0.2 },
  { id: 'lumber-mill', name: 'Lumber Mill', x: -300, z: 220, kind: 'mill', radius: 24, yaw: -0.1 },
  { id: 'warehouse', name: 'Riverside Warehouse', x: 250, z: -196, kind: 'warehouse', radius: 20, yaw: 0.5 },
  { id: 'factory', name: 'Old Factory', x: 470, z: -186, kind: 'factory', radius: 24, yaw: -0.25 },
  { id: 'dam', name: 'Smithville Dam', x: 720, z: 150, kind: 'dam', radius: 26, yaw: 0.4 },
  { id: 'mountain-bridge', name: 'Mountain Bridge', x: -300, z: -16, kind: 'bridge', radius: 20 },
  { id: 'wooden-bridge', name: 'Wooden Bridge', x: 60, z: 25, kind: 'bridge', radius: 20 },
  { id: 'old-bridge', name: 'Old Bridge', x: -620, z: -56, kind: 'bridge', radius: 18 },
];

export const WATCHTOWERS = [
  { id: 'tower-farm', name: 'South Ridge Lookout', x: -760, z: -300, region: 'farmland' },
  { id: 'tower-lumber', name: 'Lumber Camp Tower', x: -650, z: 200, region: 'lumber' },
  { id: 'tower-north', name: 'Northwoods Tower', x: 120, z: 420, region: 'northwoods' },
  { id: 'tower-dam', name: 'Dam Watch', x: 800, z: 120, region: 'dam' },
];

export const GAS_STATIONS = [
  { id: 'fuel-garage', name: 'Smithville Garage', x: -40, z: -232, region: 'smithville', heading: 0.1 },
  { id: 'fuel-farm', name: 'Farm Fuel', x: -405, z: -180, region: 'farmland', heading: 1.2 },
  { id: 'fuel-north', name: 'Northwoods Fuel', x: 210, z: 255, region: 'northwoods', heading: -0.6 },
  { id: 'fuel-dam', name: 'Dam Depot', x: 745, z: 252, region: 'dam', heading: 2.2 },
];

export const SIGNS = [
  { text: 'SMITHVILLE', x: -60, z: -240 },
  { text: 'MOUNTAIN BRIDGE', x: -294, z: -120 },
  { text: 'OLD BRIDGE', x: -612, z: -80 },
  { text: 'LUMBER MILL', x: -292, z: 190 },
  { text: 'WOODEN BRIDGE', x: 66, z: -50 },
  { text: 'SMITHVILLE DAM', x: 628, z: 30 },
  { text: 'RIVERSIDE WORKS', x: 300, z: -166 },
  { text: 'NORTH FOREST', x: -180, z: 322 },
];

/* ------------------------------------------------------------------ *
 *  Discoverable upgrades
 *
 *  Each crate is a physical object on the ground; driving within reach
 *  records it, fits its accessory where it has one, and saves it for the
 *  next load. No engine or suspension numbers are touched here: vehicle
 *  physics stays the measured tune in OffroadVehicle.
 * ------------------------------------------------------------------ */

export const UPGRADES = [
  { id: 'si6v-engine', name: 'Si-6V/2100T', x: -300, z: 300, blurb: '300 hp diesel in the mill yard' },
  { id: 'aat8v-engine', name: 'AAT-8V 5.2 Custom', x: 470, z: -220, blurb: 'Big-block V8 behind the factory' },
  { id: 'raised-suspension', name: 'Raised Suspension', x: 760, z: 200, blurb: 'Long-travel springs at the dam' },
  { id: 'engageable-awd', name: 'Engageable AWD', x: -780, z: 130, blurb: 'Transfer-case kit on the haul road' },
  { id: 'snorkel', name: 'Snorkel', x: 100, z: 380, accessory: 'snorkel', blurb: 'Raised intake at the north tower' },
  { id: 'roof-rack', name: 'Roof Rack', x: -430, z: -235, accessory: 'roofRack', blurb: 'Rack and jerry cans at the farm' },
];

/* ------------------------------------------------------------------ *
 *  The haul: two plank loads rebuild the Old Bridge
 * ------------------------------------------------------------------ */

export const MISSIONS = {
  haul: {
    id: 'planks',
    label: 'PLANKS',
    pickupLabel: 'MILL',
    pickupName: 'Lumber Mill',
    pickupRadius: 13,
    dropLabel: 'OLD BRIDGE',
    dropName: 'Old Bridge',
    dropRadius: 18,
    structure: 'bridge',
    // The span starts at the south abutment (the drop zone) and runs 84 m
    // north, far enough to reach the far bank at this river width.
          span: { length: 96, width: 4.8, deckLift: 0.5 },
    sites: {
      pickup: { x: -300, z: 220 },
      drop: { x: -620, z: -56 },
      yaw: 0,
    },
    loadToast: 'LOADED 1 PLANK LOAD',
    convoyToast: (n) => `LOADED ${n} PLANK LOADS — CONVOY RUN`,
    deliverToast: (d) => `DELIVERED ${d}/2 — ONE MORE PLANK LOAD`,
    completeToast: 'OLD BRIDGE REBUILT — CROSSING OPEN',
  },
};

/* ------------------------------------------------------------------ *
 *  Winch line: the old power poles down the mountain road
 * ------------------------------------------------------------------ */

export const POWER_LINE = [
  { x: -340, z: -120 },
  { x: -340, z: -30 },
  { x: -340, z: 60 },
  { x: -340, z: 150 },
  { x: -340, z: 240 },
  { x: -190, z: 300 },
  { x: -60, z: 360 },
];

/* ------------------------------------------------------------------ *
 *  The landform
 * ------------------------------------------------------------------ */

function michiganLandform(ctx, x, z) {
  const { noiseA, noiseB, noiseC, noiseD, fbm, smoothstep, lerp, WORLD_SCALE } = ctx;
  const X = x / WORLD_SCALE;
  const Z = z / WORLD_SCALE;

  // Rolling ground a few metres above the water, never a plain.
  let h = 5.2
    + fbm(noiseA, X * 0.0062, Z * 0.0062, 4) * 1.7
    + fbm(noiseC, X * 0.019 + 5, Z * 0.019 - 3, 2) * 0.45;

  // South-west farmland: flat enough to read as fields, still drained.
  const farm = (1 - smoothstep(-260, -60, z)) * (1 - smoothstep(-300, -80, x));
  h = lerp(h, 4.5 + fbm(noiseB, X * 0.011, Z * 0.011, 3) * 0.7, farm * 0.72);

  // The north is forested hill country, rising toward the map edge.
  const north = smoothstep(150, 520, z);
  h += north * (5.5 + (0.5 + 0.5 * fbm(noiseB, X * 0.007 + 3, Z * 0.007 - 8, 3)) * 7.5);

  // The dam sits on a raised bench in the east.
  const east = smoothstep(360, 760, x) * smoothstep(-120, 140, z);
  h += east * (3.5 + fbm(noiseC, X * 0.009 - 4, Z * 0.009 + 6, 3) * 3.0);

  // Lumber hills climb away to the west.
  const west = smoothstep(-300, -760, x) * smoothstep(-40, 160, z);
  h += west * (4 + (0.5 + 0.5 * fbm(noiseD, X * 0.01, Z * 0.01, 2)) * 5);

  // A shallow river valley: the banks are flattened toward 4.35 m so every
  // permanent crossing can hold one deck height without a step.
  const valley = 1 - smoothstep(26, 150, Math.abs(z - riverZ(x)));
  h = lerp(h, 4.35, valley * 0.82);

  return h;
}

/* ------------------------------------------------------------------ *
 *  Crossings as a terrain constraint
 * ------------------------------------------------------------------ */

function crossingFloorAt(x, z) {
  for (const bridge of BRIDGES) {
    const dx = x - bridge.x;
    const dz = z - bridge.z;
    const along = dx * Math.sin(bridge.yaw) + dz * Math.cos(bridge.yaw);
    const across = dx * Math.cos(bridge.yaw) - dz * Math.sin(bridge.yaw);
    if (Math.abs(along) <= bridge.length * 0.5 && Math.abs(across) <= 10) {
      return bridge.deck;
    }
  }
  return undefined;
}

/* ------------------------------------------------------------------ *
 *  Clearings and wet ground
 * ------------------------------------------------------------------ */

const CLEARINGS = [
  { x: -40, z: -250, r: 46 },
  { x: 40, z: -238, r: 30 },
  { x: -132, z: -212, r: 24 },
  { x: -430, z: -205, r: 44 },
  { x: -300, z: 220, r: 42 },
  { x: 250, z: -196, r: 34 },
  { x: 470, z: -186, r: 42 },
  { x: 720, z: 172, r: 46 },
];

const SURFACE_ZONES = [
  // The farm's low fields stay wet after rain; the haul road's low spot is a
  // known mud hole, which is why a winch line runs past it.
  { x: -450, z: -250, r: 58, surface: 'mud' },
  { x: -700, z: 90, r: 40, surface: 'mud' },
  { x: 880, z: -20, r: 34, surface: 'sand' },
];

export const WORLD_DEF = {
  baseHeight: michiganLandform,
  riverZ,
  riverHalfWidthAt,
  bogCentre: () => ({ x: -450, z: -250 }),
  localTrails: LOCAL_TRAILS,
  unmarked: new Set(['dam-service', 'north-cut']),
  bankTrail: false,
  clearings: CLEARINGS,
  surfaceZones: SURFACE_ZONES,
  fordFloorAt: crossingFloorAt,
  // A world of roads and farm tracks has a narrower shoulder than a dune sea.
  corridorPad: 7,
  corridorScale: 1.2,
  maxCut: 5,
  // Timber lookouts stand in for the stone keeps, and there are no castles in
  // Michigan to ruin.
  towerStyle: 'timber',
  ruins: false,
  riverGate: false,
  anchors: POWER_LINE,
  missions: MISSIONS,
  trees: 7600,
  // Resampled waypoint 28 is the town straight, right outside the garage.
  spawn: { trail: 'smithville-main', at: 28 },
};

/* ------------------------------------------------------------------ *
 *  Party trick: the crossing a trail should use, for tests and the field
 * ------------------------------------------------------------------ */

export function crossingAt(x, z) {
  for (const bridge of BRIDGES) {
    if (Math.hypot(bridge.x - x, bridge.z - z) < bridge.length * 0.6) return bridge;
  }
  return null;
}
