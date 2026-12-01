/* ============================================================================
 * Atlas — which country this expedition is driving
 *
 *  Every system that used to import WorldAtlas now imports this: the export
 *  names are identical, but they belong to the world selected for this load.
 *  Selection happens once, before the terrain is generated, from `?map=`;
 *  switching maps in the lobby reloads the page rather than rebuilding a 2 km
 *  heightfield in place.
 *
 *  The valley stays the default, so an old link, a save or a co-op invitation
 *  without a map parameter lands where it always did.
 * ========================================================================== */

import * as valley from './WorldAtlas.js';
import * as dunes from './DuneAtlas.js';
import * as michigan from './MichiganAtlas.js';

export const MAPS = [
  { id: valley.ID, label: valley.LABEL, seed: valley.SEED, blurb: 'Meadow, canyon, alpine and coast', atlas: valley },
  { id: dunes.ID, label: dunes.LABEL, seed: dunes.SEED, blurb: 'Dunes, salt pan and a black rim', atlas: dunes },
  { id: michigan.ID, label: michigan.LABEL, seed: michigan.SEED, blurb: 'Town, farm, mill and a broken river bridge', atlas: michigan },
];

/** The map id in the URL, or 'valley' when it is absent or unknown. */
export function mapIdFromSearch(search = '') {
  try {
    const requested = (new URLSearchParams(search).get('map') || '').toLowerCase();
    if (MAPS.some((map) => map.id === requested)) return requested;
  } catch {
    /* no usable query string: the default world */
  }
  return MAPS[0].id;
}

const ACTIVE = MAPS.find((map) => map.id === mapIdFromSearch(window.location.search)) || MAPS[0];

export const MAP = { id: ACTIVE.id, label: ACTIVE.label, seed: ACTIVE.seed, blurb: ACTIVE.blurb };
export const LABEL = ACTIVE.label;
export const SEED = ACTIVE.seed;

export const WORLD = ACTIVE.atlas.WORLD;
export const WORLD_SCALE = ACTIVE.atlas.WORLD_SCALE;
export const REGIONS = ACTIVE.atlas.REGIONS;
export const ROADS = ACTIVE.atlas.ROADS;
export const WATCHTOWERS = ACTIVE.atlas.WATCHTOWERS;
export const GAS_STATIONS = ACTIVE.atlas.GAS_STATIONS;
export const SIGNS = ACTIVE.atlas.SIGNS;
// Optional world furniture. The valley and the dune sea do not ship these:
// they get empty lists and every consumer already tests for length.
export const POIS = ACTIVE.atlas.POIS || [];
export const UPGRADES = ACTIVE.atlas.UPGRADES || [];
export const BRIDGES = ACTIVE.atlas.BRIDGES || [];

/**
 * The parts of a world that are code rather than data: its landform, its
 * water line, its local trails and where the truck starts. The valley supplies
 * none of these and keeps the built-in ones in TerrainSystem.
 */
export const WORLD_DEF = ACTIVE.atlas.WORLD_DEF || {};

export function regionAt(x, z) {
  return ACTIVE.atlas.regionAt(x, z);
}

/** Centre-line length of a road, in metres. */
export function roadLength(road) {
  let total = 0;
  for (let i = 1; i < road.points.length; i += 1) {
    total += Math.hypot(
      road.points[i][0] - road.points[i - 1][0],
      road.points[i][1] - road.points[i - 1][1],
    );
  }
  return total;
}
