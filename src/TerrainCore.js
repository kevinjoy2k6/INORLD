/* ============================================================================
 * TerrainCore — the WebAssembly half of world generation
 *
 * `wasm/assembly/terrain-core.ts` compiles to `src/wasm/terrain-core.wasm`
 * (build with `npm --prefix wasm run build`; the binary is committed, so the
 * game itself needs no toolchain and no third-party runtime dependency).
 *
 * What moved into wasm: the seeded simplex noise, fBm stacking, the baked
 * heightfield ambient occlusion and the trail-corridor field (nearest resampled
 * waypoint leg plus grade diffusion). They are the innermost loops of a
 * two-kilometre boot — millions of samples and tens of millions of segment
 * tests over flat arrays — and they are pure f64 maths, so they port without a
 * behavioural change.
 *
 * What did NOT move, and cannot: the DOM/HUD, three.js and WebGL, WebAudio,
 * WebRTC/peer networking and the cannon-es physics solver. Those are browser
 * and library surfaces, not compute; a wasm module cannot draw a frame or touch
 * an element without a JS host doing it on its behalf. The vehicle controller
 * is also out of scope by `PROJECT.md` invariant 2.
 *
 * The module is optional by design. Every entry point returns a falsy value if
 * wasm is unavailable, and the caller falls through to the JavaScript reference
 * in `Noise.js` / `TerrainSystem`, bit for bit the same world.
 * ========================================================================== */

const MAX_STREAMS = 8;
const MAX_VERTS = 200000;
const MAX_SEGMENTS = 16384;
const MAX_PATHS = 64;

/**
 * Wrap a compiled module (ArrayBuffer) in the small API the terrain uses.
 * Throws if the module is malformed; callers treat that as "no wasm".
 */
