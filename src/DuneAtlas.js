/* ============================================================================
 * DuneAtlas — the second country: a sand sea, a salt pan and a black rim
 *
 *  Same contract as WorldAtlas, authored directly in world metres (the valley
 *  is authored in a 640 m design space and stretched by WORLD_SCALE; a world
 *  written today does not need that indirection).
 *
 *  Four regions, each a different drive:
 *
 *    THE GREAT ERG      wind-built transverse dunes, 5-11 m of loose sand.
 *                       Low grip, high sinkage: momentum is the whole skill,
 *                       so no face is cut steeper than the sand can hold.
 *    BONE SALT PAN      a dead-flat hardpan — the only place on either map
 *                       where the truck can hold top gear for a kilometre.
 *    BLACK RIM          a stepped basalt escarpment, climbed by switchbacks.
 *    REDWATER OASIS     a shallow lake with a sand shore, ringed by a loop.
 *
 *  The world owns its own landform function and its own (absent) river, so
 *  TerrainSystem grades, paints and classifies it with the same code that
 *  built the valley.
 * ========================================================================== */

export const ID = 'dunes';
export const LABEL = 'Dune Sea';
// A different seed: the noise fields, the forest mask and the prop scatter are
// all different, so this is not the valley with a new palette on it.
export const SEED = 704214;

export const WORLD_SCALE = 3.2;

export const WORLD = {
  size: 640 * WORLD_SCALE,
  half: 320 * WORLD_SCALE,
  waterLevel: 1.1,
};

/* ------------------------------------------------------------------ *
 *  Regions
 * ------------------------------------------------------------------ */

export const REGIONS = [
  {
    id: 'escarpment',
    label: 'Black Rim',
    mood: 'hard morning light',
    bounds: { x: [-1024, 1024], z: [380, 1024] },
    // `ground` drives the surface classifier: sand on the benches, rock on
    // the risers, no snow anywhere.
    ground: { base: 'sand', steepAbove: 0.3, steep: 'rock' },
    palette: {
      ground: 0x6f5041,
      groundAlt: 0x8f6a52,
      accent: 0xd8a03c,
      fog: 0xd9b48c,
      skyTint: 0xffd9a8,
      sunTint: 0xffd2a0,
      ambient: 0x503b4a,
      exposure: 0.95,
      bloom: 0.12,
    },
  },
  {
    id: 'erg',
    label: 'The Great Erg',
    mood: 'high sun',
    bounds: { x: [-1024, 300], z: [-560, 380] },
    ground: { base: 'sand', steepAbove: 0.66, steep: 'rock' },
    palette: {
      ground: 0xf0ca8a,
      groundAlt: 0xfadfa6,
      accent: 0xc9662f,
      fog: 0xf0dcb8,
      skyTint: 0xffeccb,
      sunTint: 0xfff2d6,
      ambient: 0x6b6a72,
      exposure: 1.0,
      bloom: 0.1,
    },
  },
  {
    id: 'saltpan',
    label: 'Bone Salt Pan',
    mood: 'white noon',
    bounds: { x: [300, 1024], z: [-560, 380] },
    // Salt is hard and grippy: the pan is the map's one fast surface.
    ground: { base: 'hardpack', steepAbove: 0.8, steep: 'rock' },
    palette: {
      ground: 0xf3efe4,
      groundAlt: 0xfbf8f0,
      accent: 0x7d8f99,
      fog: 0xeef0f2,
      skyTint: 0xdfeef7,
      sunTint: 0xfffaf0,
      ambient: 0x74808c,
      exposure: 1.05,
      bloom: 0.08,
    },
  },
  {
    id: 'oasis',
    label: 'Redwater Oasis',
    mood: 'late afternoon',
    bounds: { x: [-1024, 1024], z: [-1024, -560] },
    ground: { base: 'sand', steepAbove: 0.6, steep: 'rock' },
    palette: {
      ground: 0xe5cc94,
      groundAlt: 0xf2e2b4,
      accent: 0x2f9fb4,
      fog: 0xdfe9ef,
      skyTint: 0xbfe6f2,
      sunTint: 0xfff6e2,
      ambient: 0x5b6a72,
      exposure: 1.0,
      bloom: 0.11,
    },
  },
];

