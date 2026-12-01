/* ============================================================================
 * TrailAtlas — a heading-up, low-poly map of the actual terrain grids
 *
 * Every ground mark is a cached triangle built from the finished heightfield,
 * biome, slope and water arrays. No contours, marching squares, raster map or
 * per-frame terrain sampling. The HUD calls draw() on its existing 12.5 Hz tick.
 * ========================================================================== */

import { ROADS, WATCHTOWERS, GAS_STATIONS, POIS, UPGRADES, regionAt } from './Atlas.js';

// Two frames, one set of cached facets: the near view answers "what is under
// the wheels", the far view answers "which way do I plan" in a 2 km valley.
// The facets are Path2Ds in world metres, so switching is a scale constant.
const RANGES = [200, 600];
const BAR_METRES = [10, 25, 50, 100, 200, 500];
const STEP = 4; // 4 × 4.923 m terrain cells: broad, legible map facets.
const INSET = 7;
const CREAM = '#f4efe6';
const AMBER = '#f2be5c';
const INK = 'rgba(9, 11, 12, 0.82)';

const BASE_COLOURS = {
  meadow: 0xc7a45a,
  canyon: 0x89959a,
  alpine: 0xa6b2a7,
  coast: 0xddc58e,
  // The dune sea's own grounds, so its atlas is sand and salt rather than a
  // missing palette.
  erg: 0xd9b978,
  saltpan: 0xe8e3d6,
  escarpment: 0x7a5a49,
  oasis: 0xd3bd88,
  // Black River's grounds.
  smithville: 0x8a8168,
  farmland: 0x8f9a5f,
  lumber: 0x546b45,
  northwoods: 0x5b6f4a,
  industry: 0x7a776c,
  dam: 0x8d928d,
  trail: 0xc9ad79,
  mud: 0x707158,
  rock: 0x78878f,
  snow: 0xdde6e8,
  sand: 0xd5ba7e,
  shallow: 0x62bcc0,
  water: 0x3b9da9,
  deep: 0x257786,
};

function colour(hex, factor) {
  const channel = (shift) => Math.max(0, Math.min(255, Math.round(((hex >> shift) & 255) * factor)));
  return `#${((channel(16) << 16) | (channel(8) << 8) | channel(0)).toString(16).padStart(6, '0')}`;
}

// Five tone stops per ground colour. The spread is deliberately wide (0.66 to
// 1.40) because a tone step is what carries relief: at the old 0.08 spacing a
// shaded slope moved the colour by well under a tenth and the map read flat.
const PALETTES = {};
for (const [key, hex] of Object.entries(BASE_COLOURS)) {
  PALETTES[key] = [0.66, 0.83, 1, 1.19, 1.4].map((factor) => colour(hex, factor));
}

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

/* A fixed north-west key light, roughly 50° above the horizon. Every facet is
 * shaded against it once at build time, so slopes and valleys read as relief
 * without a second per-tick pass over the grid. */
const LIGHT = { x: -0.5, y: 0.78, z: -0.38 };

export class TrailAtlas {
  constructor({ terrain, canvas }) {
    this.terrain = terrain;
    this.canvas = canvas;
    this.ctx = canvas ? canvas.getContext('2d') : null;
    this.ready = false;
    this.buildMs = 0;
    this.lastDrawMs = 0;
    this.facets = 0;
    this.pathCount = 0;
    this.rangeM = RANGES[0];
    this.step = STEP;
    this._size = { w: 0, h: 0, cssW: 0 };
    this._paths = null;
    this.nearestPlace = null;
    // Static place list, so a tick allocates nothing.
    this._places = [
      ...WATCHTOWERS.map((tower) => ({ ...tower, kind: 'tower' })),
      ...GAS_STATIONS.map((stop) => ({ ...stop, kind: 'fuel' })),
      ...POIS.map((poi) => ({ ...poi, kind: 'poi' })),
      ...UPGRADES.map((upgrade) => ({ ...upgrade, kind: 'upgrade' })),
    ];
  }