export function createTerrainCore(buffer) {
  const module = new WebAssembly.Module(buffer);
  // AssemblyScript emits `env.abort` even with assertions off. Supplying it is
  // what keeps the module self-contained: the game never needs a loader script,
  // an emscripten glue file or a runtime package, only `WebAssembly.Instance`.
  const instance = new WebAssembly.Instance(module, {
    env: { abort: () => { throw new Error('terrain-core.wasm aborted'); } },
  });
  const exports = instance.exports;

  // The stub runtime lays its statics out as data segments, so there is no
  // initialiser to run; a runtime that does emit one gets called here.
  if (typeof exports._start === 'function') exports._start();

  if (typeof exports.noise2d !== 'function' || typeof exports.bakeAO !== 'function') {
    throw new Error('terrain-core.wasm is missing its exports');
  }

  const memory = exports.memory;
  const heightsPtr = exports.heightsAddress();
  const colorsPtr = exports.colorsAddress();
  if (!memory || !heightsPtr || !colorsPtr) {
    throw new Error('terrain-core.wasm is missing its scratch buffers');
  }

  // Streams are handed out in construction order, so noiseA..noiseD always map
  // to the same table on every load and every client.
  let streams = 0;
  let baked = 0;
  let fields = 0;

  const core = {
    backend: 'wasm',

    /** A noise2D function backed by a fresh permutation table in wasm. */
    makeNoise(seed) {
      if (streams >= MAX_STREAMS) return null;
      const stream = streams;
      streams += 1;
      exports.initNoise(stream, seed >>> 0);
      const noise = (x, y) => exports.noise2d(stream, x, y);
      noise.__wasmFbm = (x, y, octaves = 4, lacunarity = 2.03, gain = 0.5) =>
        exports.fbm(stream, x, y, octaves, lacunarity, gain);
      noise.__wasmStream = stream;
      return noise;
    },

    get streamCount() {
      return streams;
    },

    /**
     * Bake the ambient occlusion into `colors` in place.
     *
     * The grid is copied through the module's own scratch buffers, so there is
     * no allocator, no growth and no per-vertex crossing of the JS boundary.
     * Returns false (having written nothing) if the grid does not fit.
     */
    bakeAO(heights, colors, verts) {
      const count = verts * verts;
      if (
        !Number.isInteger(verts) || verts < 1 || count > MAX_VERTS
        || !heights || heights.length < count
        || !colors || colors.length < count * 3
      ) {
        return false;
      }
      const heightView = new Float32Array(memory.buffer, heightsPtr, count);
      heightView.set(heights.subarray(0, count));
      const colorView = new Float32Array(memory.buffer, colorsPtr, count * 3);
      colorView.set(colors.subarray(0, count * 3));
      exports.bakeAO(verts);
      colors.set(colorView);
      baked += 1;
      return true;
    },

    get bakeCount() {
      return baked;
    },

    /**
     * Build the trail-corridor field: per grid vertex, the nearest resampled
     * waypoint leg, the inverse-distance blend of graded heights, the nearest
     * width, and eight diffusion passes over the corridor.
     *
     * The host packs the legs (eight f64 per leg) and the paths' bounding boxes
     * through the module's own scratch buffers, so the whole O(vertices × legs)
     * sweep costs one call. Returns null — having written nothing — when the
     * world is larger than the module's scratch, so the caller falls back.
     */
    buildTrailField({ paths, heights, widths, bounds, verts, halfSize, element, blendRadius }) {
      if (!Array.isArray(paths) || paths.length === 0) return null;
      if (paths.length > MAX_PATHS || !Array.isArray(bounds) || bounds.length < paths.length) return null;
      if (!Number.isInteger(verts) || verts < 2 || verts * verts > MAX_VERTS) return null;
      if (!Number.isFinite(halfSize) || !Number.isFinite(element) || !Number.isFinite(blendRadius)) return null;

      let slots = 0;
      for (const path of paths) {
        if (!Array.isArray(path) || path.length < 2) return null;
        slots += path.length - 1;
      }
      if (slots > MAX_SEGMENTS) return null;

      const count = verts * verts;
      const pathCount = paths.length;
      const segmentView = new Float64Array(memory.buffer, exports.segmentAddress(), slots * 8);
      const boundView = new Float64Array(memory.buffer, exports.boundsAddress(), pathCount * 4);
      const startView = new Uint32Array(memory.buffer, exports.segStartAddress(), pathCount);
      const countView = new Uint32Array(memory.buffer, exports.segCountAddress(), pathCount);

      let packed = 0;
      for (let p = 0; p < pathCount; p += 1) {
        const path = paths[p];
        const grades = heights && heights[p];
        if (!grades || grades.length < path.length) return null;
        const box = bounds[p];
        if (!box) return null;
        const base = p * 4;
        boundView[base] = box.minX;
        boundView[base + 1] = box.maxX;
        boundView[base + 2] = box.minZ;
        boundView[base + 3] = box.maxZ;
        startView[p] = packed;
        const width = (widths && widths[p] != null) ? widths[p] : 3;

        let written = 0;
        for (let k = 1; k < path.length; k += 1) {
          const x0 = path[k - 1][0];
          const z0 = path[k - 1][1];
          const x1 = path[k][0];
          const z1 = path[k][1];
          const dx = x1 - x0;
          const dz = z1 - z0;
          const lengthSq = dx * dx + dz * dz;
          // A zero-length leg contributes nothing and is skipped by both the
          // reference and the module; keep the packed order identical.
          if (lengthSq < 1e-6) continue;
          const o = (packed + written) * 8;
          segmentView[o] = x0;
          segmentView[o + 1] = z0;
          segmentView[o + 2] = dx;
          segmentView[o + 3] = dz;
          segmentView[o + 4] = lengthSq;
          segmentView[o + 5] = grades[k - 1];
          segmentView[o + 6] = grades[k];
          segmentView[o + 7] = width;
          written += 1;
        }
        countView[p] = written;
        packed += written;
      }

      const distanceView = new Float32Array(memory.buffer, exports.distanceAddress(), count);
      const heightView = new Float32Array(memory.buffer, exports.heightAddress(), count);
      const coreView = new Float32Array(memory.buffer, exports.coreHeightAddress(), count);
      const widthView = new Float32Array(memory.buffer, exports.widthAddress(), count);

      exports.buildTrailField(verts, halfSize, element, blendRadius, pathCount);

      fields += 1;
      return {
        distance: distanceView.slice(),
        height: heightView.slice(),
        coreHeight: coreView.slice(),
        width: widthView.slice(),
        backend: 'wasm',
      };
    },

    get trailFieldCount() {
      return fields;
    },
  };

  return core;
}

async function loadFromUrl(url) {
  if (typeof WebAssembly !== 'object' || typeof fetch !== 'function') return null;
  try {
    const response = await fetch(url);
    if (!response.ok) return null;
    return createTerrainCore(await response.arrayBuffer());
  } catch {
    // A missing, blocked or unsupported module is not an error: the JS
    // reference produces the same world, one slower path.
    return null;
  }
}

/**
 * Loaded once at module evaluation, so `main.js` and every atlas see the same
 * core before the heightfield is generated. Top-level await keeps the ordering
 * explicit instead of racing the first `await terrain.build()`.
 */
/**
 * `?nowasm` forces the JavaScript reference path on a machine that has wasm.
 * It exists so the fallback can be tested against the real build instead of
 * being taken on trust, and so a player who suspects the module can compare.
 */
const forceJs = typeof location !== 'undefined'
  && typeof location.search === 'string'
  && new URLSearchParams(location.search).has('nowasm');

export const terrainCore = forceJs
  ? null
  : await loadFromUrl(new URL('./wasm/terrain-core.wasm', import.meta.url));