/** Region containing a world position (first match, else the erg). */
export function regionAt(x, z) {
  for (const region of REGIONS) {
    const [x0, x1] = region.bounds.x;
    const [z0, z1] = region.bounds.z;
    if (x >= x0 && x <= x1 && z >= z0 && z <= z1) return region;
  }
  return REGIONS[1];
}

/* ------------------------------------------------------------------ *
 *  Roads and trails
 * ------------------------------------------------------------------ */

const LAKE = { x: -640, z: -790, radius: 200 };

export const ROADS = [
  {
    id: 'dune-highway',
    name: 'Erg Highway',
    kind: 'road',
    width: 6.5,
    points: [
      [-320, -900], [-300, -780], [-250, -620], [-180, -460], [-100, -300],
      [-30, -140], [20, 20], [30, 140], [20, 280], [10, 400], [70, 540],
      [170, 660], [280, 760], [380, 860],
    ],
  },
  {
    id: 'pan-boulevard',
    name: 'Pan Boulevard',
    kind: 'road',
    width: 5.5,
    points: [
      [30, 140], [220, 120], [420, 80], [640, 30], [860, -30], [1000, -110],
    ],
  },
  {
    id: 'rim-road',
    name: 'Rim Road',
    kind: 'trail',
    width: 3.4,
    points: [
      [10, 400], [130, 460], [260, 500], [380, 560], [470, 650], [520, 760],
    ],
  },
  {
    id: 'lake-loop',
    name: 'Redwater Loop',
    kind: 'trail',
    width: 3.2,
    points: [
      [-640, -575], [-435, -638], [-350, -790], [-435, -942], [-640, -1005],
      [-845, -942], [-930, -790], [-845, -638], [-640, -575],
    ],
  },
  {
    id: 'oasis-spur',
    name: 'Oasis Spur',
    kind: 'trail',
    width: 3.0,
    points: [[-300, -780], [-420, -720], [-560, -600], [-640, -575]],
  },
];

/* ------------------------------------------------------------------ *
 *  Local trails: the two nobody signs
 * ------------------------------------------------------------------ */

const LOCAL_TRAILS = [
  {
    id: 'crest-run',
    width: 3.0,
    points: [
      [-800, 200], [-640, 120], [-460, 180], [-300, 60], [-140, 120],
      [0, 40], [120, 20],
    ],
  },
  {
    id: 'rim-switchbacks',
    width: 2.9,
    points: [
      [-120, 300], [-70, 360], [-10, 390], [-60, 430], [10, 455],
      [-40, 495], [40, 520], [120, 505],
    ],
  },
];

/* ------------------------------------------------------------------ *
 *  Landmarks
 * ------------------------------------------------------------------ */

export const WATCHTOWERS = [
  { id: 'tower-erg', name: 'Great Erg Watch', x: -360, z: 120, region: 'erg' },
  { id: 'tower-pan', name: 'Salt Pan Beacon', x: 640, z: 60, region: 'saltpan' },
  { id: 'tower-rim', name: 'Black Rim Tower', x: 300, z: 540, region: 'escarpment' },
  { id: 'tower-lake', name: 'Redwater Lookout', x: -900, z: -870, region: 'oasis' },
];

export const GAS_STATIONS = [
  { id: 'fuel-erg', name: 'Erg Sidings', x: -60, z: -160, region: 'erg', heading: 0.7 },
  { id: 'fuel-pan', name: 'Pan Crossing Fuel', x: 420, z: 85, region: 'saltpan', heading: -1.4 },
  { id: 'fuel-rim', name: 'Rim Depot', x: 60, z: 430, region: 'escarpment', heading: 2.4 },
  // The oasis loop is 1.5 km from the nearest pump, so a lap plus the spur home
  // was a walk. One station on the lake shore makes the whole south end a round
  // trip on one tank.
  { id: 'fuel-lake', name: 'Redwater Fuel', x: -560, z: -640, region: 'oasis', heading: 1.1 },
];