  /* A two-stop cycle rather than a continuous zoom: one key has to be enough
   * on a keyboard that is already crowded, and two frames cover the whole job. */
  cycleRange() {
    const index = RANGES.indexOf(this.rangeM);
    this.rangeM = RANGES[(index + 1) % RANGES.length];
    return this.rangeM;
  }

  _build() {
    const terrain = this.terrain;
    if (!terrain?.heights || !terrain.waterGrid || !terrain.biomeGrid || !terrain.slopeGrid) return false;
    const t0 = performance.now();
    const verts = terrain.segments + 1;
    const cells = Math.floor(terrain.segments / STEP);
    const half = terrain.halfSize;
    const buckets = new Map();

    const addTriangle = (points, indices) => {
      let h = 0;
      let slope = 0;
      let water = 0;
      for (const index of indices) {
        h += terrain.heights[index];
        slope += terrain.slopeGrid[index];
        water += terrain.waterGrid[index];
      }
      h /= 3;
      slope /= 3;
      water /= 3;

      // Facet normal from the three corner heights, forced upward, then
      // compared with the key light. Flat ground gives shade 0.
      const h0 = terrain.heights[indices[0]];
      const h1 = terrain.heights[indices[1]];
      const h2 = terrain.heights[indices[2]];
      const v1x = points[1][0] - points[0][0];
      const v1y = h1 - h0;
      const v1z = points[1][1] - points[0][1];
      const v2x = points[2][0] - points[0][0];
      const v2y = h2 - h0;
      const v2z = points[2][1] - points[0][1];
      let nx = v1y * v2z - v1z * v2y;
      let ny = v1z * v2x - v1x * v2z;
      let nz = v1x * v2y - v1y * v2x;
      if (ny < 0) {
        nx = -nx;
        ny = -ny;
        nz = -nz;
      }
      const nlen = Math.hypot(nx, ny, nz);
      const lambert = nlen > 1e-6
        ? (nx * LIGHT.x + ny * LIGHT.y + nz * LIGHT.z) / nlen
        : LIGHT.y;
      const shade = clamp((lambert - LIGHT.y) / 0.42, -1, 1);

      let base;
      let tone;
      if (water > 0.025) {
        base = water < 0.22 ? 'shallow' : water < 0.65 ? 'water' : 'deep';
        tone = 2;
      } else {
        const key = ['trail', 'hardpack', 'mud', 'sand', 'snow', 'rock', 'water'][terrain.biomeGrid[indices[0]]];
        const cx = (points[0][0] + points[1][0] + points[2][0]) / 3;
        const cz = (points[0][1] + points[1][1] + points[2][1]) / 3;
        const region = regionAt(cx, cz).id;
        if (key === 'trail') base = 'trail';
        else if (key === 'mud') base = 'mud';
        else if (key === 'snow' && slope <= 0.48) base = 'snow';
        else if (key === 'rock' || key === 'snow' || slope > 0.75) base = 'rock';
        else if (key === 'sand') base = region === 'coast' ? 'coast' : 'sand';
        else base = region;
        // No per-triangle jitter: shading already separates neighbours, and a
        // checkerboard dither turns into visible corduroy on flat ground.
        tone = clamp(
          Math.round(2 + (h - 12) / 24 - slope * 0.7 + shade * 1.6),
          0,
          4,
        );
      }

      const bucketKey = `${base}:${tone}`;
      let path = buckets.get(bucketKey);
      if (!path) {
        path = new Path2D();
        buckets.set(bucketKey, path);
      }
      path.moveTo(points[0][0], points[0][1]);
      path.lineTo(points[1][0], points[1][1]);
      path.lineTo(points[2][0], points[2][1]);
      path.closePath();
      this.facets += 1;
    };

    for (let i = 0; i < cells; i += 1) {
      const gi = i * STEP;
      const ni = (i + 1) * STEP;
      const x0 = -half + gi * terrain.elementSize;
      const x1 = -half + ni * terrain.elementSize;
      for (let j = 0; j < cells; j += 1) {
        const gj = j * STEP;
        const nj = (j + 1) * STEP;
        const z0 = -half + gj * terrain.elementSize;
        const z1 = -half + nj * terrain.elementSize;
        const a = gi * verts + gj;
        const b = ni * verts + gj;
        const c = ni * verts + nj;
        const d = gi * verts + nj;
        addTriangle([[x0, z0], [x0, z1], [x1, z0]], [a, d, b]);
        addTriangle([[x1, z0], [x0, z1], [x1, z1]], [b, d, c]);
      }
    }

    const roadPath = new Path2D();
    const trailPath = new Path2D();
    const kinds = new Map(ROADS.map((road) => [road.id, road.kind]));
    const paths = terrain.trailPoints?.length ? terrain.trailPoints : ROADS.map((road) => road.points);
    const names = terrain.pathNames?.length ? terrain.pathNames : ROADS.map((road) => road.id);
    paths.forEach((points, index) => {
      const target = kinds.get(names[index]) === 'road' ? roadPath : trailPath;
      points.forEach(([x, z], k) => {
        if (k === 0) target.moveTo(x, z);
        else target.lineTo(x, z);
      });
    });

    this._paths = {
      facets: Array.from(buckets, ([key, path]) => {
        const split = key.lastIndexOf(':');
        const palette = PALETTES[key.slice(0, split)] || PALETTES.sand;
        return { path, colour: palette[Number(key.slice(split + 1))] };
      }),
      roadPath,
      trailPath,
    };
    this.pathCount = this._paths.facets.length;
    this.buildMs = performance.now() - t0;
    this.ready = true;
    return true;
  }