export const SIGNS = [
  { text: 'ERG HIGHWAY', x: -290, z: -770 },
  { text: 'PAN BOULEVARD', x: 230, z: 118 },
  { text: 'RIM ROAD', x: 40, z: 412 },
  { text: 'REDWATER', x: -520, z: -600 },
  { text: 'LAKE LOOP', x: -830, z: -730 },
  { text: 'WINCH LINE', x: -206, z: 96 },
];

/* ------------------------------------------------------------------ *
 *  Missions
 *
 *  The valley's timber haul (a lumber mill and a broken river bridge) makes no
 *  sense here: there is no timber and no river. The dune sea hauls fuel instead
 *  — drums from the salt-pan dump out to the dead relay mast on the rim road,
 *  which lights when the second load arrives.
 * ------------------------------------------------------------------ */

export const MISSIONS = {
  haul: {
    id: 'fuel',
    label: 'FUEL',
    pickupLabel: 'DEPOT',
    pickupName: 'Pan Fuel Dump',
    pickupRadius: 12,
    dropLabel: 'RELAY',
    dropName: 'Black Rim Relay',
    dropRadius: 13,
    sites: {
      // On the pan boulevard and on the rim road: both are graded lines, so the
      // zones sit on ground the truck can actually stop on.
      pickup: { x: 700, z: 22 },
      drop: { x: 320, z: 532 },
    },
    loadToast: 'LOADED 1 FUEL DRUM',
    convoyToast: (n) => `LOADED ${n} FUEL DRUMS — CONVOY RUN`,
    deliverToast: (d) => `DELIVERED ${d}/2 — ONE MORE LOAD`,
    completeToast: 'RELAY LIT — RIM MAST BURNS',
  },
};

/* ------------------------------------------------------------------ *
 *  Winch line
 *
 *  A loose line of posts across the open erg. Every crest on the crossing has
 *  something to hook on, so a truck that digs in on a face has a way out that
 *  is not the reset key. Authored in world metres like the rest of this atlas.
 * ------------------------------------------------------------------ */

export const WINCH_LINE = [
  { x: -720, z: -120 },
  { x: -640, z: -40 },
  { x: -560, z: 40 },
  { x: -480, z: -20 },
  { x: -400, z: 60 },
  { x: -320, z: -10 },
  { x: -240, z: 80 },
];

/* ------------------------------------------------------------------ *
 *  The landform
 *
 *  Deterministic in metres: every mask is a smoothstep over the region
 *  bounds, so the dunefield, the pan and the rim meet in blends rather than
 *  in seams a truck can fall through.
 * ------------------------------------------------------------------ */

function dunesLandform(ctx, x, z) {
  const { noiseA, noiseB, noiseC, noiseD, fbm, smoothstep, lerp, WORLD_SCALE } = ctx;
  const X = x / WORLD_SCALE;
  const Z = z / WORLD_SCALE;

  // The desert floor: broad, soft, and always a few metres above the water.
  let h = 6.6 + fbm(noiseA, X * 0.0052, Z * 0.0052, 4) * 2.6;

  /* ---- the erg: wind-built transverse dunes ---- */
  const duneMask = smoothstep(-560, -380, z)
    * (1 - smoothstep(200, 340, x))
    * (1 - smoothstep(260, 380, z));
  if (duneMask > 0) {
    // The warp bends the crest lines, so the field reads as sand ridges
    // instead of a striped carpet. It is deliberately gentle: at 1.6 and a
    // 0.006 frequency the folds doubled the local phase gradient and cut
    // 59 % faces (30 degrees) — steeper than sand's 24.7 degree friction angle,
    // so every dune was a wall the truck could only dig into.
    const warp = fbm(noiseC, X * 0.003 + 4, Z * 0.003 - 9, 3) * 0.35;
    // 72 design m between crests is 230 world m along the wind gradient. The
    // spacing and the crest height below are both set by one measured fact:
    // a sunk tyre loses 22 % of its grip, and the drivetrain spins up and
    // upshifts on anything much past 20 %. The field tops out at 21 %.
    const phase = (X * 0.62 + Z * 0.78) / 72 + warp;
    // 1.9 rather than 2.4 rounds the brink instead of sharpening it.
    const ridge = Math.pow(0.5 + 0.5 * Math.sin(phase * Math.PI * 2), 1.9);
    const grain = 0.55 + 0.45 * (0.5 + 0.5 * fbm(noiseB, X * 0.028 + 7, Z * 0.028 - 4, 2));
    const dunes = ridge * (5.2 + 5.8 * grain) + fbm(noiseB, X * 0.02, Z * 0.02, 2) * 0.8;
    h += Math.max(0, dunes) * duneMask;
  }

  /* ---- the salt pan: flat, white, cracked ---- */
  const panMask = smoothstep(280, 400, x)
    * smoothstep(-560, -400, z)
    * (1 - smoothstep(240, 360, z));
  if (panMask > 0) {
    const pan = 2.8 + fbm(noiseD, X * 0.02 + 3, Z * 0.02 - 5, 3) * 0.45;
    h = lerp(h, pan, panMask);
  }

  /* ---- the black rim: stepped benches, blended over the north ---- */
  const north = smoothstep(300, 560, z);
  if (north > 0) {
    // A rim the driver can see coming: 12 m at the foot, ~46 m at the top,
    // which is a six percent road and a wall of benches beside it.
    const rim = 12 + smoothstep(380, 760, z) * 34;
    const field = rim + fbm(noiseB, X * 0.006 + 2, Z * 0.006 - 6, 3) * 5;
    const step = 7;
    const base = Math.floor(field / step) * step;
    const frac = (field - base) / step;
    const benches = base + smoothstep(0.58, 0.97, frac) * step;
    h = lerp(h, Math.max(h, benches), north);
  }

  /* ---- the oasis: one shallow lake, ringed by sand ---- */
  const lakeDistance = Math.hypot(x - LAKE.x, z - LAKE.z) / LAKE.radius;
  h -= (1 - smoothstep(0.28, 1.05, lakeDistance)) * 11;

  /* ---- the sea past the southern edge ---- */
  const sea = smoothstep(-950, -1024, z);
  if (sea > 0) h = lerp(h, -5.5 + fbm(noiseC, X * 0.01, Z * 0.01, 2), sea);

  return h;
}

/* No river: the water on this map is the lake, and the sea past the edge. A
 * far-away river line keeps every river-aware system (fords, the bank trail,
 * the biome sand band) switched off without a special case in the terrain. */
const NO_RIVER = 1e6;

export const WORLD_DEF = {
  baseHeight: dunesLandform,
  riverZ: () => NO_RIVER,
  riverHalfWidthAt: () => 0,
  bogCentre: () => ({ x: NO_RIVER, z: NO_RIVER }),
  localTrails: LOCAL_TRAILS,
  unmarked: new Set(['crest-run', 'rim-switchbacks']),
  bankTrail: false,
  // The roads through the erg are graded lines over ten-metre dunes. With the
  // valley's 5 m shoulder every cut became a slot canyon — measured 6 m walls
  // beside a 6.5 m carriageway, and a 76 % grade at the shoulder — so this
  // world asks for a longer ramp (`width × 1.6 + 14`, flat over the inner
  // half) and caps how deep a track may cut.
  corridorPad: 14,
  corridorScale: 1.6,
  corridorCore: 0.5,
  maxCut: 2.4,
  // A sand sea has no buttes in the middle of it. Rock is kept out of the erg so
  // an open-dune face is never obstructed by a 16 m box collider, and so the
  // winch line crosses sand instead of talus.
  mesaFreeRegions: ['erg'],
  // No river means no ford gatehouse to ruin.
  riverGate: false,
  anchors: WINCH_LINE,
  missions: MISSIONS,
  // A softer, lower-drag sand than the valley's. Measured on this map: at the
  // valley's 0.46 grip and 380 drag the truck could not hold a 17 % cross-slope
  // in fifth and could not restart on a 23 % face at any pressure. This override
  // is scoped to this world; `BIOMES.sand` keeps the valley's original numbers.
  surfaces: {
    sand: {
      friction: 0.58,
      grip: 0.58,
      viscosity: 200,
      viscousDrag: 200,
      rollResistance: 0.045,
    },
  },
  // Sparse scrub instead of a forest: a dune sea with nine thousand firs in
  // it would be the valley wearing sand.
  trees: 900,
  sandTrees: 0.16,
  spawn: { trail: 'dune-highway', at: 8 },
  lake: LAKE,
};