  _syncSize() {
    if (!this.canvas || !this.ctx) return false;
    const rect = this.canvas.getBoundingClientRect();
    const cssW = Math.max(48, Math.round(rect.width || 208));
    const cssH = Math.max(48, Math.round(rect.height || 144));
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.round(cssW * ratio);
    const h = Math.round(cssH * ratio);
    if (w !== this._size.w || h !== this._size.h) {
      this.canvas.width = w;
      this.canvas.height = h;
      this._size = { w, h, cssW };
    }
    return true;
  }

  draw({ x, z, headingRad = 0, objective = null }) {
    if (!this._syncSize()) return;
    if (!this.ready && !this._build()) return;
    const t0 = performance.now();
    const ctx = this.ctx;
    const { w, h, cssW } = this._size;
    const u = w / cssW;
    const cx = w / 2;
    const cy = h / 2;
    const inset = INSET * u;
    const fw = w - inset * 2;
    const fh = h - inset * 2;
    const radius = 11 * u;
    const range = this.rangeM;
    const scale = Math.min(fw, fh) / (range * 2);
    const paths = this._paths;

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = '#bda777';
    ctx.fillRect(0, 0, w, h);

    ctx.save();
    ctx.beginPath();
    ctx.roundRect(inset, inset, fw, fh, radius);
    ctx.clip();

    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(-headingRad);
    ctx.scale(scale, scale);
    ctx.translate(-x, -z);
    for (const facet of paths.facets) {
      ctx.fillStyle = facet.colour;
      ctx.fill(facet.path);
    }

    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.setLineDash([]);
    ctx.strokeStyle = 'rgba(9,11,12,.64)';
    ctx.lineWidth = (4 * u) / scale;
    ctx.stroke(paths.roadPath);
    ctx.strokeStyle = '#ead3a2';
    ctx.lineWidth = (2.1 * u) / scale;
    ctx.stroke(paths.roadPath);
    ctx.strokeStyle = 'rgba(9,11,12,.55)';
    ctx.lineWidth = (2.6 * u) / scale;
    ctx.stroke(paths.trailPath);
    ctx.strokeStyle = '#bda373';
    ctx.lineWidth = (1.2 * u) / scale;
    ctx.setLineDash([(4 * u) / scale, (3 * u) / scale]);
    ctx.stroke(paths.trailPath);
    ctx.setLineDash([]);
    ctx.restore();

    // Places on the ground: keeps you can climb and yards you can refuel at.
    // Only what is actually inside the frame is drawn, nearest name only.
    const cosH = Math.cos(headingRad);
    const sinH = Math.sin(headingRad);
    const limitX = fw / 2 - 9 * u;
    const limitY = fh / 2 - 9 * u;
    let nearest = null;
    for (const place of this._places) {
      const dx = place.x - x;
      const dz = place.z - z;
      const distance = Math.hypot(dx, dz);
      if (distance > range * 1.5) continue;
      const rx = (cosH * dx + sinH * dz) * scale;
      const ry = (-sinH * dx + cosH * dz) * scale;
      if (Math.abs(rx) > limitX || Math.abs(ry) > limitY) continue;
      const px = cx + rx;
      const py = cy + ry;
      ctx.lineWidth = 1.1 * u;
      ctx.strokeStyle = INK;
      if (place.kind === 'tower') {
        ctx.beginPath();
        ctx.moveTo(px, py - 3.8 * u);
        ctx.lineTo(px + 3.2 * u, py + 2.3 * u);
        ctx.lineTo(px - 3.2 * u, py + 2.3 * u);
        ctx.closePath();
        ctx.fillStyle = CREAM;
      } else if (place.kind === 'poi') {
        // Named yards and crossings: a diamond, so a bridge is not mistaken
        // for a fuel stop on a map this small.
        ctx.beginPath();
        ctx.moveTo(px, py - 3.4 * u);
        ctx.lineTo(px + 3.4 * u, py);
        ctx.lineTo(px, py + 3.4 * u);
        ctx.lineTo(px - 3.4 * u, py);
        ctx.closePath();
        ctx.fillStyle = CREAM;
      } else if (place.kind === 'upgrade') {
        // A cooler mark than the objective amber: an upgrade is worth a detour,
        // never the next turn.
        ctx.beginPath();
        ctx.arc(px, py, 2.3 * u, 0, Math.PI * 2);
        ctx.fillStyle = '#8fd6c8';
      } else {
        ctx.beginPath();
        ctx.rect(px - 2.5 * u, py - 2.5 * u, 5 * u, 5 * u);
        // Cream, not amber: amber is the objective, and at this size two amber
        // marks would be told apart by shape alone.
        ctx.fillStyle = CREAM;
      }
      ctx.fill();
      ctx.stroke();
      if (!nearest || distance < nearest.distance) nearest = { place, distance, px, py };
    }
    // A name does not fit on a map this small without landing on the truck or
    // the compass, so the HUD prints the nearest one in the atlas header.
    this.nearestPlace = nearest ? { name: nearest.place.name, distance: nearest.distance } : null;

    let distanceLabel = null;
    if (objective?.zone?.pos) {
      const dx = objective.zone.pos.x - x;
      const dz = objective.zone.pos.z - z;
      const distance = Math.hypot(dx, dz);
      const rx = (Math.cos(headingRad) * dx + Math.sin(headingRad) * dz) * scale;
      const ry = (-Math.sin(headingRad) * dx + Math.cos(headingRad) * dz) * scale;
      const availableX = fw / 2 - 10 * u;
      const availableY = fh / 2 - 10 * u;
      const inside = Math.abs(rx) <= availableX && Math.abs(ry) <= availableY;
      distanceLabel = distance >= 1000 ? `${(distance / 1000).toFixed(1)} KM` : `${Math.round(distance)} M`;

      if (inside) {
        const mx = cx + rx;
        const my = cy + ry;
        ctx.beginPath();
        ctx.moveTo(cx, cy);
        ctx.lineTo(mx, my);
        ctx.strokeStyle = 'rgba(242,190,92,.35)';
        ctx.lineWidth = u;
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(mx, my - 5 * u);
        ctx.lineTo(mx + 5 * u, my);
        ctx.lineTo(mx, my + 5 * u);
        ctx.lineTo(mx - 5 * u, my);
        ctx.closePath();
      } else {
        const length = Math.max(0.001, Math.hypot(rx, ry));
        const rayScale = Math.min(availableX / Math.max(0.001, Math.abs(rx)), availableY / Math.max(0.001, Math.abs(ry)));
        const tipX = cx + rx * rayScale;
        const tipY = cy + ry * rayScale;
        const ux = rx / length;
        const uy = ry / length;
        const baseX = tipX - ux * 9 * u;
        const baseY = tipY - uy * 9 * u;
        ctx.beginPath();
        ctx.moveTo(tipX, tipY);
        ctx.lineTo(baseX - uy * 5 * u, baseY + ux * 5 * u);
        ctx.lineTo(baseX + uy * 5 * u, baseY - ux * 5 * u);
        ctx.closePath();
      }
      ctx.fillStyle = AMBER;
      ctx.strokeStyle = INK;
      ctx.lineWidth = 1.2 * u;
      ctx.fill();
      ctx.stroke();
    }
    ctx.restore();

    ctx.beginPath();
    ctx.roundRect(inset, inset, fw, fh, radius);
    ctx.strokeStyle = 'rgba(244,239,230,.28)';
    ctx.lineWidth = 1.2 * u;
    ctx.stroke();

    // North seeks around the fixed truck; no compass ring or contour clutter.
    const nx = -Math.sin(headingRad);
    const ny = -Math.cos(headingRad);
    const northX = inset + 14 * u;
    const northY = inset + 15 * u;
    ctx.beginPath();
    ctx.moveTo(northX + nx * 7 * u, northY + ny * 7 * u);
    ctx.lineTo(northX - nx * 5 * u - ny * 3 * u, northY - ny * 5 * u + nx * 3 * u);
    ctx.lineTo(northX - nx * 5 * u + ny * 3 * u, northY - ny * 5 * u - nx * 3 * u);
    ctx.closePath();
    ctx.fillStyle = CREAM;
    ctx.fill();
    ctx.font = `700 ${8 * u}px ui-monospace, Menlo, Consolas, monospace`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('N', northX + nx * 13 * u, northY + ny * 13 * u);

    // Fixed centre chevron: the vehicle always points up.
    ctx.beginPath();
    ctx.moveTo(cx, cy - 7.5 * u);
    ctx.lineTo(cx + 5.2 * u, cy + 6 * u);
    ctx.lineTo(cx, cy + 3 * u);
    ctx.lineTo(cx - 5.2 * u, cy + 6 * u);
    ctx.closePath();
    ctx.fillStyle = CREAM;
    ctx.strokeStyle = INK;
    ctx.lineWidth = 1.2 * u;
    ctx.fill();
    ctx.stroke();

    // The bar keeps a roughly constant screen length and renames itself, so
    // "50 M" on the near view becomes "200 M" on the far one.
    let barMetres = BAR_METRES[BAR_METRES.length - 1];
    for (const metres of BAR_METRES) {
      if (metres * scale >= 24 * u) {
        barMetres = metres;
        break;
      }
    }
    const bar = barMetres * scale;
    const barX = inset + 10 * u;
    const barY = h - inset - 10 * u;
    ctx.beginPath();
    ctx.moveTo(barX, barY - 3 * u);
    ctx.lineTo(barX, barY);
    ctx.lineTo(barX + bar, barY);
    ctx.lineTo(barX + bar, barY - 3 * u);
    ctx.strokeStyle = 'rgba(244,239,230,.75)';
    ctx.lineWidth = u;
    ctx.stroke();
    ctx.font = `600 ${7.5 * u}px ui-monospace, Menlo, Consolas, monospace`;
    ctx.textAlign = 'left';
    ctx.fillStyle = CREAM;
    ctx.fillText(`${barMetres} M`, barX, barY - 6 * u);

    if (distanceLabel) {
      ctx.font = `700 ${8.5 * u}px ui-monospace, Menlo, Consolas, monospace`;
      ctx.textAlign = 'right';
      ctx.fillStyle = AMBER;
      ctx.fillText(distanceLabel, w - inset - 9 * u, h - inset - 10 * u);
    }

    this.lastDrawMs = performance.now() - t0;
    return this.nearestPlace;
  }
}
