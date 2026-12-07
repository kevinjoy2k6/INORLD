# INORLD — "Over The Hill" — Project File

> **Purpose of this document.** It is the single self-contained reference for the
> project. Every section below is written to be read *on its own*: it states the
> files involved, the exact constants, the ownership rules, and the traps, so a
> reader (human or agent) working on one section never needs another file to
> understand it. If something here disagrees with the code, the code wins —
> update this file in the same change.

---

## 0. Contents

1. [What this is](#1-what-this-is)
2. [Running, serving, deploying](#2-running-serving-deploying)
3. [Repository map](#3-repository-map)
4. [Boot sequence (exact order)](#4-boot-sequence-exact-order)
5. [The frame loop (exact order)](#5-the-frame-loop-exact-order)
6. [Performance architecture — the native-resolution 60 FPS budget](#6-performance-architecture--the-native-resolution-60-fps-budget)
7. [Quality system (tiers, presets, settings, persistence)](#7-quality-system-tiers-presets-settings-persistence)
8. [Rendering and visual stack](#8-rendering-and-visual-stack)
9. [World: atlas, terrain, props, colliders](#9-world-atlas-terrain-props-colliders)
10. [Vehicle physics and construction](#10-vehicle-physics-and-construction)
11. [Trailer](#11-trailer)
12. [Camera](#12-camera)
13. [Input and controls (complete)](#13-input-and-controls-complete)
14. [UI, HUD and DOM contract](#14-ui-hud-and-dom-contract)
15. [Co-op networking](#15-co-op-networking)
16. [Missions and winch](#16-missions-and-winch)
17. [Audio](#17-audio)
18. [Style: DNA, overhaul, overland presets](#18-style-dna-overhaul-overland-presets)
19. [Proving ground and instrumentation](#19-proving-ground-and-instrumentation)
20. [Debug console API](#20-debug-console-api)
21. [Invariants, traps and conventions](#21-invariants-traps-and-conventions)
22. [Performance changelog](#22-performance-changelog)
23. [Verification checklist](#23-verification-checklist)

---

## 1. What this is

A browser off-road expedition game: a procedurally built 2 km valley, a
raycast-suspended 4×4 with a manual H-gear box and CTIS tyre pressure, a two-axle
timber trailer, winching, scouting and hauling missions, and 4-player co-op over
WebRTC. No build step, no bundler, no npm install: ES modules loaded straight
from disk, three.js / cannon-es / PeerJS from jsDelivr via an import map.

- **Runtime:** modern browser with WebGL2. ES modules + top-level `await` required.
- **Entry point:** `index.html` → `src/main.js` (module).
- **Everything is code-generated.** No image or audio assets are required; the
  vehicle, terrain, sky, water normals, textures, signs and sounds are all built
  at runtime. `assets/audio/` exists only as optional sample slots.
- **Deterministic world:** seed `20261113`, used for terrain noise, scatter and
  co-op world agreement.

---

## 2. Running, serving, deploying

### 2.1 Local

```bash
python3 serve.py            # port 3000 by default
python3 serve.py 8080       # explicit port
```

`serve.py` is a threaded `SimpleHTTPRequestHandler` rooted at the repo directory
that sends `Cache-Control: no-store`, `Pragma: no-cache`, `Expires: 0` and
`Access-Control-Allow-Origin: *` on every response, and binds `0.0.0.0` so a
preview tunnel can reach it. It prints `serving <root> on 0.0.0.0:<port>`.

Opening `index.html` via `file://` will **not** work (module CORS).

### 2.2 CDN dependencies (import map, `index.html` lines 233–245)

| name | version | URL |
|---|---|---|
| `three` | 0.160.0 | `https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.module.js` |
| `three/addons/` | 0.160.0 | `https://cdn.jsdelivr.net/npm/three@0.160.0/examples/jsm/` |
| `cannon-es` | 0.20.0 | `https://cdn.jsdelivr.net/npm/cannon-es@0.20.0/dist/cannon-es.js` |
| PeerJS | 1.5.1 | classic `<script>` — sets `window.Peer` (it has **no** ESM export) |

Stylesheets: `./styles.css?v=21` and `./src/hud-styles.css?v=12`. Bump the query
string when you change them, because the dev server disables caching.

### 2.3 URL parameters / feature flags

| flag | effect |
|---|---|
| `?test` (or `#test`, or `localStorage.INORLD_TEST=1`) | enables the surveyed proving ground, the physics bench and its HUD |
| `?audiolab` | runs `src/audio/AudioLab.js` scripted test drive once the AudioContext unlocks |
| `?hz=NNN` | overrides the detected display refresh rate (testing/odd panels). Values ≥ 60 only. |
| `?nowasm` | forces the JavaScript reference for terrain generation instead of `src/wasm/terrain-core.wasm`. The world is bit-identical either way; this exists so the fallback is testable in the real build. |

Detection order for test mode: query → hash → localStorage.

### 2.4 Packaging

`INORLD.zip` is a distribution snapshot, rebuilt with:

```bash
rm -f INORLD.zip
zip -qr INORLD.zip index.html styles.css src serve.py README.md assets
```

`shots/` is scratch output and stays untracked. Do not add it to the zip.

---

## 3. Repository map

Line counts are current at the time of writing; treat them as a size signal, not
a contract.

### 3.1 Root

| file | role |
|---|---|
| `index.html` (302) | canvas mount `#app`, four-step lobby flow, HUD skeleton, boot overlay, fatal overlay, toast, import map |
| `styles.css` (2226) | all main-page styling: minimal lobby, HUD legacy panels, touch cockpit, settings modal, responsive rules |
| `src/hud-styles.css` (1973) | the ExpeditionHUD instrument cluster and rounded Trail Atlas frame (own stylesheet, `?v=12`) |
| `serve.py` (40) | static server described above |
| `README.md` | one line: `# INORLD` |
| `INORLD.zip` | distribution snapshot (see 2.4) |
| `assets/audio/manifest.json` | optional sample catalogue (`sampleRate 48000`, `bitsPerSample 24`, `loops {}`, `sets {}`) |
| `assets/audio/README.md` | recording/spec guidance for dropping real samples in |
| `wasm/` | the WebAssembly build trees. `assembly/terrain-core.ts` (AssemblyScript: noise, occlusion, corridor field) and `core-rust/` (Rust + Rapier: stage-1 physics/vehicle core, §9.0b), each with its own build. `wasm/package.json` drives both; `node_modules/`, `.cargo/`, `.rustup/` and `core-rust/target/` are ignored. Nothing here is needed at runtime — the compiled modules are committed. |
| `PROJECT.md` | this document |

### 3.2 `src/` — game systems

| file | lines | exports / responsibility |
|---|---|---|
| `main.js` | ~2200 | composition root: renderer, scene, physics world, boot order, input, frame loop, **frame-rate governor**, `window.__game` |
| `WorldAtlas.js` | 322 | the valley: `ID`, `LABEL`, `SEED`, `WORLD_SCALE`, `WORLD`, `REGIONS`, `regionAt()`, `ROADS`, `WATCHTOWERS`, `GAS_STATIONS`, `SIGNS` |
| `DuneAtlas.js` | ~380 | the dune sea: same export shape plus `WORLD_DEF` — its landform, its absent river, its local trails, its scrub budget and its spawn |
| `MichiganAtlas.js` | ~490 | Black River: same export shape plus `WORLD_DEF`, `POIS`, `UPGRADES`, `BRIDGES` (Mountain, Wooden and the dam), the plank haul and the power-pole winch line |
| `Atlas.js` | ~75 | the selector every consumer imports: `MAPS`, `MAP`, `SEED`, `mapIdFromSearch()`, and the active world's `REGIONS`/`ROADS`/`WATCHTOWERS`/`GAS_STATIONS`/`SIGNS`/`POIS`/`UPGRADES`/`BRIDGES`/`WORLD_DEF`/`regionAt()`/`roadLength()` |
| `TerrainSystem.js` | ~2900 | `BIOME`, `BIOMES`, `TerrainSystem` — heightfield, ground chunks, biome/prop scatter, LOD, collider streaming, foliage, water plane. Runs its noise, baked occlusion and trail-corridor field in `TerrainCore` when wasm is available |
| `Noise.js` | 150 | `mulberry32`, `makeNoise2D`, `fbm`, `bakeAmbientOcclusion` — the deterministic generation maths, as the reference implementation and the runtime fallback |
| `TrailField.js` | 155 | `hypot2`, `buildTrailFieldReference`, `buildTrailField` — the nearest-track corridor field, run in the WebAssembly core with this as the reference and fallback |
| `TerrainCore.js` | 235 | `createTerrainCore`, `terrainCore` (top-level await): loads `src/wasm/terrain-core.wasm`, hands out wasm-backed noise streams, bakes the occlusion grid and builds the trail-corridor field through it; `null` when wasm is unavailable or `?nowasm` is set |
| `src/wasm/terrain-core.wasm` | 5 KB | the compiled core: `initNoise`, `noise2d`, `fbm`, `bakeAO`, `buildTrailField`, scratch-buffer addresses. Committed, so the game needs no build step or runtime dependency |
| `ProvingGround.js` | 714 | `PROVING_GROUND`, `ZONES`, `zoneById`, `zoneAt`, `shapeProvingGround`, `resolveDatum`, `spawnPoint`, `auditProvingGround`, `createProvingProps`, `createProvingBench`, `createProvingHud` |
| `OffroadVehicle.js` | ~1260 | `PHYS_GROUPS`, `SURFACES`, `OffroadVehicle`; also re-exports `VEHICLE_TUNE`, `VEHICLE_ACCESSORIES`, `VEHICLE_GEARS` |
| `DefenderDrivetrain.js` | 255 | `R380_FORWARD`, `R380_REVERSE`, `LT230_RATIOS`, `DRIVETRAIN_GEARS`, `DRIVETRAIN_RANGES`, `DRIVETRAIN_TIMING`, `DefenderDrivetrain` — pure R380/LT230 ratio and clutch state machine, no engine model |
| `VehicleMeshBuilder.js` | 1299 | `PAINT_COLORS`, `PAINT_ORDER`, `PSI_RANGE`, `tireDeflation`, `effectiveTireRadius`, `ACCESSORIES`, `ACCESSORY_ORDER`, `VehicleMeshBuilder` (including static-body merge) |
| `TrailerRig.js` | 680 | `TrailerRig` (+ `TRAILER_TUNE`) |
| `CameraController.js` | 504 | `CAMERA_MODE`, `CAMERA_MODE_LABEL`, `CAMERA_MODE_SHORT`, `FOCUS_MODE`, `FOCUS_LABEL`, `CameraController` |
| `QualityManager.js` | 220 | `QUALITY_PRESETS` (LOW/MEDIUM/HIGH), `QUALITY_ORDER`, `detectQualityTier`, `QualityManager` |
| `PerformanceOptimizer.js` | ~740 | `SETTINGS_KEY`, `PRESET_ORDER`, `SHADOW_MODES`, `MUD_MODES`, `PRESETS`, `readGpuString`, `detectHardwareTier`, `presetSettings`, `recommendedSettings`, `loadStoredSettings`, `PerformanceOptimizer` |
| `AtmosphereAndPostFX.js` | ~930 | `AtmosphereAndPostFX`: day cycle, sky dome, PMREM env, fog, campfires, headlights, photo mode, bloom/grade composer |
| `MudRutShader.js` | 701 | `RutSystem`: GPU rut stamp map (HIGH/MEDIUM) or decal ribbons (LOW) |
| `WaterSystem.js` | 239 | `WaterSystem`: mirror water, depth ramp, foam, throttled reflection |
| `Landmarks.js` | 417 | `Landmarks`: poles, centre lines, signs, gas stations, DOM notices |
| `LandmarkModels.js` | 505 | `createStoneMaterials`, `assemble`, `castleTower`, `castleGate`, `ruinedWall`, `ruinStump`, `cairnGeometries`, `waymarker` — modular low-poly stonework |
| `PointsOfInterest.js` | ~420 | `PointsOfInterest`: keeps on the watchtower sites (timber lookouts on a timber world), river gatehouse, ruin fields, trail cairns and signposts |
| `MesaField.js` | ~610 | `MesaField`: terraced buttes/massifs, palm oases on the river, instanced desert scrub — the red-rock country's relief without touching the heightfield; not built for Black River |
| `MichiganField.js` | ~560 | `MichiganField`: town, farm, mill, works, dam, the three permanent bridge decks, upgrade crates, the Old Bridge garage service and distance culling |
| `MissionManager.js` | ~1100 | `MissionManager`: watchtower scouting, the per-world haul, timber or plank bridge reconstruction, the plank span's deck and approach colliders |
| `SummitRun.js` | ~390 | `SummitRun`, `formatDuration`: the six-crest hill climb — heightfield summit search, ordered stages, look-only markers, local save |
| `WinchSystem.js` | 541 | `WinchSystem`: static anchors, truck-to-truck rescue, fuel transfer |
| `NetworkManager.js` | 1180 | `STUN_SERVERS`, `MAX_PEERS`, `makeRoomCode`, `normaliseRoomCode`, `roomCodeToPeerId`, `isPeerIdValidForRoom`, `vehicleSnapshot`, `NetworkManager` |
| `UIManager.js` | 978 | `UIManager`: lobby DOM and its start → garage → map → play flow, legacy HUD wiring, touch controls |
| `ExpeditionHUD.js` | ~990 | `ExpeditionHUD`: gear gate, CTIS cluster, drivetrain switches, expedition pill, mobile cockpit; owns the single HUD update passed by `main.js` |
| `TrailAtlas.js` | 430 | `TrailAtlas`: rounded, heading-up local map made from north-west-shaded triangular `Path2D` facets, final route polylines, watchtower/fuel markers, an objective arrow, and the nearest place name handed back to the atlas header |
| `GraphicsSettingsUI.js` | 574 | `GraphicsSettingsUI`: three-tab settings drawer, hardware banner, live hot-swap |
| `StyleDNA.js` | 218 | `TOON_RAMP`, `toonifyMaterial`, `toonify`, `addInkOutline`, `StyleDNA` |
| `StyleOverhaul.js` | 407 | `PALETTE`, `applyStylePalette`, `StyleOverhaul`: smooth PBR, terrain grain, water |
| `OverlandStyle.js` | 157 | `STYLE_PRESETS`, `PRESET_ORDER`, `OverlandStyle`: ACES tone mapping, 4 lighting presets, dual-layer fog |
| `TactileVFX.js` | 513 | `TactileVFX`: torque twist, running gear, mud coating, instanced particles |

### 3.3 `src/audio/` — layered vehicle audio

| file | lines | role |
|---|---|---|
| `AudioMixer.js` (305) | `smoothParam`, `oneShotEnvelope`, `BUS_NAMES`, `AudioMixer` — one AudioContext, bus tree, voice budget, master limiter |
| `VehicleAudioController.js` (267) | reads physics once per frame, feeds all layers; owns perspective, gear events, load |
| `EngineAudio.js` (392) | four RPM layers (idle/low/mid/high) crossfaded by RPM |
| `ExhaustAudio.js` (101) | tailpipe note + overrun burble, independently mutable |
| `TransmissionAudio.js` (207) | shift thunk, ratio-driven gear whine, LT230 range clunk, diff whine, shaft rumble, clutch slip |
| `TireAudio.js` (244) | one panned voice per wheel, chosen by contact surface |
| `SuspensionAudio.js` (169) | compression/rebound one-shots + cabin creak + rattle beds |
| `CollisionAudio.js` (174) | impact sized by normal impulse; separate scrape layer |
| `InteriorAudio.js` (90) | cab as a filter (HF loss, ~180 Hz resonance, trims) |
| `EnvironmentAudio.js` (183) | wind/altitude, birds, rain, snow, thunder, stream proximity |
| `SampleLibrary.js` (121) | prefers files from `assets/audio/` by manifest id, else synthesis |
| `AudioLab.js` (309) | `?audiolab` scripted drive with per-bus peak metering |

`BUS_NAMES = ['engine', 'drivetrain', 'tyres', 'mechanical', 'ambience', 'ui']`.
Master chain: `master → limiter → destination`.

---

## 4. Boot sequence (exact order)

All of this is top-level in `src/main.js`; the module uses top-level `await`.

1. **Display refresh probe** (`probeRefreshRate`). 24 empty `requestAnimationFrame`
   deltas, first 4 discarded, median → measured Hz, snapped to the nearest of
   `[60, 75, 90, 100, 120, 144, 165, 240]` when within 8 %. Falls back to 60 with
   fewer than 6 samples; 800 ms hard timeout so a throttled background tab can
   never hold the boot screen. Result on `window.__display = { hz, measured, median }`.
   `?hz=NNN` overrides.
2. **Boot watchdog** `window.__boot = { start, buildMs, marks, longTasks[] }`, with
   a `PerformanceObserver` on `longtask`.
3. **Fatal overlay plumbing**: `window.__fatal = { message, stack }`, `#fatal`
   gets `.show`, `#boot` gets `.done`.
4. **Renderer**: `WebGLRenderer({ antialias: preset.antialias, powerPreference:
   'high-performance', stencil: false })`; `outputColorSpace = SRGB`;
   `toneMapping = ACESFilmicToneMapping`; `shadowMap.enabled = true`;
   **`shadowMap.autoUpdate = false`** (shadows are requested by cadence, see §5).
5. **Scene + camera**: background `0xa8bccd`, `Fog(40, 260)` placeholder (replaced
   later by `FogExp2` in `AtmosphereAndPostFX`); `PerspectiveCamera(58°, aspect, 0.1, 3200)`.
6. **QualityManager** for the detected tier; fog near/far from `quality.settings`.
7. **Sky dome**: `SphereGeometry(600, settings.skySegments, 20)`, `BackSide`,
   `depthWrite:false`, custom shader with `pow(sun, 220)` and `pow(sun, 8)`.
   `frustumCulled = false`, `renderOrder = -1`.
8. **Lights**: `HemisphereLight(0xbfd6ea, 0x6b5a44, 1.0)`;
   `DirectionalLight(0xfff1d6, 2.5)` at `(60, 92, 40)` with a ±48 m ortho shadow
   camera, `near 1`, `far 280`, `bias -0.0006`, `normalBias 0.035`;
   `quality.registerShadowLight(sun)`.
9. **Physics world**: `CANNON.World({ gravity: -9.82 })`, **`SAPBroadphase`**,
   `allowSleep`, solver iterations from quality, ground contact material
   (friction 0.4, restitution 0).
10. **`applyStylePalette()`** — must run before terrain because the palette is
    baked into vertex colours.
11. **`new TerrainSystem({ scene, world, groundMaterial, seed: 20261113, testMode })`**,
    then `await terrain.build(progress => …)` which updates `#boot .sub` text
    (`LOADING n% — <label>`). Build time recorded as `__boot.buildMs`.
12. **Optional proving ground** (`?test`): `createProvingProps`, `auditProvingGround`
    → `console.table` + `window.__provingSurvey`.
13. **Landmarks**, then **RutSystem** (`renderer, scene, terrain, quality, groundMask`).
14. **`new OffroadVehicle(...)`** at `terrain.spawn`, paint `PAINT_COLORS.yellow.hex`,
    `surfaceProvider: terrain.getSurfaceAt`, `localPlayerId: 'player-1'`.
15. **`new TrailerRig(...)`** parked 6 m behind and 6.5 m to the side of spawn,
    `y = getHeightAt + 1.3`. `rutSystem.attachVehicle(vehicle)`.
16. **NetworkManager**, **WinchSystem**, rescue beacon group, **MissionManager**
    (`setup()`), then cross-wire `networkManager.winchSystem/missionManager`.
    Immediately after `setToaster()`: **`new PointsOfInterest({ scene, terrain, missionManager })`**
    (`window.__poi`), which dresses the mission zones in architecture, then
    **`new MesaField({ scene, terrain, world, keepOut })`** (`window.__mesa`), which
    adds the buttes, palms and scrub across the whole map; `keepOut` carries the mill
    and bridge positions so rock does not land on them. For `?map=michigan` the
    mesa field is skipped and **`new MichiganField({ scene, terrain, world, groundMaterial, vehicle, onToast })`**
    (`window.__michigan`) builds the settlements, bridge decks, upgrade crates and
    garage instead.
17. **CameraController**, input collections (`keys`, `held`), **UIManager**
    (`ui.setNetworkCallbacks()`), `toast()`.
18. **AtmosphereAndPostFX** (`atmosphere.setQuality(...)`, `fogScale = 0.34`),
    **StyleDNA** (`celShadeVehicle()` + `celShadeProps([landmarks.group, missionManager.group])`),
    **WaterSystem**, **OverlandStyle**, **StyleOverhaul**, **TactileVFX**,
    optional proving bench/HUD, **VehicleAudioController**.
19. `window.__game` (first assignment, pre-optimizer) and gear-shift audio hooks
    (`vehicle.shiftUp/Down` wrapped to add `audio.clunk()` + `tactile.onGearShift()`).
20. **PerformanceOptimizer** with `loadStoredSettings()`; register cullables
    (rescue beacon, trailer group, campfires); **GraphicsSettingsUI**;
    **ExpeditionHUD**.
21. **Governor + quality ladder** definitions, then the **high-refresh profile**
    (only when `governor.target >= 100`).
22. **`window.__game`** (second, complete assignment), then the loader is staged at
    `COMPILING SHADERS`: the chosen pixel ratio is captured and the renderer is held at
    **1×**, so boot never pays retina fill four times.
23. **Shader warm-up behind the loader**: `renderer.compile(scene, camera)` compiles
    every program synchronously; `compileAsync` may then confirm in parallel, raced
    against an 8 s timeout so a virtual driver that never signals cannot hang boot.
    `bootMark('compile-sync')`, `bootMark('compiled')`, then `WARMING UP THE WORLD`.
24. `requestAnimationFrame(frame)`. `#boot` stays up and `#lobby` stays `inert` until
    **three frames have actually been rendered** at 1× — or one frame has and
    **2.5 s** of warm-up has elapsed, whichever comes first, so a very slow GPU is
    not held for three multi-second frames. Release restores the selected
    (possibly 2×) ratio, sets `window.__gameReady = true`, adds `.done` to `#boot`,
    stops the boot-tip rotation and releases the lobby. The loader shows the
    detected tier, viewport and DPR in `.boot-detail` and rotates four control
    tips in `.boot-tip`.

---

## 5. The frame loop (exact order)

`function frame(now)` — request the next frame **first**, then:

```
dt = min(0.1, (now - lastTime)/1000)
optimizer.update(dt, now)                 // metering, culling, sleeping (see §6)
shouldRender = optimizer.shouldRender(now) // fpsCap gate
paused = settingsUI.isOpen                 // the settings drawer is a pause
if (!paused) readDriverInput(dt)           // keyboard + touch + gamepad
if (!paused) physics accumulator (max 3)   // see below
vehicle.syncVisuals(alpha, dt); trailer.syncVisuals(alpha)
cameraController.update(dt)                // unless photo mode is active
rutSystem.update(dt)
winchSystem.update(dt, now)
missionManager.update(dt, now)
rescue beacon visibility/rotation
networkManager.update(dt, now)             // 20 Hz tick, interpolation
driverAssist(dt, now, telemetry)           // rollover / bogged / dry-tank prompts
atmosphere.update(dt, now, telemetry)      // clock, fog, campfires, sky scale
ground safety net                          // if body.y < terrainY - 1.2 → snap to +1.15
landmarks.update(dt, vehicle, atmosphere.night)
styleDNA.update(dt)
waterSystem.update(dt, camera, sunDirection)
fpsGovernor(dt)                             // the governor, §6
tactile.update(dt, now, telemetry)
provingBench/provingHud.update (test mode)
audio.setCameraMode / setWeather / audio.update
tickAudioLab(dt)
terrain.updateFoliage(dt, foliageTrucks)   // our truck + remote trucks push grass
terrain.updateLOD(camera)                  // props + ground chunk LOD
if (mesaField) mesaField.update(camera)    // valley / dune rock tiles
if (michiganField) michiganField.update(camera, dt, vehicle)  // site culling, crates, garage
terrain.updateColliders(truckX, truckZ)    // scenery collider streaming
host: send time-sync every 6 s
ui.update(dt)
lobby → expeditionHUD show/hide
if (hudRefresh >= 0.08) expeditionHUD.update + settingsUI.update   // 12.5 Hz
if (shadowTimer >= governor.shadowInterval) request shadow update
sky.position.copy(camera.position)
if (shouldRender) atmosphere.render(); optimizer.captureRenderStats()
if (hudTimer > 0.1) smooth FPS into window.__fpsSmoothed / __fpsSmoothed
first frame → #boot.classList.add('done')
```

**Physics stepping.** `step = 1 / max(30, settings.physicsHz)` (60 Hz default),
`subSteps = physicsHz >= 55 ? 1 : 2`, `subStep = step / subSteps`.
`accumulator += min(dt, step * 3)`; the loop runs at most **3 ticks**, each doing
`vehicle.beginFrame(); trailer.beginFrame();` then `subSteps × (vehicle.update,
trailer.update, world.step)`. If 3 ticks were consumed the accumulator is zeroed —
deliberately dropping time rather than death-spiralling.

**Hard rules in the loop:** no allocation in hot paths where avoidable; DOM writes
only on their throttles (HUD 12.5 Hz, shadow cadence, FPS 10 Hz); the governor
runs near the end so its measurement includes everything the frame did.

---

## 6. Performance architecture — the native-resolution 60 FPS budget

**Ownership.** `main.js`'s `governor` owns *dynamic* resolution and the quality
ladder. `PerformanceOptimizer` owns the static preset, renderer/composer plumbing
and culling. `QualityManager` owns the player-facing tier. Any two of these
writing the same value is a bug: `optimizer.externalScaleControl = true` disables
the optimizer's own `_autoScale()` so it cannot fight the governor.

### 6.1 Measured baseline (cloud VM, virtualised Apple M4 GPU string)

| metric | value |
|---|---|
| JS subsystem time per frame (canvas hidden) | **0.74 ms** (of 4.99 ms total, 4.25 ms of which is three.js submit in this VM) |
| `world.step` before collider streaming | 14.5 ms |
| `world.step` after collider streaming | 0.08 ms |
| draw calls / triangles at HIGH, post-FX on, 2048 shadows, native 1× | **~525 / 236 300** |
| submitted triangles before the tiled mesa pass | **~595 000** |
| median canvas frame time, before → after the pass | **~359 ms → ~244 ms** |

The MesaField tiling pass removed roughly 60 % of submitted geometry from the
same camera. The VM has no hardware GPU path: `requestAnimationFrame` is pinned
to 60 Hz and a canvas readback stalls ~400 ms, so **this environment cannot
display or measure 60 FPS**. The pass is validated by draw-call/triangle counts,
the submitted-geometry reduction and JS-time accounting; real-hardware frame
rate is unverified.

### 6.2 Governor state (`window.__governor`)

| field | meaning |
|---|---|
| `target` | `60` — one target on every panel |
| `cap` | `pixelBudgetCap()` — `min(2, dpr, sqrt(4.2 MP / viewport))`, floored at 1; a 4K or retina panel cannot ask for 33 MP of fill |
| `floor` | `0.7` — native 1:1 is the floor for any machine that holds 60 FPS there; a fill-bound GPU may render at 0.7× as the last resort (see §6.3) |
| `current` | pixel ratio currently applied |
| `retryAfter` | timestamp before which resolution may not grow again |
| `windowFps[5]`, `smoothFps` | median-of-5 windows decision input |
| `strikes` | consecutive deficient windows while at the floor |
| `degrade` | ladder rung 0…5 |
| `shadowInterval` | seconds between shadow-map refreshes (0.08 s) |
| `lastRungAt`, `goodWindows`, `recoverWindows`, `hzChecks` | hysteresis bookkeeping |

### 6.3 Decision loop (every 0.5 s, wall clock)

1. `fps = frames / windowSeconds`; push into the 5-window ring; `smooth = median`.
   A single bad half-second (shader compile, tab switch) cannot move the median.
2. **Down** if `smooth < 0.92 × target` and above the floor: step `0.2` when
   `fps < 0.7 × target`, else `0.07`; then `retryAfter = now + 4000`.
   From 2× down to 1× this only gives back supersampled pixels. The `0.7` floor
   exists because the ladder can take away shadows and grass but not the pixels:
   on a fill-bound GPU the canvas is the cost, and CSS upscales a sub-native
   buffer for free.
3. **Up** if `smooth >= 0.98 × target`, `current < cap`, `now > retryAfter`, and
   4 consecutive good windows: `+0.04`. The retry delay is what stops the classic
   breathing between two ratios.
4. Applied through `optimizer.scaleResolution(v)`, which resizes the renderer, the
   drawing buffer **and** the post-processing targets together. The composer
   snapshots `renderer.getPixelRatio()` when it is built, so
   `AtmosphereAndPostFX.onResolutionChanged(ratio)` now pushes the ratio into
   `composer.setPixelRatio()` — before this the scene, bloom, grade, sharpen and
   grain passes kept rendering into the old, larger target, and a 2× display paid
   four times the fill the buffer had just given up.
   `scaleResolution()` writes `effectivePixelRatio` only: `settings.pixelRatio`
   stays the player's value, so Settings keeps reporting it and a ladder
   `applySettings()` cannot snap the canvas back to native.
5. **Ladder** escalates only when at the native floor and `smooth < 0.9 × target`
   for 3 windows, at most once per 1.5 s. It restores one rung after 6 windows
   (3 s) at `smooth >= 0.99 × target`. Once resolution is at 1×, image detail
   (post-FX, shadows, foliage, draw distance) is what pays — the canvas is never
   shrunk below native again.

### 6.4 The ladder (`DEGRADE_STEPS`, reversible, never persisted)

| rung | what it sheds |
|---|---|
| 0 | player/profile settings |
| 1 | post-processing off (bloom + film grade + OutputPass) |
| 2 | shadows `HIGH_1024_SOFT`, cadence 0.1 s |
| 3 | `drawDistance 190`, `foliageDensity 0.35`, `particleBudget 80` |
| 4 | `drawDistance 130`, `foliageDensity 0.1`, `particleBudget 30` |
| 5 | shadows off entirely, cadence 0.2 s |

`applyLadder(level)` recomputes the whole rung from a base snapshot (`ladderBase`)
so it is idempotent and reversible, and it **only pushes keys whose value actually
changed** — re-applying identical settings rebuilds grass and re-uploads textures,
which is precisely the hitch a struggling machine cannot afford. Exposed as
`window.__setDegrade(n)` for testing.

Two snapshots exist: `baseline.settings` (the player's own settings, taken before
the high-refresh profile) and `ladderBase` (what the active profile started from).
Rung 0 restores `ladderBase`; the 60 Hz correction restores `baseline`.

### 6.5 Native-resolution profile (applied at boot, every panel)

```js
governor.target = 60        // one target; no 120 Hz chase that starves the buffer
governor.floor = 0.7        // native 1:1 unless the GPU is fill-bound; 0.7x is the last resort
governor.cap = min(2, dpr)  // supersample only while there is headroom
optimizer.externalScaleControl = true
```

Compilation and the three warm-up frames run at 1×; the player's own ratio is
restored under the loader fade. Nothing here is persisted and it never marks the
preset `CUSTOM`, so the Settings panel keeps reporting what the player chose.

### 6.6 Costs removed or throttled for stability

| cost | treatment |
|---|---|
| scenery colliders (2 865 bodies) | streamed in/out inside a **95 m** radius around the truck; re-scan every **10 m** of travel. `terrain.colliderStats = { total, live }` |
| prop horizon | `terrain.viewCutoff` (120–320 m, default 320) instead of a bogus 480–518 m (see trap §21.1) |
| shadow pass | `autoUpdate = false`; requested every `governor.shadowInterval` |
| PMREM environment rebuild | every 8 s **and** only if the sun moved > 0.005 rad |
| material recompile | only when the shadow *sampling type* or enable state changes, not on map-size changes |
| physics catch-up | max 3 ticks per frame |
| HUD DOM writes | 12.5 Hz (0.08 s), FPS text 10 Hz |
| rut stamping | GPU map at a fixed cadence / decals on LOW; batches sent at 10 Hz |
| water surface | 128² quads (32 768 triangles) instead of 200²; mirror refreshed every 90 ms (140 ms on LOW/COZY/ULTRA_LOW); grass hidden from the mirror pass |
| fuel stations | stationary parts baked by material + shadow mode (20 meshes → ~8 per station) and hidden beyond `max(150, viewCutoff)` |
| ground shadow casting | only chunks within `min(140, viewCutoff × 0.55)` m (≈2–6 chunks of 5 408 triangles at the 12.5 Hz shadow cadence), shrinks with ladder rungs 3/4, disabled on `LOW` (`terrain.setGroundShadowRange(0)`). `terrain.lodStats.groundCasters` |
| netcode | state ticks 20 Hz, interpolation delay 110 ms |

---

## 7. Quality system (tiers, presets, settings, persistence)

There are **two** layers and they are intentionally independent:

- `QualityManager` / `QUALITY_PRESETS` — the **tier** (`LOW` / `MEDIUM` / `HIGH`),
  chosen from hardware, cycle with the HUD quality button. Drives fog distances,
  sky segments, shadow type/size, anisotropy, MSAA (construction-time only),
  physics sub-steps.
- `PerformanceOptimizer` / `PRESETS` — the **player-facing preset** (`COZY`,
  `ULTRA_LOW`, `LOW`, `MEDIUM`, `HIGH`), persisted, hot-swapped, editable field by
  field in the settings drawer.

### 7.1 Tier presets (exact values)

| field | LOW | MEDIUM | HIGH |
|---|---|---|---|
| `maxPixelRatio` | 1 | 2 | 2 |
| `antialias` | true | true | true |
| `shadowMapSize` | 1024 | 2048 | 2048 |
| `shadowType` | PCF | PCFSoft | PCFSoft |
| `shadowRadius` | 1 | 3 | 4 |
| `physicsSubSteps` | 1 | 2 | 3 |
| `fixedTimeStep` | 1/60 | 1/60 | 1/60 |
| `solverIterations` | 8 | 12 | 16 |
| `enableGpuMudRuts` | false | true | true |
| `enableCanvasTracks` | true | true | true |
| `particleBudget` | 0 | 140 | 420 |
| `anisotropy` | 1 | 8 | 16 |
| `fogNear / fogFar` | 30 / 210 | 50 / 400 | 70 / 540 |
| `skySegments` | 16 | 32 | 48 |
| `toneExposure` | 1.0 | 1.0 | 1.05 |

`detectQualityTier()`: coarse pointer → LOW; discrete GPU (`rtx|gtx|radeon rx|arc
a|apple m[1-9]|geforce` and not integrated) → HIGH; integrated → cores ≥ 8 &&
memory ≥ 8 ? MEDIUM : LOW; ≥ 8 cores and ≥ 8 GB → HIGH; else MEDIUM.

### 7.2 Optimizer presets (exact values)

| field | COZY | ULTRA_LOW | LOW | MEDIUM | HIGH |
|---|---|---|---|---|---|
| `pixelRatio` | 1.25 | 1 | 1 | 1.25 | 2 |
| `shadows` | MED_1024 | off | LOW_512 | MED_1024 | HIGH_2048_SOFT |
| `postProcessing` | true | false | false | false | true |
| `mudDeformMode` | GPU_512 | MATH_ONLY | DECALS | GPU_512 | GPU_1024 |
| `foliageDensity` | 1 | 0 | 0.25 | 0.6 | 1 |
| `particleBudget` | 200 | 20 | 60 | 150 | 520 |
| `terrainSegments` | 128 | 64 | 96 | 128 | 192 |
| `drawDistance` | 260 | 110 | 170 | 240 | 350 |
| `fpsCap` | 60 | 30 | 60 | 60 | 0 |
| `physicsHz` | 60 | 45 | 60 | 60 | 60 |
| `anisotropy` | 4 | 1 | 2 | 4 | 16 |
| `solverIterations` | 12 | 6 | 8 | 12 | 16 |

`pixelRatio` resolves as `min(deviceRatio, preset.pixelRatio)`; the governor never
goes below native 1×. `deviceRatio()` clamps the reported DPR to 0.75–3.

`SHADOW_MODES`: `off` (0 px), `LOW_512` (PCF), `MED_1024` (PCF),
`HIGH_1024_SOFT` (PCFSoft), `HIGH_2048_SOFT` (PCFSoft, the HIGH preset — enough
for cliff edges at a quarter of the 4096 memory and fill), `HIGH_4096_SOFT`
(retained for manual selection only).
`MUD_MODES`: `GPU_1024` (2048 stamp map), `GPU_512` (1024), `DECALS`, `MATH_ONLY`.

### 7.3 Player settings (`PLAYER_DEFAULTS`, stored alongside the preset)

`inputMode` (`auto|keyboard|touch`), `steeringStyle` (`wheel|arrows|tilt`),
`transmission` (`manual|auto`), `steerSensitivity`, `steerCentering`, `touchScale`,
`hudOpacity`, `invertOrbitX`, `invertOrbitY`, `masterVolume`, `engineVolume`,
`ambienceVolume`, `timeOverride` (`auto|dawn|golden|overcast|snow|night`),
`autoScaleResolution`.

### 7.4 Persistence and sanitisation

- Storage key: **`INORLD_SETTINGS`** (`localStorage`), JSON of the whole settings
  object. Written on every persisted `applySettings`; `loadStoredSettings()`
  merges over the recommended set and **sanitises**: `pixelRatio` 1–2,
  `drawDistance` 100–350, `foliageDensity` 0–1, `fpsCap ∈ {0,30,60}`, numbers
  coerced, unknown keys dropped. A corrupted store cannot brick the game.
- `applySettings(partial, { persist = true, markCustom = true })`; passing
  `preset` swaps every preset field. Internal callers always pass
  `{ persist: false, markCustom: false }` so automated quality changes never look
  like the player's choice.

### 7.5 Hardware detection

`readGpuString()` reads `WEBGL_debug_renderer_info.UNMASKED_RENDERER_WEBGL` on a
throwaway canvas and loses the context. `detectHardwareTier()` classifies
software (`swiftshader|llvmpipe|software`) → ULTRA_LOW; mobile UA or coarse
pointer → Apple with ≥ 6 cores ? LOW : ULTRA_LOW; NVIDIA / Radeon ≥ 8 cores /
Apple ≥ 8 GB → HIGH; Intel/Mali/Adreno → MEDIUM or LOW; else HIGH/MEDIUM by
cores and memory. Result cached on `window.__inorldHardware`.

---

## 8. Rendering and visual stack

Order of ownership for "how it looks": `QualityManager` (tier) →
`PerformanceOptimizer` (preset) → `OverlandStyle` (tonemap/fog presets) →
`StyleOverhaul` (palette/materials/water) → `StyleDNA` (region grading) →
`AtmosphereAndPostFX` (sky, sun, fog, post chain).

### 8.1 Sky and environment

- Sky: the 600-unit boot dome is hidden, and `AtmosphereAndPostFX` adds the
  three.js `Sky` scattering dome (scaled 900) which `StyleOverhaul` now leaves
  visible. Its turbidity/Rayleigh/Mie uniforms follow the day phase.
- `AtmosphereAndPostFX` **replaces** `scene.fog` with `THREE.FogExp2` in its
  constructor. Height-based density:
  `density = baseFogDensity × fogScale(0.34) × heightFactor(1 - (camY-4)/90, clamped 0.35–1.4) × (1 - discovered×0.1)`,
  floored at `1.45 / viewDistance` so the draw-distance cut stays hidden; snow
  multiplies by 1.3.
- Environment lighting: PMREM from a private `Sky` scene, 8 s cadence, skipped
  while the sun direction has moved less than 0.005 rad. Reflection strength is
  applied **per material** (`envMapIntensity` 0.25 rough / 0.8 metal), because
  three r160 predates `scene.environmentIntensity`.
- Day cycle phases (dawn/golden/overcast/night) blend sun colour/intensity,
  hemisphere, fog, exposure and bloom strength. Campfires are point lights with
  flicker + ember billboards; `setHeadlights` adds spots and lamp faces (no beam geometry);
  photo mode (`P`) free-fly + DOF + watermark.

### 8.2 Post chain

`EffectComposer` with a half-resolution `UnrealBloomPass` (its `setSize` is
overridden to 0.5× and a 64 px floor), a grade pass, a sharpen pass and an
`OutputPass`. The sharpen is a nine-tap unsharp mask (`SHARPEN_SHADER`,
`uStrength` 0.9) whose amount is gated by local contrast, so haze and flat paint
keep their gradients; `uTexel` comes from `renderer.getDrawingBufferSize()` via
`_syncSharpenTexel()` on every resize so the radius holds at any DPR. Bloom
radius is 0.32 and phase/region strengths stay below 0.16 — a wide bloom halo
bleeds across the faceted silhouettes the style depends on. Disabled
entirely (`composerEnabled = false`) on LOW tiers, when `postProcessing` is false,
in the high-refresh profile, at ladder rung ≥ 1, and in photo mode's raw mode.

After `OutputPass`, `FILM_GRAIN_SHADER` adds film grain (0.012, heavier in the
shadows, re-seeded from the clock each frame) and half an 8-bit step of dither.
It has to sit after tone mapping and the sRGB encode: grain is a display-space
artifact, and the dither is what stops the sky's smooth scattering ramp
quantising into visible bands. Bright sky is deliberately kept clean.

**Ground contact.** `OffroadVehicle._buildContactShadow()` adds the shade a
shadow map cannot: the map answers whether the sun reaches a point, not how much
of the sky the chassis blocks. A soft alpha ellipse (radial canvas gradient,
`fog: false`, polygon offset, no depth write) is placed on the average of the
grounded wheel contact patches, laid on the averaged ground normal and turned to
the heading, smoothed in position and normal so it does not skate over facets and
faded/spread as the truck leaves the ground. It is wider than the body so the
penumbra shows beyond the tyres, and it is the one contact shadow that still
works on LOW.

### 8.3 Water

`Water` from three addons with a code-generated 256² crossing-wave normal map, a
192² (128² on low tiers) mirror target, a throttled mirror pass (45 ms / 90 ms),
grass layers hidden from the mirror, a baked `aDepth` attribute for shallow tint,
shore alpha ramp and moving foam. The scene's simple water plane from
`TerrainSystem` is hidden.

### 8.4 Ruts

`RutSystem` owns a top-down stamp render target (2048 on GPU_1024, 1024 on
GPU_512) with max-blending blobs per grounded wheel, sampled by the terrain
material in vertex (displacement) and fragment (darkening/compression). On LOW it
emits quads along each tyre path instead; on MATH_ONLY the physics sinkage stays
and nothing is drawn.

### 8.5 Style

`StyleDNA`: region palette grading per frame (`fog.color`, hemisphere colour,
bloom strength, tone exposure). The toon ramp and ink hull are dormant — the
truck and props keep the PBR materials they were built with.
`StyleOverhaul`: the shared palette, `pbrShade()` (smooth Standard materials with
their authored roughness/metalness/maps and a per-material `envMapIntensity`),
the terrain detail grain, distance + height fog and water as a depth colour ramp.
`OverlandStyle`: ACES filmic tone mapping, four presets
(`GOLDEN_MEADOW`, `ALPINE_NOON`, `ALPENGLOW_SUNSET`, `STORM_CONVOY`) cycling with
`Y`, global `wetness` / `snowLine` uniforms. Tone mapping is
**`ACESFilmicToneMapping`**: PBR and the physical sky produce values above 1 and
need a highlight roll-off. Lighting is key-dominant so shadows read
(`sunIntensity 2.9`, `hemiIntensity 0.5` at golden hour). The visible sky is the
physical `Sky` shader, carrying a cloud deck drawn inside that shader
(`_installCloudDeck`: a tileable noise field in spherical coordinates, faded out
just above the horizon, tinted from the sky's own radiance so it is white at noon
and near-black at night; each phase owns a `cloudCover`). The deck self-shadows:
the field is sampled a second time, offset along the sun's azimuth, so the edge a
cell turns into the light is bright and the lee side falls into its own shade,
bases are darker than tops, and the lift toward white scales with the sky's own
luminance so a night deck stays dark. The painted cloud dome was retired.

**The clock owns the look; a preset is a latch.** `AtmosphereAndPostFX`'s four
phases (`dawn`, `golden`, `overcast`, `night`) carry their own sun, ambient, fog,
exposure and sky scattering. Booting into a latched preset was a bug: the cycle
kept moving the sun while the lights stayed golden, so night rendered as dusk.
`OverlandStyle` therefore records `GOLDEN_MEADOW` without locking at boot, `Y`
locks a preset, and any time-of-day change (`setTimePreset`, `setDynamicCycle`)
calls `clearStyleOverride()`.

**One country, four lights.** The region palettes in `WorldAtlas.REGIONS` are all
sandstone now — the canyon is the reference and the meadow, ridge and coast are
the same ground under a different sky (exposure, fog, sun tint). `applyStylePalette`
tints every region ground into the same warm family, the terrain paint lerps 74 %
toward it (32 % on trails), and the only cool note left is the sea. Snow is gated
to the alpine region instead of any ground above 30 m, which had been dusting the
meadow's hills white. If you add a region, give it a sandstone-family ground or
the map will read as two games stitched together.

**Two rendering paths, one look.** `LOW`/`MEDIUM` and any governor rung that
sheds post-processing draw straight to the canvas: no grade, no sharpen, at a
pixel ratio of 1×, the lowest the governor now uses. Two things therefore live outside the
composer. (1) Grade chroma moved partly into the baked palette: `saturate()`
raises `BIOME_COLOURS` and every region ground tint by 1.15 in
`applyStylePalette` (guarded, once), and the grade pass runs at 1.24 instead of
1.3. Measured on canyon sand: graded chroma 94.5 → 96, ungraded 70.2 → 79.4.
The grade is `saturation 1.06 / contrast 1.04 / lift 0.02`: the reference look is a
bright pastel diorama, and the earlier 1.24 saturation on gold albedo pushed the
field into mustard and left orange slivers for grass. The unsharp mask runs at
0.5 with an edge gate from 0.003 — at 1.15 it drew dark halos around every
pebble and blade. Brightness comes from the light rig instead: sun 2.2 / hemi
1.9 / exposure 1.45. Authored haze is multiplied by 0.8 in
`AtmosphereAndPostFX.update` — at full strength a 300 m butte was a pale ghost —
while the `0.6 / max(viewDistance, 240)` floor still hides the draw cut. The sky
dome's phases are desert values (deeper zenith, 44–46 % cloud) with a 10th-power
sun glow at 0.42, so golden hour has a light source in frame. Ground colour
carries two baked break-up bands: fine grit ±3 % and a broad mottle ±4 % at
~125 m, because one 2 % grain left the sand as a single brown swatch. A baked
vignette in the same grade pass darkens the corners to 0.86 without tinting, so
the frame reads centred and a soft upscaled edge is less obvious.
(2) The fog floor is `0.6 / max(viewDistance, 240)`: at the low preset's 130 m
draw the old `0.6 / viewDistance` was 0.0046 and turned the mesas into 85% haze
by 200 m; the cap keeps the draw cut hidden without erasing the country. Never
make the floor depend on draw distance again without checking LOW. The visible sky is the atmosphere's `Sky` shader and its cloud
deck, not `StyleOverhaul`'s painted dome: `SKY_PHASES` and its `onBeforeRender`
easing are dead code kept out of the render path.

**Film-like basics before stylisation.** The composer's half-float target asks for
4× MSAA (off on `LOW`): the canvas `antialias` flag never applied to a frame drawn
through a composer target, so every ridge, tyre and pine edge was aliased. The
terrain bakes ambient occlusion into its vertex colours — each vertex darkened by
how far it sits below the average of a ±2 and ±6 cell neighbourhood — because a
heightfield has no self-shadowing and every wash bottom used to receive as much
sky as a ridge top. It also carries a tangent-space normal map derived from a
tileable value-noise height field (`_buildDetailNormalTexture`), which is what
gives the ground grain under a grazing sun that an albedo map alone cannot.
`shadowRadius` is 2 (MEDIUM) / 2.5 (HIGH) so a 4.7 cm shadow-map texel keeps the
tyre-to-ground contact instead of blooming into a soft blob. Water dims with the phase in `WaterSystem.update` — the authored
turquoise is a linear-space multiplier, so night needs a few percent, not a
quarter, to stop the lake glowing.

**Depth pass.** Three things were making the ground read as painted-on, and all
three are paid for outside the frame loop. (1) *The ground casts shadow.* A
heightfield is the largest caster in the scene and the shadow map never saw it,
so a knoll or the foot of a butte threw no shade while every pine did.
`TerrainSystem.updateLOD` gives `castShadow` to the chunks that can reach into
the sun's 96 m box (`min(140, viewCutoff × 0.55)` m), and the material sets
`shadowSide = FrontSide` because the ground is a single sheet with no underside
— three renders back faces into the depth map by default, which would write
nothing. `sun.shadow.normalBias` went 0.035 → 0.06 for the 4.9 m facet grid.
This is the only change in the pass that touches frame time: a few thousand
triangles of depth at the existing 12.5 Hz cadence, automatically smaller as
the governor's draw distance falls, and zero on `LOW`. (2) *A wide occlusion
ring.* The baked AO sampled ±2 and ±6 cells, so a valley floor 20 m below its
rims measured level against its neighbours and received as much skylight as the
ridge above it. A third ±14 cell (69 m) ring at 0.012/metre, capped at 18 %,
gives landforms their own shade. Baked, free. (3) *Aerial perspective.* One fog
colour for every heading made each ridge the same flat paste;
`AtmosphereAndPostFX._applyAerialPerspective()` (called from `render()`, after
`StyleDNA` has written its regional fog colour) multiplies that colour by a
direction-dependent tint — warm and brighter into the sun, cooler away from it,
scaled by sun intensity and killed by rain. Three multiplies per channel; the
previous frame's tint is divided back out first so it cannot compound. No pass,
no draw, no shader change.

---

## 9. World: atlas, terrain, props, colliders

### 9.0 WebAssembly terrain core

Generation's inner loops run in `src/wasm/terrain-core.wasm`, compiled from
`wasm/assembly/terrain-core.ts` with AssemblyScript. Rebuild with
`npm --prefix wasm install && npm --prefix wasm run build` (≈5 KB output, committed;
the runtime never needs the toolchain).

**What is in the module.** The seeded `mulberry32` → permutation table → 2D
simplex generator, the fBm octave stack, the baked heightfield occlusion
(16 + 8 samples per vertex), and the trail-corridor field — for every grid
vertex, the nearest resampled waypoint leg of every trail and road, the
inverse-distance blend of their graded heights and widths, and eight diffusion
passes over the corridor. They are pure f64 maths over flat arrays — the
innermost loops of a 2 km boot — and they are called through
`TerrainCore.makeNoise()` / `TerrainCore.bakeAO()` / `TerrainCore.buildTrailField()`
(the last wrapped by `src/TrailField.js`).

**Hypotenuse is part of the contract.** The corridor search measures
point-to-segment distance. `Math.sqrt(a*a + b*b)` is *not* `Math.hypot`: it
overflows near 1e200 and rounds differently on about a third of the inputs this
domain produces (749 675 of 2 000 000 sampled pairs), and a different distance
grades a different road. `TrailField.hypot2` reimplements the engine's own
scale-then-root algorithm, both backends call it, and
`tests/wasm-trailfield.test.mjs` asserts it matches `Math.hypot` bit for bit —
so the world no longer depends on which browser's `Math.hypot` is in the room.

**What is deliberately not in the module.** The DOM and HUD, three.js/WebGL,
WebAudio, WebRTC, the cannon-es solver and `OffroadVehicle`'s controller. Those
are browser and library surfaces, not compute: drawing a frame or touching an
element needs a JS host, and invariant 2 protects the vehicle physics.

**Bit-parity is the contract.** `tests/wasm-terrain.test.mjs` asserts
`Object.is` equality (not a tolerance) between the module and `Noise.js` for
1 000+ noise samples per seed over five seeds, four fBm octave counts, a full
417² heightfield and the complete baked-colour grid. `tests/wasm-trailfield.test.mjs`
does the same for all four corridor grids (`distance`, `height`, `coreHeight`,
`width`, 18 769 values each) over three synthetic networks — including duplicate
waypoints, whose zero-length legs both implementations must skip — and checks
the two refusals. Through the real build, a `?nowasm` load and a wasm load
produce identical FNV hashes of `heights`, `biomeGrid`, `waterGrid`, `slopeGrid`
and `meshColors` (`ce596164 / 6d84f29e / 8659e3b4 / 8f15211e / eac02f2d`). Two
clients — one with wasm, one without — therefore agree on the ground, which is
what invariant 11 requires.

**Cost, measured** (`tests/wasm-bench.mjs`, this VM, Node 24): fBm 400 000
samples of 4 octaves 72.5 ms → 62.1 ms (×1.17); the occlusion sweep over the
shipped 417² grid 76.4 ms → 14.1 ms (×5.43); the corridor field over the same
grid with an 11-path / 429-leg network 187.1 ms → 87.0 ms (×2.15); all results
bit-identical. Measured again in the real build on the shipped valley network
(417², 11 paths, 601 legs): 220.7 ms → 108.3 ms (×2.04), three wasm runs within
0.6 ms of each other. The corridor sweep is the pass that scales worst in JavaScript,
because its cost is O(vertices × legs) — a real world's network has several
times those legs, and the whole sweep now also finishes inside one task instead
of yielding between grid rows. The module has one import (`env.abort`, supplied
by the loader) and no allocator use on the hot path: the occlusion grid and the
corridor legs are copied through preallocated scratch buffers, so there is no
`__new` per vertex and no boundary crossing inside a loop.

**Failure is not fatal.** A missing, blocked, unsupported or HTTP-error module
makes `terrainCore` `null`; `TerrainSystem` then uses the JS reference and the
world is the same one, built more slowly (`terrain.noiseBackend` and
`terrain.trailFieldBackend` report `'wasm'` or `'js'`).

### 9.0b Rust/Rapier simulation core (`wasm/core-rust/`)

Stage 1 of the Wasm-core migration, and **not wired into the game**: the
browser still runs `cannon-es` and `OffroadVehicle.js` exactly as before. What
exists is a solver-backed core that builds and is tested on its own, so the
next stage has something real to port onto rather than a scaffold.

**What is in it.** `wasm/core-rust/src/lib.rs` (~560 lines) compiled with
`cargo build --release --target wasm32-unknown-unknown` into a 728 KB module
with **no imports** — no wasm-bindgen, no JS glue.

- **Solver:** Rapier 0.22, not hand-written rigid-body code. It owns the world,
  the heightfield collider built from the same samples the JS terrain holds,
  the chassis body and the ray casts.
- **Controller:** a 1:1 lift of `OffroadVehicle`'s TUNE constants and
  `DefenderDrivetrain`'s R380/LT230 ratios — four raycast struts with
  compression/rebound damping, the 30 Hz shaft-speed low-pass and speed clamp,
  anti-roll coupling, the per-corner support ceiling, the 4.2 L torque curve,
  final drive and efficiency, steering authority falling with speed, lateral
  grip saturated at the friction circle (about the wheel's own axle line, or
  the truck cannot steer), brake and handbrake torque, rolling resistance and
  tyre-pressure grip scaling.
- **Loop:** fixed 1/60 stepping with the same 3-tick cap and deliberate time
  drop as `main.js`, input buffering, and a per-tick safety net that refuses NaN
  and a chassis that has fallen through the world.
- **Zero-copy bridge:** the host writes its heightfield into
  `height_scratch_ptr()` (512² f32), calls `init_world(ptr, rows, cols, span)`,
  then per frame `set_input(...)` → `step(dt)` → reads `state_ptr()` as a
  `Float32Array` over linear memory: 24 header floats (translation, quaternion,
  linear/angular velocity, forward axis, signed speed, rpm, gear, throttle,
  steer, ticks this frame, range, friction) plus 4 wheels × 8 (contact,
  compression, strut length, normal force, slip, spares).

**Measured** (`node tests/wasm-core.test.mjs`, 26 checks, all passing; Rapier
module, flat 129² heightfield). These are numbers, not parity claims — there is
no comparison against the JS/Cannon build yet:

| metric | value |
|---|---|
| settle height | 0.983 m (JS `comHeight` is 0.98) |
| static strut compression / corner load | 126 mm / 4 288 N |
| 5 s full throttle from rest | 13.06 m/s (47 km/h), 43.1 m travelled, 0.01 m lateral drift |
| 100 s of stepping (6 000 ticks) | 44 ms in Node, no NaN, no trap |
| assertions | settle, 4-wheel contact, drive, steer, brake, 12 % climb, torque curve, total ratio, low range, height query |

**What is NOT done — this is not a completed migration.** The trailer and its
joint, winch forces, prop/bridge/crate colliders, CTIS and fuel, mission state,
the network state packing, the audio-worklet DSP, the
`writeInputs → step → syncThree → render` host bridge, the golden-trace parity
tuning (<5 % steady-state speed and settle drift), the browser drive test and
the JS-footprint cutover are all still ahead. Two bugs found while building the
first slice are recorded here because they cost real time: Rapier keeps user
forces until `reset_forces()` (the struts compounded every tick and launched the
truck 800 m), and `nalgebra`'s `Isometry * Vector` rotates without translating
(every strut was cast from the world origin, so no wheel ever touched ground).

**Build.** `npm --prefix wasm run build:core` (or `wasm/core-rust/build.sh`);
needs rustup and `rustup target add wasm32-unknown-unknown`. The toolchain is
build-time only — `wasm/core-rust/dist/inorld_core.wasm` is committed and the
headless test reads that artifact.

### 9.1 Atlas (`WorldAtlas.js`)

Authored in a 640 m design space, multiplied by **`WORLD_SCALE = 3.2`**:
`WORLD = { size: 2048, half: 1024, waterLevel: 1.1 }`.

Four regions, each with `bounds`, `palette` (ground, groundAlt, accent, fog,
skyTint, sunTint, ambient, exposure, bloom). The legacy `shape(h, x, z)` modifiers remain
in the atlas data, but the replacement terrain below owns the final landforms:

| id | label | mood | bounds (design space) |
|---|---|---|---|
| `meadow` | Wildflower Meadow | late dusk | x −320…40, z −170…60 |
| `canyon` | Red Rock Canyon | golden hour | x 40…320, z −170…120 |
| `alpine` | Alpine Ridge | late afternoon | remaining north/east |
| `coast` | Coastal Flats | high noon | remaining south/west |

`regionAt(x, z)` returns the region owning the point (used by `StyleDNA`, the
surface classifier and Landmarks). Roads are polylines (`id`, `name`, `kind`,
`width`, `points[]`), e.g. `highway` *Valley Highway* 6.5 m wide; the grader
flattens a corridor along them and Landmarks lines them with poles/signs.
`WATCHTOWERS`, `GAS_STATIONS`, `SIGNS` are placed on the network.

### 9.1b Worlds (`Atlas.js`, `DuneAtlas.js`, `MichiganAtlas.js`)

Three countries share one 2 km heightfield. `Atlas.js` picks one **before the
terrain is generated** and re-exports that world's data under the names every
system already imported from `WorldAtlas.js`, so `TrailAtlas`, `MissionManager`,
`Landmarks`, `MesaField`, `PointsOfInterest`, `StyleDNA`, `StyleOverhaul` and
`TerrainSystem` never learned there was a choice.

| id | label | regions | roads | seed |
|---|---|---|---|---|
| `valley` | Highland Valley | meadow / canyon / alpine / coast | 9 | `20261113` |
| `dunes` | Dune Sea | erg / saltpan / escarpment / oasis | 7 | `704214` |
| `michigan` | Black River, Michigan | smithville / farmland / lumber / northwoods / industry / dam | 10 | `219845` |

Selection is `?map=dunes` or `?map=michigan`; anything else (including no parameter) is the valley,
so an old link or a co-op invitation lands where it always did. The lobby's
**EXPEDITION MAP** buttons reload with the parameter — the world is built at
module load, and rebuilding 2 km of heightfield in place would be worse than a
reload. `mapIdFromSearch()` ignores unknown ids.

A world is **data** (`REGIONS` with `bounds`, `palette` and an optional `ground`
surface descriptor, `ROADS`, `WATCHTOWERS`, `GAS_STATIONS`, `SIGNS`) plus an
optional **`WORLD_DEF`** for the parts that are code:

| key | effect in `TerrainSystem` |
|---|---|
| `baseHeight(ctx, x, z)` | replaces `_baseHeight`; `ctx` carries `noiseA…D`, `fbm`, `smoothstep`, `lerp`, `WORLD_SCALE` |
| `riverZ` / `riverHalfWidthAt` / `bogCentre` | replace the valley's river and bog; the dune sea returns `1e6` so no ford, bank trail or river carve runs |
| `localTrails` | the two unmarked tracks, authored in world metres (the valley's loop and spur stay in the default branch) |
| `unmarked` | ids the grader links into the network |
| `bankTrail` | `false` drops the River Run bank path |
| `trees` / `sandTrees` | scatter budget; the valley's scatter sequence is untouched because no `random()` is drawn when `sandTrees` is 0 |
| `spawn` | `{ trail, at }` — a named trail and a resampled waypoint index |
| `corridorPad` / `corridorScale` / `corridorCore` | how far a graded track's shoulder ramps — `width × scale + pad` (valley default `width + 5`) — and how much of it stays flat, `corridorCore` as a fraction of that width (valley `0`) |
| `maxCut` | deepest a track may be cut into the ground; waypoints are raised to that floor and re-graded |
| `surfaces` | per-biome physics override, merged once over `BIOMES` for this world only (the dune sea's sand) |
| `mesaFreeRegions` | region ids where `MesaField` may not stand a butte (or its oversized box collider); the dune sea excludes `erg` so an open-dune face is never blocked by scenery |
| `riverGate` | `false` skips the ruined gatehouse `PointsOfInterest` places at the haul's delivery zone (the dune sea's relay is on a dry rim road) |
| `anchors` | authored winch posts `[{ x, z, yaw? }]` in world metres, added to `terrain.winchAnchors` in the same non-colliding form as a route marker |
| `missions.haul` | replaces the valley's mill-and-bridge haul: `{ id, label, pickupLabel, pickupName, pickupRadius, dropLabel, dropName, dropRadius, sites: { pickup, drop }, loadToast, convoyToast, deliverToast, completeToast }`; optional `structure: 'bridge'` plus `span: { length, width, deckLift }` builds a real plank span over water instead of the dune relay mast |
| `clearings` | settlement pads `[{ x, z, r, height? }]` flattened toward one height before the trail corridor is graded; trees and boulders are kept out of them |
| `surfaceZones` | patches `[{ x, z, r, surface }]` (wet fields, a known mud hole, a sand blow) applied in the classifier off the graded trail |
| `fordFloorAt(x, z)` | per-point crossing height; a bridge deck returned here pins the graded approach to the deck instead of the stock `FORD_FLOOR`. Undefined falls through to the valley's 0.85 m ford |
| `towerStyle` / `ruins` | `towerStyle: 'timber'` keeps the mission's wooden lookout instead of wrapping it in a castle keep; `ruins: false` skips the valley's ruin fields |

Region palettes also carry optional `snowLine` and `sage`, which replaced the
`region.id === 'alpine'` / `'meadow'` checks in the ground paint; a region with a
`ground` descriptor (`base`, `steepAbove`, `steep`) is classified by it instead
of by id.

**Dune Sea.** A warped transverse dune field (5–11 m crests every ~230 m along
the wind gradient), a dead-flat hardpack salt pan for top-gear runs, a stepped
basalt rim climbing 12 → 46 m, and a 5 m-deep lake with a loop road around it.
The Erg Highway crosses the map north-south and is dry end to end; the lake loop
fords a 0.21 m shallows. Scrub is 900 trees instead of 9 000 and only on sand.

**Driving pass (measured).** The first build was undrivable in two ways, both
fixed by terrain rather than physics:

* *Dune faces were walls.* At 1.6 warp / 30 m spacing the field cut 59 % faces
  (30°) while a sunk tyre on sand holds about 0.36 — the truck spun all four
  wheels and stopped dead. The field now uses a 0.35 warp, 72 m spacing and a
  1.9 crest exponent with 5.2 + 5.8 m of grain: field grade p50 8 %, p90 17 %,
  p99 23 %, max 33 %, and a 10 m face is climbable with a run-up (159 m of
  face and crest at 41 km/h average, 75 km/h peak, no stalls).
* *The trails were slot canyons.* A graded line over 10 m dunes sits up to 6 m
  under them, and the valley's 5 m shoulder turned that into a 76 % wall beside
  the   carriageway. The dune world asks for `corridorPad 14`, `corridorScale 1.6`,
  `corridorCore 0.5` (a 24 m shoulder, flat over the inner half) and
  `maxCut 2.4`, then re-grades the raised line so the 0.20 grade promise still
  holds. Shoulder relief 6 m to either side of any centreline is now ≤ 1.1 m,
  and no route reports a slot. `maxCut` still does work of its own: without it
  the Erg Highway cuts 3.9 m at two crests instead of 2.4 m.

**The dune sea's haul.** There is no timber and no river here, so the same two
zones do a different job: `WORLD_DEF.missions.haul` moves the pickup to the Pan
Fuel Dump (`700, 22`, on Pan Boulevard) and the delivery to the Black Rim Relay
(`320, 532`, on Rim Road), renames every toast, and swaps the mill/bridge
geometry for a fuel tank with a drum stack and a leaning, unpowered pylon. Two
loads light the mast. The valley builds the mill and bridge exactly as before:
without a `missions.haul` block the `TIMBER_KIT` defaults apply. The save key is
per world (`INORLD_EXPEDITION` for the valley, `INORLD_EXPEDITION_dunes` here),
so a lit relay never appears over a river bridge.

**Winch line and open erg.** `WORLD_DEF.anchors` places seven posts across the
open erg (`x −720…−240`), authored as `WINCH_LINE` and signed `WINCH LINE` at its
east end, so a truck that digs in on a crest has something to hook on instead of the reset
key. `WORLD_DEF.mesaFreeRegions = ['erg']` keeps `MesaField` out of the sand sea:
no butte, and no 16 m box collider on an otherwise driveable face — that was one
of the two faces the restart study could not crest at any pressure. The other,
the 39 % pitch, is unchanged terrain: this pass does not re-grade the field, and
the winch line covers the crossing rather than that exact spot.

**Fuel.** A fourth station, Redwater Fuel (`-560, -640`), sits on the lake shore:
the loop is 1.5 km from the nearest pump, so a lap and the spur home used to be a
walk.

**Black River, Michigan.** An original, approximate low-poly reconstruction of
SnowRunner's first region: Smithville and its garage south of the river, muddy
farmland in the south-west, lumber hills north-west, the northwoods above the
river and the factory/dam bench in the east. The river is the spine of the map:
2048 m wide like the others, one meander (`riverZ`), 26–33 m of water and 0.95 m
deep away from the crossings. `POIS`, `UPGRADES` and `BRIDGES` are exported by
the atlas and read by `MichiganField` and `TrailAtlas`; the valley and dune sea
receive empty lists, so no consumer changed for them.

* **Three permanent crossings.** Mountain Bridge (`-300`), Wooden Bridge (`60`)
  and the Smithville Dam (`620`) are authored in world metres with a deck height
  and a length. `WORLD_DEF.fordFloorAt` returns that deck for any approach inside
  the crossing, and `TerrainSystem` pins the graded trail to it instead of the
  0.85 m ford. The terrain then keeps the corridor above the carve, so the bridge
  deck lies flush on the roadway and no special collider is needed. The decks
  themselves follow the finished ground and carry piers and rails.
* **The Old Bridge is the haul.** No trail crosses there: the farm road ends at
the south abutment (`-620, -56`) and the span is 96 m of river. Two plank loads
from the Lumber Mill build it — see §16 — and it is the only crossing with a
physical deck collider.
* **The town is a service point.** `MichiganField` merges each settlement into a
    few meshes and culls the whole site past 520 m. The garage tops a parked
  truck up by 25 L on a 25 s cooldown (there is no damage model to reset, so it
  does not claim a repair); its gas station also refuels. Upgrade crates persist
  in `INORLD_UPGRADES_michigan`, and the two that carry an accessory
  (`snorkel`, `roofRack`) fit it through the existing `vehicle.setAccessory()`.
  No engine or suspension numbers are touched.
* **Measured after the build.** Spawn `(-60.0, 6.61, -218.0)` on the town
  straight; every trail leg ≤ 8.1 % (worst: dam approach); the three bridge
  centres are dry at deck (`5.60 / 5.80 / 8.60`), so a crossing is a drive, not
  a ford; the river outside the crossings is 0.95 m deep; the farm surface reads
  `mud`, town `hardpack`. The Old Bridge deck computes to `6.23` from
  `max(south 4.39, north 5.73) + 0.5`, an 11.5 % ramp over 16 m.

Sand is **per world**. `BIOMES.sand` keeps the valley's original 0.46 grip / 380
viscosity / 0.075 roll resistance — the surface the valley's river banks and
canyon floor were graded against — and the Dune Sea opts into a looser one with
`WORLD_DEF.surfaces.sand` (0.58 / 200 / 0.045). Measured cause on this map: at
0.46 and 380 the truck lost a 17 % cross-slope at 21 km/h in fifth and could not
restart on a 23 % face at any pressure. Sand is still the loosest surface on
either map (trail 0.88, hardpack 0.92).

Route audit after the pass (autopilot drive, dry weather, 22 psi, 4H auto):

| route | length | average | peak | stalls | worst grade |
|---|---|---|---|---|---|
| Rim switchbacks (waypoint follower) | 513 m | 24 km/h | 46 km/h | 0 | 9.5 % |
| Pan Boulevard | 1 095 m | 73 km/h | 99 km/h | 0 | 6 % |
| Redwater Loop | 1 549 m | 45 km/h | 58 km/h | 0 | 5 % |
| Erg Highway | 1 066 m | 73 km/h | 85 km/h | 0 | 11 % |
| Highway climb to the rim | 647 m (34 m up) | 60 km/h | 66 km/h | 0 | 20 % |
| Rim Road | 640 m (34 m up) | 48 km/h | 55 km/h | 0 | 9 % |

**Restarting on a face (measured).** Those routes all use momentum. This test
starts the truck at rest **on** the face: the eight steepest erg faces (a
23–24 % sustained 20 m section, 15–17 % under the tyres at the start, 4–10 m of
climb to the crest), brake held through a 2 s settle, then full throttle for
12 s and no steering. Each face is driven once per setup, from the same spot.

| setup | crests | speed @ 1.5 s | speed @ 3 s | stalled |
|---|---|---|---|---|
| 4H auto, 22 psi (stock) | 1 / 8 | 3.3 km/h | 10.6 km/h | 5.1 s |
| 4L auto, 22 psi | 1 / 8 | 6.0 km/h | 12.2 km/h | 5.7 s |
| 4L manual 2nd, 22 psi | 1 / 8 | 4.8 km/h | 10.1 km/h | 5.5 s |
| 4L auto, 18 psi | 1 / 8 | 7.7 km/h | 15.2 km/h | 6.2 s |
| 4L auto, 14 psi | 6 / 8 | 9.6 km/h | 19.2 km/h | 2.1 s |
| 4H auto, 10 psi | 6 / 8 | 5.7 km/h | 20.5 km/h | 2.1 s |
| 4L auto, 10 psi | 6 / 8 | 11.7 km/h | 23.8 km/h | 2.1 s |
| 4L manual 2nd, 10 psi | 6 / 8 | 9.4 km/h | 20.9 km/h | 2.9 s |
| 4L manual 1st, 10 psi | 1 / 8 | 10.5 km/h | 12.8 km/h | 6.3 s |
| 4L auto, 8 psi | 6 / 8 | 12.8 km/h | 23.5 km/h | 2.2 s |

**The tyres are the lever, not the range.** At stock pressure the truck does
pull away — 3 km/h after 1.5 s — reaches about 10 km/h and then dies 8–22 m up
with all four wheels spinning and 12–85 cm of wheel sink; low range only makes
it spin harder off the line (6.0 km/h at 1.5 s) and crests the same single face.
Pressure changes the outcome: `psiGripFactor` is `sqrt(20 / psi)` clamped to
`0.72…1.45`, so sand's 0.58 grip becomes 0.55 at 22 psi, 0.61 at 18, 0.69 at 14
and 0.82 at 10, and the 23–24 % faces need roughly 0.65 — which is why 18 psi
still fails and 14 psi doesn't. At 10 psi the wheels no longer dig (5–8 cm, and
20–26 km/h by 3 s) and six faces crest in 5–7 s. 4L adds nothing to that count
in either direction: 6/8 at 10 psi with 4H auto, 4L auto and 4L manual 2nd,
because traction in this model is `grip × psiGripFactor × load` and the range
only changes how fast the slip is fed in. Manual 1st in low range is the worst
of the low-pressure setups — it sits on the 4 400 rpm limiter (torque ×0.15).

**Low range on sand — decision, not a retune.** Low range stays a crawl gear and
a descender, not a sand lever. `grip × psiGripFactor × load` is the traction term
and 4L does not touch it; the range only feeds slip 2.7× faster at the same
pedal, which is why 4L crests exactly the faces 4H does (6/8 at 10 psi, 1/8 at
22 psi) and manual 1st is the worst setup tested. Nothing in `OffroadVehicle.js`
changes: low range is for the rim descents, the switchbacks and technical rock.
The tyres are the sand control.

The two faces that resist every pressure are not a pressure problem. One is a
39 % pitch where even 8 psi digs 43 cm and stops at 9 m. The other is
obstructed 15.8 m up by a **mesa box collider** (a 16 m half-extent `box`
standing in the erg), which stops the truck at 28 km/h in half a second with
the suspension load spiking to 32.5 kN — worth knowing before blaming the sand.

**Rim switchbacks (measured).** The first audit drove the switchback centreline
with a fixed-lookahead autopilot and stalled once, because a long lookahead aims
across a 120° hairpin instead of into it. The pass below follows the polyline
waypoint to waypoint instead: brake into each corner, pass within 2.6 m of the
vertex, accelerate out. Same truck (22 psi, 4H auto, dry), no reversing.

| | |
|---|---|
| trail | 513 m of `rim-switchbacks`, 2.9 m wide |
| time / speed | 78 s, 24 km/h average, 46 km/h peak |
| hairpins | 4 at 115°, 122°, 122°, 124°; taken at 8.6–8.8 km/h, about 3.5 s each |
| stalls | 0; never stopped, never reversed |
| line | 0.0–0.1 m off the centreline on the straights, 5.8–6.7 m at each apex. The flat platform is 9.3 m half-width and a 4.4 m turning circle with a 1.7 m track sweeps about 6 m, so the corner is taken on the platform, not on the escarpment |
| grades | 2.8 % mean over the climb, 9.5 % max (10 m window at s 370–400); the four hairpins stand on 0.4–2.2 % ground |
| elevation | 7.3 m at the foot → 20.1 m at the top (+12.8 m), then 2.5 m down to the rim road at [120, 505] |
| body pitch | 12 % max, 2.2 % mean — measured from the truck, so it includes braking pitch and reads slightly above the centreline grade |

### 9.2 Terrain constants (`TerrainSystem.js`)

| constant | value | meaning |
|---|---|---|
| `SIZE` | 2048 m | square world |
| `SEGMENTS` | 416 | quads per side |
| `ELEMENT` | `SIZE / SEGMENTS` ≈ 4.92 m | heightfield cell |
| `VERTS` | 417 | samples per side |
| `WATER_LEVEL` | 1.1 | river/lake surface |
| `RIVER_BED` | 0.15 | carved bed |
| `FORD_FLOOR` | `WATER_LEVEL - 0.25` | drivable ford floor |
| `TRAIL_MAX_GRADE` | 0.2 | grader limit |
| `PATH_BLEND_RADIUS` | 16 m | corridor smoothing |
| `PATH_SPACING` | 40 m | trail sampling |
| `CHUNKS` | 8 | ground chunks per side (64 total) |
| `_chunkSize` | 150 m | prop/LOD chunk size |
| trees / boulders / poles | 9000 / 900 / 260 | scatter counts (largest map-wide count the HIGH tier carries) |
| larches | ~50 % of trees | second stand, own chunk group and collider list, gold crowns |
| pebbles | 26000 | near-field stone, no colliders, culled at `0.2 ×` view distance |
| grass | 100000 | blades, 60 % of them within 45 m of a trail |

Unmarked trails: `quarry-switchbacks`, `ridge-traverse`, `river-run`.

Biomes (`BIOMES`, 7 keys `trail, hardpack, mud, sand, snow, rock, water`) carry
`friction`, `softness`, `viscousDrag`, `maxSinkage`, `waterDepth`, `grip`,
`sinkage`, `dig`, `viscosity`, `rollResistance`, `color`. Trail starts at
grip 0.88 / viscosity 110 / rollResistance 0.028; sand is 0.58 / 200 / 0.045.

Noise: seeded `mulberry32` → permutation → 2D simplex → `fbm(noise, x, y,
octaves = 4, lacunarity = 2.03, gain = 0.5)`. Independent streams `noiseA/B/C`
shape elevation and `noiseD` controls broad biome/albedo patches; changing palette
noise cannot move the roads or physics.

The replacement `_baseHeight()` uses domain-warped rolling ground, eastern cool
granite shelves, a diagonal alpine ridge, pale southern coastal flats and a shallow
bog. Snow depends on both altitude and slope. `riverHalfWidthAt(x)` varies the river
width and opens its eastern reach into an estuary; the generated `river-run` trail
follows that bank. Trail elevations use shared-junction relaxation with only ford
elevations fixed at `FORD_FLOOR`. The retained audit of 601 authored legs reaches
`0.20000000000000015`; 22 ford pins have a maximum queried depth of
`0.2499999701976776 m`. Final same-seed regeneration again produced zero differences in
heights, water, biome and slope grids; every height/water/slope sample was finite, the
CANNON heightfield matched at every sample, and all 64 ground chunks were non-indexed
with flat face colours. A 2.5 m surface sample can still measure `0.5490409337904016` at a
complex crossing (`ridge`, near x 81.85 / z 347.57), so the authored grade limit is
not a claim that every interpolated junction sample is below 0.2.

### 9.3 Build, physics, queries

`await terrain.build(onProgress)` slices work and yields, reporting
`(fraction, label)`. It creates: the ground mesh (chunked ×64, Lambert material,
one colour per triangle on non-indexed ground geometry, detail texture), the `CANNON.Heightfield` (`elementSize =
ELEMENT`) added **always** to the world, water plane, prop scatter, foliage mask
and meshes, and the LOD groups. Key methods:

- `getHeightAt(x, z)`, `getSurfaceAt(x, z)` (biome + grip for the vehicle)
- `setAnisotropy(v)`, `setFoliageDensity(d)` (0–1; also culls tree colliders)
- `updateFoliage(dt, trucks)` — wind + push-aside from our truck and teammates
- `updateLOD(camera)` — **prop horizon = `min(viewCutoff, scene.fog.far ?? 320)`**,
  per-group `nearScale`/`maxScale`, full mesh inside near, far proxy between, and
  ground chunks culled past `1.6 ×` that horizon
- `setViewDistance(d)` — clamps `viewCutoff` to 120–320 m
- `updateColliders(x, z, radius = 95)` — add/remove scenery bodies with a 10 m
  hysteresis; sets `world.broadphase.dirty = true`; `colliderStats = { total, live }`

### 9.4 Landmarks

Instanced utility poles (one side of the road), dashed centre lines, canvas-drawn
junction signs, gas stations with refuel radii, pylons, and DOM `notice` text.
`landmarks.update(dt, vehicle, night)` is called every frame and must stay cheap.

### 9.5 Points of interest

`PointsOfInterest` wraps the mission zones in architecture, so a watchtower is a
place you can see from a ridge rather than a circle in the HUD.

| Set | Placement | Count |
| --- | --- | --- |
| Castle keeps | one per `WATCHTOWERS` entry, replacing the timber lookout | 6 |
| Gatehouse + curtain walls | 13–30 m back from `bridgeZone.pos` on dry ground | 1 + 2 |
| Cairns | both shoulders of every `road.kind === 'trail'`, every 62 m | 132 |
| Named signposts | trailhead of each trail; label from a shared canvas atlas | 5 |
| Ruin fields | `RUIN_SITES`: knobbled wall, stub tower, fallen blocks | 3 (0 with `WORLD_DEF.ruins: false`) |
| Timber lookouts | `WORLD_DEF.towerStyle: 'timber'` leaves the mission's wooden tower standing and only lights its beacon | 4 on Black River |

Rules that keep it cheap and safe:

- **Bake once.** `_bake(group)` clones each mesh, applies `matrixWorld` and
  buckets the geometry by material; `_flush()` merges each bucket. The whole
  layer is **17 meshes / ~24.5k triangles**, of which 6 are the live embers.
- **`userData.live`** marks a part whose material is animated elsewhere (the
  beacon ember reuses `tw.beaconMat`), so it survives baking as its own mesh and
  the mission's pulse still reaches it.
- **Nothing here owns state.** `tw.group.visible = false` retires the old timber
  lookout; `tw.keep` keeps a handle for tests. No colliders are added: these are
  scenery, and the vehicle drives through the gate opening by geometry alone.
- **Placement is water-aware.** `_dry(x, z)` rejects `waterGrid > 0` and any
  ground below 1.4 m; if a site is wet it nudges outward (gate: 13→30 m, ruins:
  ±36 m) instead of drowning.
- Builders bake transforms into geometry and leave the group at the origin, so
  `assemble()` can merge freely. Keep that convention when adding a model.

### 9.6 Granite relief (`MesaField`)

`TerrainSystem` owns the drivable ground, and its vertical scale is fixed by
physics: 4.9 m cells, graded corridors, a carved river and trails that must stay
under `TRAIL_MAX_GRADE`. A 90 m butte is therefore **scenery**, not heightfield.
`MesaField` supplies the relief the heightfield cannot afford. Black River is
not built with one at all (`main.js` selects its own field by map id), because
its horizon is forest, roof and river bank rather than red rock.

Mesas, palms and scrub are placed across the **whole 2 km map**. Their current
strata are cool weathered granite, matching the canyon shelves rather than forcing
the replacement terrain back into one sandstone family.

| Set | How | Count (default seed) |
| --- | --- | --- |
| Massifs | 24 clusters of 2–4 overlapping buttes across all four regions; the first 10 are pinned 70–150 m off the river | ~85 buttes |
| Hero buttes | 7 large walls 95–165 m off the river, radius 34–60, height 55–95 | 7 |
| Lone mesas | one jittered-grid candidate per 170 m cell, 45 % of cells filled, radius 12–30 | ~75 |
| Palm oases | 9 river-bank hearts along the whole river except the alpine reach, plus loose palms on both banks | ~155 palms |
| Scrub | one `InstancedMesh` of faceted icosahedra, clumped by noise | up to 2600 |

Measured on the built terrain with the default seed: 119 mesas, 146 palms, 2600
scrub, **39 176 stone triangles across 127 spatial tiles**. Coverage check on the
same placement code: the nearest butte is 91 m away at the median point of the
map, 197 m at p95, so no horizon is empty.

Rules:

- **256 m spatial tiles, not one mesh.** Every butte, block and talus triangle
  goes into a `SpatialTriangleSoup`; trunk rings and frond ribbons each get their
  own; the scrub is instanced per tile. Geometry and colliders are deterministic
  and unchanged, but `update(camera)` hides whole tiles beyond
  `max(170, viewCutoff × 1.35)` — at the spawn camera only **5** of 127 tiles are
  submitted, instead of the country's whole 39k triangles on every frame and
  again in the water mirror.
- **Non-indexed geometry on purpose.** `computeVertexNormals()` on a non-indexed
  soup gives one normal per face — that is the hard low-poly facet. Do not merge
  or index it.
- **Strata are vertex colours**, `STRATA` bottom to top through cool granite to
  pale caprock, with a per-face `shade()` jitter so two quads of the same band
  still separate.
- **Profile is a wall, not a cone.** Rings alternate a barely-overhanging ledge
  and a near-vertical face (`shrink 0.18`); a strong lip reads as stacked
  pancakes. About one ring in three is a wide bench.
- **The talus apron follows the ground.** `appendMesa` takes a `groundAt(x, z)`
  callback and drops each outer skirt vertex onto the terrain; a flat skirt ring
  floats above falling ground like a plate under the rock.
- **Placement is water-, road- and building-aware, and world-wide.**
  `_canPlaceMesa` rejects anything within 24 m of the world edge, a wet or
  low footprint (centre **and** a ring at `0.6 × radius`, so a butte cannot
  stand in the river with its talus), a corridor narrower than
  `18 + radius × 0.55` from any graded trail, the proving ground, and every
  keep-out: watchtowers (52 m), gas stations (44 m), signs (24 m), the spawn
  (110 m) and whatever `keepOut` the caller passes — `main.js` passes the mill
  and bridge zones at 70 m. Palms additionally keep 10 m off trails and out of
  the alpine region.
- **Colliders:** each butte gets one oversized static box (radius × 0.78), each
  palm a thin trunk box, all in `PHYS_GROUPS.GROUND`. Rubble blocks are scenery
  only; the scrub has none.
- **No state.** The layer is built once, in the constructor, from the terrain's
  own height grid and river curve; it never updates per frame and co-op clients
  agree because the seed and the terrain are deterministic.

---

## 10. Vehicle physics and construction

> **Rule:** the physics controller in `OffroadVehicle.js` is the one thing that
> visual/builder work must never rewrite. Change `VehicleMeshBuilder.js` or the
> style layers instead.

### 10.1 Collision groups (`PHYS_GROUPS`)

`GROUND: 1`, `RAY: 2`, `VEHICLE: 4`, `REMOTE: 8`. The suspension ray sees ground
but never the body that starts it.

### 10.2 Tune (`TUNE`, exported as `VEHICLE_TUNE`)

| key | value | key | value |
|---|---|---|---|
| `chassisMass` | 1900 kg | `maxCompression` | 0.24 m |
| `comHeight` | 0.98 | `maxDroop` | 0.1 m |
| `attachY` | −0.32 | `springStiffness` | 34 000 |
| `wheelRadius` | 0.46 m | `dampingCompression` | 3 400 |
| `wheelWidth` | 0.3 m | `dampingRebound` | 4 600 |
| `wheelInertia` | 7.4 | `antiRollStiffness` | 9 500 |
| `restLength` | 0.34 m | `antiSquat` | 0.55 |
| `wheelBase` | 2.84 m | `trackWidth` | 1.72 m |
| `throttleRamp` | 0.55 s | `chassisOffsetY` | 0.06 |
| `maxSteerLowSpeed` | 0.56 rad | `maxSteerHighSpeed` | 0.2 rad |
| `steerRate` | 3.4 | `finalDrive` | 3.54 |
| `drivetrainEfficiency` | 0.88 | `idleRpm` / `maxRpm` | 780 / 4400 |
| `maxBrakeTorque` | 2400 | `handbrakeTorque` | 3600 |
| `slipStiffness` | 6.2 | `lateralStiffness` | 1.3 |
| `tankCapacity` | 80 L | PSI | 8–35, ref 20 |
| `maxAngularVelocity` | 6 rad/s | | |

Torque is a 4.2 L turbo-diesel curve interpolated by `torqueAtRpm(rpm)`; throttle
ramps in 0.55 s so it feels turbo-diesel rather than instant.

**Suspension force model — three rules that are easy to break:**

1. **The anti-roll bar lifts the compressed corner.** `arbForce[i] = +k ·
   (compᵢ − comp_opposite)` for the compressed side, negative for the extended
   one. The reversed sign is not a subtle handling preference: it feeds roll
   instead of damping it. Measured, a truck parked across a 23° sidehill went
   onto its roof in 4 s; with the sign correct it settles at 24.5° and stays
   there.
2. **Clamp the bar, not the corner.** Each corner's *total* support ceiling is
   the strut ceiling (`1.15 × weight`); only the ARB term is limited to `0.45 ×
   weight`. Capping the total at 0.45 W meant two wheels could carry at most
   90 % of the truck, so any time the uphill pair unloaded the body had to fall.
3. **Filter before damping.** The damper reads a low-passed shaft speed
   (`dampVel`, ~30 Hz) from the raw ray length. Raw frame-to-frame length on
   this faceted terrain stepped a 3 cm facet into a 2.2 m/s spike and 10 kN on
   one corner.

The bar and the spring use *smoothed* travel (`smoothLen`), never `comp`, which
is the raw ray and therefore full of facet steps.

### 10.3 Gears

`GEAR_GATE = ['R', 'N', '1', '2', '3', '4', '5']` (re-exported as
`VEHICLE_GEARS`). `Q`/`[`/`]` walk the gate, `N` selects neutral, and the HUD
gate shows `R / N / A / 1–5`. `A` is the torque-converter automatic: a mode,
not a gear, that shifts itself across the same five ratios with no clutch gap.

**The transfer range is not a gear.** `4H`/`4L` is an LT230 with no
synchromesh, so it lives on the controller and its own control (`Shift`, the
HUD RANGE switch, the mobile `4H/L` chip). `toggleRange()` passes through
neutral, refuses above 1.5 m/s, and resumes the selected gear in the new range.
The HUD keeps the two apart: the gate carries gears, the switch carries range.
A selection the interlocks refuse — reverse above 2 m/s, a range change above
1.5 m/s — leaves the gate and the range where they were and says why: the toast
carries the reason and the control flashes rust, so a refusal never reads as a
dead button. `setGear` returns `{ ok, reason, id }` for exactly this.

Desktop draws an eight-slot gate (R/N/A on the cross rail, 1–5 down the right
rail). The touch cockpit drops the rail metaphor for a flat pad: the same eight
targets as real buttons in two columns at a 140 px panel, 60×44 px each. The
rail could not get there — the single-rail version at 96 px gave 14×10 px, and
scaling it only traded width for height instead of reaching a thumb target.

**R380/LT230 (`src/DefenderDrivetrain.js`) is the ratio source.** A pure
controller holds the Defender's real drivetrain: R380 forward ratios
`4.39 / 2.47 / 1.53 / 1.00 / 0.77`, reverse `−4.09`, LT230 `4H = 1.222` /
`4L = 3.321`, plus engagement timing (`0.35 s`) and the reverse/range
interlocks. It owns no torque, no boost, no anti-stall and no final drive —
only `ratio` and `driveScale` (1 when the driveline is closed, 0 in neutral or
mid-shift). `_updateEngine()` reads `ratio × TUNE.finalDrive` and multiplies
the force expression by `driveScale`, which gates propulsion and engine braking
together; `gearbox.update(dt)` runs inside the fixed step, never on a render
clock. `TUNE.finalDrive` is `3.54`, which puts `4H` first and fifth within 4 %
of the old `L`/`H` overall ratios so the tuned 4.2 L curve stays valid; `4L`
first is 1.97× the deepest ratio the truck had before.

`gearLabel` follows the lever (`4H3`, `A3`, `N`, `R`) while the force side uses
the engaged ratio, so a 0.35 s shift reads correctly on the HUD the moment it
is selected. The old six-slot ids (`L-`, `L`, `L+`, `H`, `AUTO`) are still
mapped so a stale button or saved control scheme cannot select nothing. The
legacy `#gear-grid` panel and the touch `4H/L` chip were migrated to the new
ids in the same change. Validate with `node tests/defender-drivetrain.test.mjs`.

### 10.4 Surfaces (`SURFACES`)

Schema: `{ key, label, grip, sinkage, dig, viscosity, rollResistance, color }`.
Defined: `hardpack` (grip 0.9, sinkage 0, viscosity 60, RR 0.018),
`mud` (0.35, 0.45, 1100, 0.16), `sand` (0.45, 0.26, 700, 0.13),
`snow` (0.3, 0.5, 500, 0.1), `rock`. Terrain supplies the same fields through
`getSurfaceAt`.

### 10.5 Construction and accessories

`VehicleMeshBuilder` builds a Defender-style 110 from code with a real hierarchy:
chassis frame, aluminium body, glasshouse, interior, sockets. The static body is
**merged** (191 → 11 meshes) for draw-call reasons — keep it merged. Wheel parts
are merged the same way per material (16 → 4 meshes inside each `SpinPivot`,
~48 fewer draws per truck per pass) by `_mergeWheelParts`; the tyre is excluded
because `setTirePressure` rewrites its shared geometry and it owns the mud-map
material.

`PAINT_COLORS` / `PAINT_ORDER` = `yellow, teal, rust, cream, slate`.
`ACCESSORIES` / `ACCESSORY_ORDER` = `snorkel` (Snorkel), `roofRack` (Safari Roof
Rack), `jerryCans` (Jerry Cans — needs the roof rack), `bullbar` (Bullbar +
Winch), `spareWheel` (Spare Wheel — required before the bullbar).
`PSI_RANGE = { min: 8, max: 35, ref: 20 }`; `effectiveTireRadius` shrinks the
radius as pressure drops, which is what makes sand/snow floatation work.

### 10.6 Telemetry

`vehicle.getTelemetry()` returns speed, gear/gearId, rpm/rpmPct, fuel/
fuelCapacity/fuelPct/fuelLpm, psi, sinkage (`sinkCm`), surface label, awd,
diffLock, headlights, accessories map and per-wheel `suspension[]`. It is called
several times per frame by different systems, so keep it allocation-light.

---

## 11. Trailer

`TrailerRig`: two-axle timber trailer, same raycast-strut suspension scheme,
`massEmpty 920 kg`, `massLoaded 3400 kg` (`TRAILER_TUNE`). The drawbar is a
`PointToPointConstraint` added/removed at runtime (`T`). Unhitched it applies a
parking brake. `toggleLoad()` adds/removes timber bundles (mission cargo);
`syncVisuals(alpha)` interpolates like the truck.

Its stability model follows the truck's suspension rules: ray length low-passed
at ~18 Hz, damper shaft speed at ~30 Hz, and anti-roll bars (`antiRollStiffness`
16 000) that lift the compressed corner from smoothed travel. The bar alone is
clamped to `0.45 × trailer weight`; a corner may reach `1.15 × trailer weight`.
Tyre lateral force uses slip angle (`atan2(vLat, max(|vLong|, 2))`, cornering
stiffness 9 rad⁻¹), not raw sideways velocity, and longitudinal/lateral forces
share one friction budget. Overrun brakes follow the truck pedal with a short
lag (`brakeGain` 0.62). The ball joint adds equal-and-opposite yaw damping
(20 000 N·m·s/rad) and a ~70° jackknife stop; `getTelemetry()` exposes `brake`
and `relYaw` for probes.

---

## 12. Camera

`CAMERA_MODE`: `cinematic` ("OVER THE HILL"), `tactical` ("SNOWRUNNER"),
`cockpit` ("INSIDE THE CAB"). `FOCUS_MODE`: `auto`, `wheel`, `trailer` (labels via
`FOCUS_LABEL`). `C` cycles mode, `V` cycles focus, pointer drag orbits, wheel and
pinch zoom, `zoomBy(factor)`. The controller can raycast the ground mask for
collision-aware framing. Photo mode takes the camera over entirely.

---

## 13. Input and controls (complete)

### 13.1 Keyboard (`window.keydown`, repeats ignored)

| key | action |
|---|---|
| `W` / `↑` | throttle |
| `S` / `↓` | brake / reverse |
| `A` / `D` / `←` / `→` | steer (analog-shaped, self-centring) |
| `Space` | handbrake (hold) |
| `Q` / `[` | gear down the gate (`R`, `N`, `1`–`5`) |
| `]` | gear up the gate |
| `Shift` | toggle LT230 range `4H`/`4L` — stopped, through neutral |
| `N` | neutral (the LT230 is permanent 4WD; there is no 2WD to toggle) |
| `G` | toggle diff lock |
| `Z` / `X` | tyre pressure +2 / −2 PSI |
| `R` | unhitch + reset vehicle |
| `T` | hitch / unhitch trailer |
| `M` | load / unload timber on the trailer |
| `Y` | cycle the OverlandStyle lighting preset |
| `C` | camera mode |
| `V` | camera focus |
| `K` | cycle optimizer preset |
| `F` or `U` | winch attach/release |
| `E` | hand 20 L fuel to a teammate within 6 m (NOT gear up) |
| `I` | cycle the Trail Atlas range — 200 m near, 600 m far |
| `L` / `J` | headlights on/off |
| `P` | photo mode |
| `O` | cycle paint |
| `1`–`5` | fit/remove accessory in `ACCESSORY_ORDER` |
| `B` | camp at the nearest campfire (repair, refuel, skip phase) |
| `Esc` | settings drawer |

`PREVENTED_KEYS` stops the page scrolling for Space/arrows/WASD. `blur` clears
all held inputs.

### 13.2 Pointer, wheel, touch

Canvas pointer events feed orbit (`pointermove`), pinch zoom (two pointers) and
`contextmenu` is prevented; wheel zooms with `1 + deltaY × 0.0012`.
Buttons with `[data-hold]` (`throttle`, `brake`, `steer-left`, `steer-right`) set
`held.*`; `[data-action]` chips run `runAction()`; `[data-accessory]` outside
`#acc-grid` fits accessories; the touch cockpit (in `ExpeditionHUD`) writes
`held.throttleAxis / brakeAxis / steerAxis` and is multi-touch by `pointerId`.

`readDriverInput(dt)` merges digital and analog channels, applies
`steerSensitivity` and `steerCentering` (`rate = 9 × sensitivity` toward the
target, `11 × centering` back), clamps to ±1, and honours an audio-lab override
(`window.__audioLabInput`).

---

### 13.3 Gamepad

`pollGamepad()` runs inside `readDriverInput` and reads only while a pad reports
`connected`: left stick (axis 0, 14 % deadzone) steers, the right and left
triggers are throttle and brake, button 1 is the handbrake. Pad values blend
with the keyboard and touch channels rather than replacing them, so all three
keep working when a controller is plugged in mid-drive. `window.__gamepad`
exposes `{ connected, id, steer, throttle, brake, handbrake }`. A pad is not
needed for anything, and unplugging one zeroes its contribution on the same
frame.

---

## 14. UI, HUD and DOM contract

### 14.1 Shell (`index.html`)

`#app` (canvas), `#boot` (loading, `.done` on first frame), `#fatal`
(`#fatal-message`, `#fatal-detail`, `.show`), `#lobby` (four step sections
`[data-lobby-step="start|garage|map|play"]`, step header `#lobby-step-index` /
`#lobby-step-name`, nav `[data-lobby-nav="back|next"]`,
paint grid `#paint-grid`, accessories `#acc-grid`, play buttons `[data-lobby="solo|host|join|join-go"]`,
  map-grid `.map-grid` with `.map-card` selectors `[data-map="valley|dunes|michigan"]`,
run summary `#play-map-name`,
`#join-row`, `#join-code-input`, `#copy-room-code`), `#toast`, `#hud`, touch
cockpit `#touch-ui`, settings modal, expedition panels `#panel-gearbox`,
`#panel-psi`, `#panel-squad`, `#gear-grid`, `#psi-slider`, `#squad-list`,
`#squad-count`, `#touch-psi`, `#touch-psi-val`, `#hud-copy-code`,
`#hud-net*`, `#hud-patch`, `#hud-timber`, `#hud-watchtowers`, `#hud-tier`,
`#btn-awd|diff|winch|hitch|refuel|help|camera|tier|touch`, plus the legacy
readouts `#hud-speed|gear|rpm|rpm-bar|fuel|fuel-bar|fuel-rate|psi|sink|surface|
quality |fps |physics|camera|trailer`, the objective bearing row
`[data-xh-bearing-row]` / `[data-xh-bearing]` / `[data-xh-heading]`, the local
chart `[data-xh-map-wrap]` / `canvas[data-xh-map]`, and the cockpit's
controls-only toggle `[data-xh-hud-toggle]` / `[data-xh-hud-toggle-label]`.

### 14.2 Who owns what

- `UIManager` — lobby overlay and its start → garage → map → play flow
  (`_bindFlow` / `_flowTo`), paint/accessory grids, legacy HUD wiring, touch
  buttons, network callbacks, `_inLobby` flag.
- `ExpeditionHUD` — gear gate, CTIS cluster, drivetrain rockers, expedition pill
  (room, squad distances, watchtower/timber counters and the **NEXT** row: the
  objective label + live distance from `MissionManager.nextObjective()`, plus the
  **local chart**), mobile cockpit and its controls-only toggle. Never owns
  simulation state; calls the same APIs as the keyboard.
- `TrailAtlas` — the rounded-rectangle heading-up atlas inside the pill (§14.4).
  Owns only its canvas and cached map geometry.
- `GraphicsSettingsUI` — three tabs (Graphics / Controls / Audio), hardware
  banner, presets, every optimizer knob.
- `main.js` — the legacy HUD element cache, `toast()`, and the co-op failure
  handler. Note: the Phase-5 `#net-*` panel is gone (`setNetState` /
  `showNetCode` are null-safe no-ops), and `updateHud()` is dead code — the live
  cluster is `ExpeditionHUD`. Neither is required for the game to run.

### 14.3 Rates

HUD/telemetry DOM: **12.5 Hz** (`hudRefresh >= 0.08`). FPS text and smoothing:
10 Hz. Settings drawer: 12.5 Hz. Nothing else writes DOM per frame. The chart
redraws on the same HUD tick, so it costs at most 12.5 redraws a second.
`ExpeditionHUD.update()` deliberately has no second throttle.

### 14.3b Mobile cockpit, landscape and controls-only mode

The cockpit is shown when `optimizer.settings.inputMode` is `touch`, or `auto` on
a coarse pointer or a window ≤ 720 px (`applySettings` toggles `body.xh-mobile`).
It carries its own steering wheel (or arrow pads), progressive gas/brake pedals,
a flat 8-key gear pad, and a quick drawer for range, diff, PSI, winch and camera.

- **Short landscape** (`orientation: landscape and max-height: 560px`) drops the
duplicate instruments: `#xh-psi`, `#xh-drivetrain` and the desktop `#xh-gate` are
  hidden, the pill loses its atlas canvas and progress bar, the topbar loses the
  FPS readout, and the pedals/wheel shrink to 120/104 px so the road stays visible.
  Measured at **844 × 390**: wheel 104×104 at (8, 256), pedals 132×120 at
  (704, 212), quick drawer one 20 px row at y 188, no overlaps.
- **Controls-only toggle.** `[data-xh-hud-toggle]` sits bottom-centre in landscape
  and above the wheel on portrait phones. Tapping it adds `body.xh-hud-off`, which
  sets `#xh-hud { display: none }` and hides the quick drawer, gear pad, steering
  style switch and degree readout — leaving only the wheel/arrows, gas and brake.
  The button stays visible and becomes `SHOW` (`aria-pressed="true"`), so the HUD
  can be brought back without leaving the drive. Measured at 844 × 390 and
  390 × 844: no overlap with wheel, pedals, gear pad, quick drawer, pill or topbar.

### 14.4 Trail Atlas (`TrailAtlas`)

A rounded rectangle and **heading-up**: the truck sits at the centre pointing up,
terrain rotates beneath it, and a small north arrow counter-rotates. The map has
two frames, cycled with `I`: a **200 m radius** near view and a **600 m** far view,
1 200 m across. Both use the same cached facets — the paths are in world metres, so
the wider frame is a scale constant and no rebuild. A scale bar keeps a roughly
constant screen length and renames itself (about `50 M` near and `500 M` far at the
98 px canvas), and objective
distance stays visible. Sand, cool granite, snow and turquoise water match the new
landscape.

- **Built from final grids.** `_build()` reads `heights`, `waterGrid`, `biomeGrid`
  and `slopeGrid` after terrain generation. Every fourth vertex produces two
  triangles per cell: **21 632 cached triangular facets** in world metres. Region

### 14.5 Map-card lobby menu

The lobby's EXPEDITION MAP section uses a responsive 3-column card grid
(`.map-grid`) that collapses to 1 column below 520 px. Each `.map-card` shows
an uppercase title and a short descriptive subtitle (terrain character). The
currently selected map gets a gold-border highlight and `aria-pressed="true"`;
tapping a card sets `?map=<key>` and reloads the expedition.

| Element | Selector | Description |
|---|---|---|
| Map grid container | `#lobby .map-grid` | 3-column grid, 1-column under 520 px |
| Map card | `.map-card` | Uppercase title + subtitle; hover lift, selected glow |
| Selected state | `.map-card.primary, .map-card[aria-pressed="true"]` | Gold border + box-shadow |
| Subtitle text | `.map-card-desc` | 1-2 line terrain description |

**Cached paths.** Triangles are bucketed by flat colour into `Path2D` objects;
  the default seed currently produces 26 colour paths, the extra bucket coming
  from the shaded tone split. Roads and trails come from
  the final `terrain.trailPoints` / `pathNames`, including the generated River Run,
  with atlas road kinds preserved. No geometry is allocated in `draw()`.
- **Per tick.** Clip a rounded rectangle, apply one rotate/scale/translate, fill
  the facet paths, stroke road casings/sand ribbons and dashed trails, then draw
  the north arrow, scale, fixed truck chevron and objective. An on-map objective
  is an amber diamond with a bearing hairline; an off-map objective becomes an
  arrow clamped to the rounded frame, with a `m` / `km` distance readout.
- **Places.** Watchtowers (`WATCHTOWERS`) draw as a cream triangle and fuel stops
  (`GAS_STATIONS`) as a cream square, both ink-outlined and only when inside the
  frame. They are deliberately not amber: amber belongs to the objective, and two
  amber marks at 98 px would be told apart by shape alone. The place list is built
  once in the constructor, so a tick allocates nothing. A name cannot fit on a map
  this small without landing on the truck or the compass, so `draw()` returns the
  nearest place and `ExpeditionHUD` prints it in the atlas header
  (`CANYON JUNCTION`), falling back to the current range (`200 M · HEADING UP`);
  the header is only written when the string changes.
- **Cadence and diagnostics.** The single `main.js` HUD clock calls it at **12.5 Hz**.
  `map.buildMs`, `lastDrawMs`, `facets`, `pathCount`, `rangeM` and `step` expose the
  actual costs and construction. The final software-WebGL cloud run measured a 269.2 ms
  one-off build and a latest draw reading of 0.2 ms; those are observations from
  that single run, not a benchmark or a general frame-rate claim. Narrow headers wrap
  instead of clipping the range/heading label.

### 14.6 Instrument legibility

The cluster has to be read in one glance while the truck is moving, so each
instrument states what its number means instead of leaning on decoration:

- **PSI gauge.** Ten-degree tick marks inside the arc band, long every 40°, plus
  `8` / `35` at the two ends of the sweep, and the numeric readout carries its own
  `PSI` unit. The readout used to share the dial centre with an SVG `PSI` label
  and the two collided at every size.
- **One control per job.** The PSI block is `− PSI` / `+ PSI` hold buttons and a
  three-preset row (`32 ROAD`, `18 TRAIL`, `10 BOG`); `18 TRAIL` previously
  appeared twice, once in each row.
- **RPM arc.** The top 17.5 % of the arc is drawn as a rust redline band, and the
  live amber arc switches to rust above `rpmPct > 0.82` — the shift cue is the
  arc itself, not a separate lamp.
- **Focus and press.** `:focus-visible` gives every HUD and cockpit control a
  2 px amber ring for keyboard users, and `.xh-btn:active` moves 1 px so the pill
  buttons read as hardware.

### 14.7 Minimal HUD (default)

`body.xh-minimal` is set on load unless `localStorage.INORLD_HUD_MINIMAL` is
`'0'`, so the cluster opens quiet. What stays visible:

| kept | hidden |
|---|---|
| expedition pill head + the `NEXT` objective row with bearing | room code, squad list, watchtower/haul counters, mission bar, Trail Atlas, SOS |
| top-right camera, beams, photo, settings | FPS pill, graphics-preset pill |
| one bottom-centre strip: speed, RPM arc, gear, fuel | CTIS/PSI cluster, the five drivetrain rockers, chassis lamps, winch bar, shift gate |

`[data-xh-density]` in the top bar swaps the label between `MINIMAL` and `FULL`,
returns every panel, and writes the choice back to `INORLD_HUD_MINIMAL`. It is a
view toggle only: the hidden switches keep their handlers, the keyboard shortcuts
(`G`, `F`, `T`, `E`, `Shift`, `[` / `]`) are untouched, and the mobile cockpit is
unaffected because those panels are already `display: none` on touch. `T` and
photo mode still work in either density.

### 14.8 Start flow (start → garage → map → play)

The lobby is one card with four sections (`[data-lobby-step="start|garage|map|play"]`).
`UIManager._flowTo()` renders exactly one of them (`hidden` on the rest) and
updates the header, which reads `01 / 04` plus the step name. The progress track
was removed in the minimal-menu pass; navigation is the header plus Back/Next.

| step | content | next label |
|---|---|---|
| `start` | hero title and one-line pitch | `GARAGE` |
| `garage` | `#paint-grid`, `#acc-grid` — the same buttons and handlers as before | `EXPEDITION MAP` |
| `map` | `.map-grid` with the three `[data-map]` cards and `#map-note` | `PLAY` |
| `play` | run summary (`#play-map-name`) and `[data-lobby="solo|host|join|join-go"]` | — (NEXT hidden) |

`[data-lobby-nav="back|next"]` steps backward and forward; BACK is hidden on
`start`. The active step is saved in `sessionStorage.INORLD_LOBBY_STEP`, so a
reload reopens the flow where it was. The map cards still reload the page (the
world is built at load, §14.5), and that handler writes `play` before navigating,
so the player comes back to the run they just configured instead of the title
screen. Garage toggles, room codes and `_enterGame()` are unchanged.

---

## 15. Co-op networking

- **Transport:** PeerJS public cloud for signalling only; gameplay over a reliable
  WebRTC `DataChannel`. STUN: `stun.l.google.com:19302`,
  `stun1.l.google.com:19302`. No TURN: symmetric NATs can fail (documented
  limitation).
- **Addressing:** room code = 3 letters + 3 digits (e.g. `MUD-842`,
  `normaliseRoomCode` accepts `mud 842` etc.); the host's peer id is derived from
  the code (`roomCodeToPeerId`, prefix `oth1-`), so no directory server exists.
  `MAX_PEERS = 3` → 4 trucks.
- **Rates:** `TICK_MS = 50` (20 Hz state), `RUT_BATCH_MS = 100` (10 Hz rut stamps),
  `INTERP_DELAY_MS = 110` (remote trucks render 110 ms in the past),
  `PLAYER_TIMEOUT_MS = 30000` (backgrounded tabs pause rAF).
- **One map per room:** `host-sync` carries `mapId` / `mapLabel` as well as the
  seed, players, missions and spawn. A joiner whose URL names the other world
  cannot be handed that terrain, so `_switchToHostMap()` records the room code in
  `sessionStorage` (`INORLD_REJOIN`), says which world the host is driving,
  disconnects and reloads with `?map=<host world>`; `main.js` reads the pending
  code once after the world is rebuilt and rejoins the same room. The room code
  is never put in the URL (a shared link is someone else's room).
- **Messages:** `host-sync` (map, seed, players, missions, spawn), `state-tick`
  (pos/quat/vel/steer/wheels/psi/paint), `rut-stamp` (`[x, z, depth, radius, yaw]`),
  `winch-event`, `fuel-transfer`, `mission-event`, `player-left`, `player-hint`.
- **Topology:** star. The host relays joiner traffic and owns the seed, clock and
  mission state. Remote trucks are `KINEMATIC` mirrors — no client dead-reckons
  another's body. Physics only ever moves the truck its client owns.
- `vehicleSnapshot(body)` produces the compact state payload.

---

## 16. Missions and winch

`MissionManager`:
- **Scout:** the world's `WATCHTOWERS` (6 valley, 4 dune sea, 4 Black River) on high ground,
  discovery `radius 13 m`; finding one clears its beacon and pushes fog back for
  everyone, and the toast counts against the real total.
- **Haul:** one pickup and one delivery, `BUNDLES_NEEDED = 2`, `BUNDLE_MIN = 1` →
  a solo driver needs two trips; a squad of two loads both in one run. The kit
  (`this.kit`) names everything else. **Valley (default `TIMBER_KIT`):** a Lumber
  Mill (`radius 11 m`) loads bundles and the broken bridge (`radius 13 m`) takes
  delivery; delivering both builds a driveable span. Bridge site search samples a
  190 m half-extent on an 8 m grid and prefers a water crossing. **Dune sea
  (`WORLD_DEF.missions.haul`):** the Pan Fuel Dump loads drums and the Black Rim
  Relay takes them; the second load lights the mast. Both worlds keep the field
  names `millZone` (pickup) and `bridgeZone` (delivery) because keep-outs, points
  of interest and the HUD already read them. **Black River
  (`structure: 'bridge'`):** the Lumber Mill loads two plank loads for the Old
  Bridge. This kit builds a real crossing instead of a relay: `_buildPlankBridge`
  leaves broken abutments and a barricade, `_buildPlankSpan` hides a 96 m deck
  (planks, beams, rails, ramps) until delivery, and `_addPlankBridgeCollider`
  adds the deck plus two pitched 16 m approach boxes. The deck is set from the
  higher abutment (`max(south 4.39, north 5.73) + 0.5` → `6.23`). Driven in a
  Node harness: two `deliverTimber()` calls → `DELIVERED 1/2 — ONE MORE PLANK
  LOAD`, then `OLD BRIDGE REBUILT — CROSSING OPEN`, span visible and three
  static bodies (deck + two ramps).
- The HUD reads `getProgress()` (towers, haul label and totals) instead of
  assuming two timber bundles, so the dune sea shows `FUEL 0/2`.
- State crosses the wire via `getState()/setState()` and `mission-event`.
- **Local save** (`INORLD_EXPEDITION` for the valley, `INORLD_EXPEDITION_<map>`
  for every other world): scouted towers, `bundlesDelivered`, the
  bundle still on the trailer and `bridgeBuilt` are written on every change and
  replayed in `setup()` after the zones and the span exist (`_restoreLocal()` →
  `_applyBridgeBuilt()`, silent — no toasts). Unknown tower ids and out-of-range
  counts are dropped, so a stale save cannot corrupt a build. `_canPersist()` is
  false for a `joiner`: co-op state arrives from the host in `host-sync` and is
  never written back over the player's own expedition.
- `nextObjective(position)` is the single source of truth for "where now": the
  bridge while `bundlesInTrailer > 0`, else the nearest undiscovered watchtower,
  else the mill while fewer than two bundles are delivered. Returns
  `{ kind, label, zone, distance }` or `null` when everything is done. The HUD
  formats it as `LABEL` + `123 M` / `1.2 KM`.
- **Driver assist** (`driverAssist()` in `main.js`, once per frame): 1.4 s with the
  chassis up-vector below 0.35 → `ON THE ROOF — PRESS R TO RESET` (12 s cooldown);
  5 s of throttle with |speed| < 1.2 km/h → `BOGGED DOWN — WINCH (F) OR RESET (R)`
  (20 s cooldown); 1.6 s of throttle on sand with max |slip| > 0.45 and |speed| <
  12 km/h → `WHEELS SPINNING — PRESS X TO AIR DOWN` above 16 psi, else `WHEELS
  SPINNING — EASE OFF AND KEEP MOMENTUM` (15 s cooldown, not low range: the range
  study below shows 4L crests the same faces); tank below 1.5 L once → `TANK
  EMPTY — CAMP AT A FIRE (B) OR REFUEL AT A STATION` (re-arms above 5 L). Every
  prompt names an existing key.

`SummitRun` (built in `main.js` **after** `MesaField`/`MichiganField`, so its
keep-outs can include the rock and buildings that already exist):
- **The route** is read out of the heightfield at boot, not authored: a 22 m grid
  is sampled once, a crest is a strict local maximum of its neighbours that
  stands ≥ 4 m above the ground 60 m out, whose steepest 12 m spoke is ≤ 0.5
  rise/run, that is ≥ 140 m from the spawn and outside every keep-out (mission
  zones at 70–90 m, `WatchTowers`, `mesaField.mesaColliders` footprints at
  `radius × 1.1 + 8`, `michiganField.sites` at 40 m). `MesaField` exposes that
  list for exactly this reason: a summit inside a butte's collider is a stage
  the truck can never reach.
- **Selection** is greedy on `height + 3 × prominence`, spaced 240 m apart and
  relaxed to 144 m / 84 m only if the country cannot seat six; the survivors are
  then ordered **nearest-first from the spawn**, so the run is an outward journey.
  Names are the atlas region label plus an ordinal (`Alpine Ridge summit 3`).
- **Markers are look-only** (no colliders, no physics): a 3.6 m ring laid on the
  crest, a pole with a pennant, a 54 m additive haze column and a 7.2 m floating
  octahedron. Only the active stage lights its beam and beacon; the pennant
  flutters and the beacon turns and bobs. The diamond sits just above the
  pennant, not overhead: on a steep climb the crest is already near the top of
  the frame.
- **Progress**: `STAGE_RADIUS = 18 m` horizontally from the crest, stages must be
  taken in order. The clock starts when stage 1 is reached (the drive out of the
  garage is not part of the climb) and stops on the last crest; the best time is
  rounded to 0.1 s. Local save `INORLD_SUMMIT_<map>` holds `{ cleared, best }`,
  sanitised on load, `finished` derived from it; co-op is deliberately local
  because the mission protocol carries no shared summit state.
- The HUD's `SUMMIT` row (`getStatus()` → `{ cleared, total, finished, name,
  distance, distanceText, best, bestText, … }`) survives `body.xh-minimal`; the
  `NEXT SUMMIT` / `BEST` row below it is part of the full cluster.

`WinchSystem`: `F` hooks the nearest cargo (teammate first, then a tree/rock/pole
`WinchAnchor` within 18 m), `F` again releases; `E` transfers 20 L within 6 m.
The cable is a rebuilt `CylinderGeometry` span plus hook sphere. Truck-to-truck
rescues are cooperative: the rescuer reels in and a `force` packet makes the
bogged client pull itself toward the rescuer.

---

## 17. Audio

One `AudioContext`, one bus tree (`engine`, `drivetrain`, `tyres`, `mechanical`,
`ambience`, `ui`), a master limiter and a one-shot voice budget. Every module asks
`SampleLibrary` first and falls back to its own synthesiser. Key behaviours:

- Engine: four RPM layers crossfaded (idle lope → heavy chuff → working band with
  intake honk → hard/thin top end).
- Tyres: one panned voice per wheel, gated on real contact, per-surface character
  (asphalt, gravel, dirt, mud, wet mud, grass, snow, ice, rocks, water).
- Transmission: shift thunk sized by torque, gear whine from the engaged ratio
  (so 4H and 4L differ and neutral is silent), an LT230 range clunk, diff whine
  under load, shaft rumble, clutch slip.
- Suspension: separate compression/rebound one-shots, cabin creak, equipment rattle.
- Collisions: impulse-driven impact body/tick sets + continuous scrape layer.
- Interior: cab as a filter (HF loss, ~180 Hz resonance, trims).
- Environment: wind with altitude/speed, birds when quiet, separate rain/snow beds,
  stochastic thunder, stream proximity.
- Sample slots live in `assets/audio/manifest.json` (`engine.*`, `tyre.*`,
  `impact.body`, `impact.tick`); 48 kHz / 24-bit, seamless loops, ≈ −3 dBFS.
- `mixer.noise(startAt)` is the only way to get a noise source: it starts the
  loop exactly once, at `startAt` (default: immediately). One-shot bursts pass
  `ctx.currentTime` so the noise begins with its envelope. Never call `start()`
  on the returned node — Web Audio throws `InvalidStateError` and that used to
  reach the fatal overlay.
- `?audiolab` runs `AudioLab`: IDLE → REV → SHIFT → BRAKE → WHEELSPIN → GRAVEL →
  IMPACT → CABIN with per-bus peak metering and clipping counts.
- **Audio is non-fatal.** `VehicleAudioController` wraps its frame step, each
  module's `update`/`attach`, `clunk`, the volume setters, `unlock`, `dispose`
  and the audio lab in `_safe()`. A throw is reported once per label + message
  through `reportFault()` (`console.warn`, recorded in `window.__audioFaults`
  and `getStats().faults`); that layer stays silent and the simulation keeps
  running. One failing layer does not stop the other seven, because each module
  is guarded separately. An audio fault must never reach the `#fatal` overlay.

---

## 18. Style: DNA, overhaul, overland presets

- `StyleDNA` — `TOON_RAMP`, `toonifyMaterial/toonify/addInkOutline` remain
  exported for reference but are no longer applied; it grades
  fog/hemisphere/bloom/exposure toward the current `regionAt()` palette each
  frame. `celShadeVehicle()` / `celShadeProps()` are now unused by `main.js`.
- `StyleOverhaul` — `PALETTE`, `applyStylePalette()` (runs **before** terrain so
  vertex colours pick it up), `pbrShade()` (smooth Standard materials with a
  per-material `envMapIntensity` because r160 has no scene-level one), terrain
  detail grain, dual-layer fog, water ramp. The physical `Sky` stays visible;
  the painted dome is retired.
- `OverlandStyle` — ACES filmic tone mapping, four presets
  (`GOLDEN_MEADOW`, `ALPINE_NOON`, `ALPENGLOW_SUNSET`, `STORM_CONVOY`) cycled
  with `Y`, global `wetness`/`snowLine` uniforms for material factories.
  Presets **latch**; the day phases are the default and any time change clears
  the latch (see §8.5).
- `AtmosphereAndPostFX.PHASES` — the only writer of sun/ambient/fog/exposure
  (`applyPhase`), plus per-phase sky scattering. Retuned for ACES and a
  key-dominant key/fill: golden `2.9` sun / `0.5` fill / `0.72` exposure,
  overcast `1.6` / `0.95` / `0.85` (turbidity `16`, Rayleigh `0.5`), night a
  moonlit `0.55` / `0.35` / `1.1`, dawn `2.6` / `0.55` / `0.8` at `9°`.
- Region grading in `StyleDNA` is a **stable weight**, not a per-frame lerp: the
  phase rewrites fog/exposure every frame, so the old `dt * 0.8` nudges were
  invisible. Night weights it to `0.02` because colours mix in linear light.

Order matters: palette → terrain build → materials → atmosphere.

---

## 19. Proving ground and instrumentation

`?test` carves a surveyed range in the south-east corner with deterministic zones:

| zone | purpose |
|---|---|
| `PAD` 62 × 40 m hardpack | acceleration / braking |
| `WASHBOARD` | short-wavelength ripples, damper work |
| `WHOOPS` | long rolling bumps, full travel |
| `ARTICULATION` | staggered single-wheel bumps |
| `SIDE SLOPE` | 20 % cross-fall, roll and lateral grip |
| `HILL CLIMB` | 15° rock climb to a plateau |
| `MUD PIT` | deep mud bowl: sinkage, drag, mud pickup |
| `SAND` | loose gravel flat, high rolling resistance |

`auditProvingGround(terrain)` prints a table and stores `window.__provingSurvey`.
`createProvingBench` samples real physics while driving; `createProvingHud` shows
it. Test mode never changes normal play.

---

## 20. Debug console API

Everything below is on `window` after boot. These are the intended instrumentation
hooks; prefer them over editing code to observe behaviour.

| global | contents |
|---|---|
| `__display` | `{ hz, measured, median }` — panel refresh probe |
| `__targetFps` | governor target (always 60) |
| `__perf()` | prints and returns `{ fps, governorFps, target, scale, cap, degrade, tier, preset, calls, triangles, buffer, css, dpr, mesaTiles, boot }` |
| `__inputs` | live `{ keys, held }` — what a stuck-key report should be checked against |
| `__gamepad` | parsed pad state `{ connected, id, steer, throttle, brake, handbrake }` |
| `__game.expeditionHUD.map` | the Trail Atlas: `{ buildMs, lastDrawMs, facets, pathCount, rangeM, step, _size }` — the one-off bake, real per-tick cost, cached geometry and backing-store size |
| `INORLD_CAMERA` | localStorage key: the camera mode is restored at boot |
| `INORLD_EXPEDITION` | localStorage key: `{ v, discovered[], bundlesDelivered, bundlesInTrailer, bridgeBuilt, savedAt }` — the solo/host expedition, restored in `MissionManager.setup()` |
| `__fpsScale` | current dynamic pixel ratio |
| `__fpsDegrade` | current ladder rung 0–5 |
| `__fpsSmoothed` | smoothed frame rate |
| `__governor` | the whole governor state object (§6.2) |
| `__setDegrade(n)` | force a ladder rung (0 = restore) |
| `__game` | `{ audio, vehicle, trailer, cameraController, terrain, rutSystem, networkManager, winchSystem, missionManager, ui, atmosphere, tactile, quality, renderer, scene, camera, world, optimizer, settingsUI, expeditionHUD, landmarks, styleDNA, waterSystem, styleOverhaul, overlandStyle, regionAt, test, testHud, provingGround }` |
| `__boot` | `{ start, buildMs, firstFrame, marks[], longTasks[] }` |
| `__fatal` | `{ message, stack }` when something threw |
| `__inorldHardware` | detected `{ preset, gpu, vendor, cores, memory, mobile, coarse }` |
| `__provingSurvey` | proving-ground audit (test mode only) |
| `__audioLab`, `__audioLabInput` | scripted audio test + its input override |

Common probes:

```js
__game.renderer.info.render            // calls, triangles (autoReset is off)
__game.renderer.getPixelRatio()
__game.optimizer.settings              // live preset object
__game.terrain.colliderStats            // { total, live }
__game.terrain.lodStats                 // groups/chunks/near/far/hidden/ground*
__governor.smoothFps, __governor.windowFps
```

`renderer.info.autoReset = false` — the optimizer resets it after each drawn
frame, so read the stats after a render or via `captureRenderStats`.

---

## 21. Invariants, traps and conventions

1. **`FogExp2` has no `far`.** `QualityManager` still assigns `scene.fog.far` for
   the linear fog it expects; after `AtmosphereAndPostFX` swaps in `FogExp2`, any
   code reading `fog.far` sees the assigned number and silently draws far too much.
   `TerrainSystem.updateLOD` therefore clamps to `min(viewCutoff, fog.far ?? 320)`.
   Do not "fix" this by removing `viewCutoff`.
2. **The vehicle controller is the reference behaviour — and now has an
   authorised successor.** Visual/builder/style changes only in
   `OffroadVehicle.js`; its physics is the reference the Wasm core is measured
   against. A port is allowed only under the parity gate in §9.0b: capture a
   golden telemetry trace from the current build first, then match steady-state
   speed and suspension settle height within 5 % with zero NaN before the JS
   path may be removed. Until that gate passes, the JS controller stays.
3. **One owner per value.** Dynamic resolution belongs to `governor`
   (`optimizer.externalScaleControl` keeps the optimizer out); presets belong to
   `PerformanceOptimizer`; tiers belong to `QualityManager`.
4. **No material recompiles on quality changes.** Only a shadow *type*/enable
   change may set `material.needsUpdate`; `_shadowSignature` keys on that, not on
   map size.
5. **`applySettings` sanitises.** Values are clamped (pixel ratio ≥ 1, draw
   distance 100–350, `fpsCap` ∈ {0,30,60}); a governor scale below the clamp would
   be silently raised.
6. **Never re-apply identical settings.** `applyLadder` diffs before applying;
   `setFoliageDensity` rebuilds grass and tree colliders, which is a visible hitch.
7. **Ladder changes are never persisted** and never mark the preset `CUSTOM`.
8. **`shadowMap.autoUpdate = false`.** If the shadow map stops following the
   truck, the cadence in `frame()` is the thing to check.
9. **PeerJS is a classic script.** Importing it as an ES module breaks the graph;
   `window.Peer` is read lazily.
10. **No assets required.** Textures/sounds are generated; a missing file must
    always have a synthesiser fallback. `src/wasm/terrain-core.wasm` is the one
    optional binary, and it follows the same rule: if it is absent the JS
    references in `Noise.js` and `TrailField.js` build the identical world, so
    never make wasm a hard boot dependency.
11. **Deterministic world.** Keep the seed (`20261113`) and the atlas math stable
    or clients will disagree about terrain. This now covers the wasm core too:
    any change to `terrain-core.ts` must keep both
    `node tests/wasm-terrain.test.mjs` and `node tests/wasm-trailfield.test.mjs`
    bit-identical, or a wasm client and a fallback client will generate different
    ground from the same save. Corridor distances go through
    `TrailField.hypot2`, never plain `sqrt(a*a + b*b)`: it is not the same
    function, and a different distance grades a different road.
12. **Hot-loop discipline.** No allocation in the frame path where it can be
    hoisted; DOM writes only on their throttles; telemetry functions are called
    many times per frame.
13. **The zip is a snapshot.** Rebuild it whenever shipped files change (§2.4);
    never include `shots/`.
14. **Menus own the input.** `readDriverInput` returns zeroed controls while
    `settingsUI.isOpen` or a form control has focus, and `keydown` ignores events
    whose target is an input/textarea/select/contenteditable. Without both, arrow
    keys adjust a slider *and* steer, and a key held when the drawer closes keeps
    driving.
15. **Co-op failures are not fatal.** `NetworkManager.onFatal` routes to
    `handleCoopFailure()` (toast + disconnect + lobby reset). Only engine faults
    reach the `#fatal` overlay. The legacy `#net-*` elements no longer exist, so
    `setNetState` / `showNetCode` / `setJoinFormVisible` are no-ops when their
    markup is absent — never index into them directly.
16. **A lost GPU is explained, not frozen.** `webglcontextlost` prevents the
    default and shows the fatal overlay with a reload instruction; settings are
    persisted, so a reload always recovers the player's configuration.
17. **Audio failures are never fatal.** `VehicleAudioController._safe(label, fn)`
    is the only way audio work is invoked from the frame loop; `reportFault()`
    de-duplicates by `label: message`, so a fault that recurs every frame is
    logged once. Never call into a mixer, module or the audio lab unguarded from
    `main.js`, and never let an audio error reach `showFatal()` — the truck, the
    world and the netcode must survive a dead speaker.
18. **An audio node is started once.** `AudioMixer.noise(startAt)` starts the
    shared noise loop itself; callers schedule it by passing a time, never by
    calling `start()` a second time (`InvalidStateError: cannot call start more
    than once`, which reached the fatal overlay mid-drive). The same rule covers
    oscillators and buffer sources: build a new node per one-shot, or start the
    existing one exactly once.

---

## 22. Performance changelog

| commit | change |
|---|---|
| `cc3352b` | merged the truck body (191 → 11 meshes), baked cloud noise into the sky dome, terrain material Standard → Lambert |
| `ab0c60b` | quality cascade behind the resolution floor (last resort before dropping the world) |
| `a1d82d2` | scenery collider streaming around the truck: `world.step` 14.5 ms → 0.08 ms, world bodies 2 868 → ~15 |
| `8394969` | **120 Hz frame budget**: display refresh probe, governor target/cap/floor rewrite, reversible quality ladder, high-refresh boot profile, shadow-cadence and recompile fixes, `viewCutoff` LOD clamp, PMREM gating |
| `071c117` | audit fixes: unreachable timber key → `M`, truthful lobby legend, co-op failures no longer fatal (plus null-safe legacy net helpers), typing/menu input guards, WebGL context-loss message, audio context suspended with a hidden tab |
| `f23f0a2` | gameplay: `MissionManager.nextObjective()` + HUD **NEXT** distance row, driver-assist prompts for rollover, being bogged and a dry tank |
| `9eeb085` | landmarks: `LandmarkModels` + `PointsOfInterest` — castle keeps on the watchtower sites, gatehouse and curtain walls at the river crossing, three ruin fields, 132 trail cairns and named trailhead signposts; whole layer baked to 17 meshes / 24.5k triangles |
| red-rock country | **`MesaField`**: terraced buttes/massifs, palm oases and instanced scrub baked to 4 draw calls / ~11.8k stone triangles; fog floor `1.45 / viewDistance` → `0.6 / viewDistance` (the floor, not the authored haze, was whitewashing the valley); ACES → `LinearToneMapping`; high-key sun/hemisphere; canyon ground retinted to sun-bleached sand; water pulled toward its own colour so the river stays turquoise against a pale sky |
| car stability | **suspension solver fixes**: anti-roll bar sign corrected (it was adding roll — a truck parked across a 23° sidehill rolled onto its roof in 4 s, now holds at 24.5° indefinitely), per-corner support clamp raised from `0.45 W` total to the `1.15 W` strut ceiling (two wheels could previously carry only 90 % of the truck), ARB taken from smoothed travel instead of the raw ray, damper shaft speed low-passed at ~30 Hz, lateral stiffness 0.62 → 1.3 (sidehill creep 1.6 → 0.6 m/s), 6 rad/s angular-velocity clamp against solver artefacts. Corner body roll in a 0.85-lock slalom 29° → 17.3°, rough-ground roll 6.2° → 3.3°, top speed and rest jitter unchanged |
| trailer stability | **yaw/jackknife fixes**: slip-angle trailer tyres replace force-per-m/s lateral grip, overrun brakes stop the 3.4 t trailer pushing through the ball, equal-and-opposite hitch yaw damping (20 000 N·m·s/rad) plus a ~70° stop, filtered trailer suspension and correctly signed anti-roll bars. Loaded 50 km/h slalom 126–180° fold → 6.2–6.3° maximum hitch angle on repeated runs; 50 km/h panic stop straight 15.3 m with 0° fold, braking while turning 16.1°; 70 km/h steer-pulse sway decays to zero; 23° sidehill holds at 24.0° truck / 25.1° trailer with all eight wheels grounded |
| whole-map desert | **one red-rock country**: every region ground repainted into the canyon's sandstone family, terrain paint lerped 74 % to the region tint, snow confined to the alpine band, palms along the whole river; `MesaField` un-gated from the canyon (24 massifs, 7 hero buttes, 48 lone mesas, 2600 scrub → 127 mesas / 155 palms / 41k stone triangles, still 4 draw calls) with footprint-aware water rejection and keep-outs for landmarks, spawn, mill and bridge; HIGH tier raised to 4096 soft shadows, DPR 2.5, 16× anisotropy, 540 m fog, 512² ground detail |
| autumn diorama pass | **reference-style palette**: region ground tints and `BIOME_COLOURS` moved from red sandstone to pale gold field / cool granite / turquoise water, `SKY_PHASES` dawn and golden replaced by bright-day blue with soft white cloud, `MesaField` strata and boulders regraded grey, scrub recoloured to gold/straw; a second tree stand (gold larch, own chunk group and collider list) splits the forest ~50/50 with green fir, trees 1900 → 9000, grass 46000 → 100000 biased to the driving corridor, roads narrowed (1.45× → 1.0×) and the spawn keep-out 110 → 60 m so the drop point is not a bare plain; grade softened to 1.06 sat / 1.04 contrast, sharpen 1.15 → 0.5, light raised to sun 2.2 / hemi 1.9 / exposure 1.45 |
| low-quality path | **desert read without the grade**: fog floor `0.6 / viewDistance` → `0.6 / Math.max(viewDistance, 240)` (at 130 m the old value fogged the mesas to 85% haze by 200 m); palette albedo saturation ×1.15 via `saturate()` in `applyStylePalette` with grade saturation 1.3 → 1.2 — graded frame unchanged (canyon chroma 94.5 → 96.0), ungraded frame +13% chroma (70.2 → 79.4) at the governor's 0.4 pixel ratio |
| phase audit | **every region × every phase checked under linear tone mapping**: presets no longer latch over the clock (night used to render as golden hour), `PHASES` retuned for a linear curve (golden high-key reference, ambient-dominant overcast with turbidity 16 / Rayleigh 0.5, moonlit night, 9° dawn), sky dome follows `phaseId` via `SKY_PHASES`, night water dimmed to a few percent in linear space, region grading made a stable weight (night `0.02`), alpine snow albedo `0xeef2f5` → `0xdfe8f0` with rock painted onto steep faces, coast/alpine ground tints warmed/cooled to match their regions |
| playability pass | **gamepad support** (stick + triggers + handbrake, blended with keyboard/touch), **settings drawer pauses the world** (the truck used to roll while a slider was dragged), **objective bearing compass** in the expedition pill (arrow relative to the nose plus degrees/cardinal), **camera mode persists** in `INORLD_CAMERA` |
| ten improvements | **superresolution budget** (`sqrt(4.2 MP / viewport)` caps the governor, re-applied on resize), **warm-up ceiling** (release after 3 frames or 2.5 s), **loader tips + detected tier line**, **`prefers-reduced-motion`** for spinner/bar/pulse, **input release on blur or tab hide** (a held key never fires keyup on alt-tab), **low-fuel HUD pulse**, **`?preset=` session override**, **shadow-map texel snapping** (stops shadow crawl as the truck creeps), **`__perf()` snapshot**, `__inputs` debug handle |
| high-res / 60 FPS | **native-resolution pass + gated boot**: governor target 120 → 60 with a native 1× floor and optional 1–2× supersampling; degradation now sheds post-FX/shadows/foliage/draw distance instead of shrinking the canvas; loading screen with a progress bar over an inert lobby, three rendered warm frames before release; `MesaField` rebaked into 256 m tiles (127 chunks, ~236k submitted triangles vs ~595k, 39.2k stone triangles); water 128² quads and 90/140 ms mirror cadence; station meshes merged and distance-culled; HIGH shadows 4096 → 2048 and DPR 2.5 → 2; MSAA enabled on LOW |
| field chart | **the minimap was scrapped and rebuilt as a vector chart**: `FieldChart` (replacing `ExpeditionMap`) is round and heading-up — four marching-squares elevation bands whose levels are height quantiles (18/42/66/86 %, so the plain actually shades), a shoreline plus deep-water fill, road casings and dashed trails as `Path2D`s in world metres, 100/200 m range rings, a compass ring that turns (N/E/S/W at `bearing − heading`), the chevron pinned at the centre pointing up, and the next objective as an amber diamond, or a ring arrowhead plus a distance plate when it is off-chart; a frame is one clip and ten path fills/strokes, `chart.buildMs`/`lastDrawMs`/`segments` expose the costs; the bearing row was also corrected to measure compass angles from north (`atan2(x, −z)`) so its cardinal matches the ring |
| local expedition | **progress persists**: `MissionManager` writes `INORLD_EXPEDITION` on every mission change (towers, delivered bundles, the load on the trailer, the bridge) and replays it during `setup()`; a joiner never writes the host's state to its own save, and the second HUD timer now reads `bundlesDelivered` instead of a field that never existed |
| stage 1 terrain | **new deterministic landforms**: domain-warped rolling meadow, cool granite shelves, diagonal alpine ridge with slope-aware snow, pale coastal flats, variable-width river/estuary and bank-following River Run; independent elevation/palette noise streams, shared-junction grade relaxation, shallow ford pins and non-indexed one-colour-per-triangle ground. Same-seed regeneration produced zero differences in heights/water/biome/slope, CANNON differed by zero, and mission IDs/placements remained intact |
| stage 1 atlas | **`TrailAtlas` replaces `FieldChart`**: rounded 200 m heading-up view, 21 632 cached triangular `Path2D` facets built from the final terrain grids, sand/granite/turquoise palette, final roads/trails, centred truck, objective/off-screen arrow and scale; old marching-squares/contour code deleted. Removed the second HUD throttle so `main.js` alone enforces 12.5 Hz; stylesheet cache bumped to `?v=4`, with wrapping narrow-screen atlas labels |
| atlas relief | **the Trail Atlas got relief and places**: every facet is lambert-shaded from its three corner heights against a fixed north-west key light, tone stops widened from `0.84–1.16` to `0.66–1.40` (a `0.08` step was invisible), and the per-triangle jitter dropped because it read as corduroy on flat ground; watchtowers (cream triangle) and fuel stops (cream square) inside the 200 m frame are marked, cream so amber stays the objective, and `draw()` hands back the nearest place for the atlas header, falling back to `200 M · HEADING UP`. This cloud run measured a 267 ms build, 26 colour paths (25 before) and a 0.2–0.3 ms draw |
| atlas range | **the Trail Atlas grew a far view**: `I` cycles 200 m / 600 m radii (1 200 m across, over half the valley), reusing the same cached facets because they are `Path2D`s in world metres — the wide frame is a scale constant, no rebuild and no extra draw cost; the scale bar now keeps a constant screen length and renames itself (about `50 M` near, `500 M` far at the 98 px canvas), and the header fallback prints the active range instead of a hard-coded `200 M` |
| low-poly/sharp | **low-poly + crisp pass**: nine-tap unsharp-mask `ShaderPass` (strength 0.9, contrast-gated) after the grade, bloom strength cut across all phases and region palettes (0.34 → 0.16 max) with a 0.32 radius, grade contrast 1.1 → 1.16, five-sided trunks/poles, six-sided pines, 20-facet boulders, all flat-shaded |
| dune sea drive | **a drivable dune sea**: the erg's faces were 59 % (30°, steeper than sand's ~0.36 usable friction) and every graded track cut a 6 m slot through the dunes (76 % walls beside the carriageway). Dune field re-cut to 5.2 + 5.8 m grain on 72 m spacing with a 0.35 warp and a 1.9 crest exponent, and `TerrainSystem` gained `corridorPad` / `corridorScale` / `corridorCore` / `maxCut` so a world can ask for a 24 m shoulder, a flat inner platform and a 2.4 m cut ceiling, with the raised line re-graded so the 0.20 limit still holds. Sand surface retuned (grip 0.46 → 0.58, viscosity 380 → 200, rollResistance 0.075 → 0.045) after measuring that the truck lost a 17 % cross-slope in fifth and could not restart. Shoulder relief 6 m off any centreline 6.0 m → ≤ 1.1 m; field grade max 76 % → 33 %, p99 30 % → 23 %. Autopilot audit: pan 1 095 m at 73 km/h, lake loop 1 549 m, erg highway 1 066 m, rim climb 647 m / 34 m up, rim road 640 m, dune face 159 m at 41 km/h — zero stalls on all six |
| dune switchbacks | **the rim hairpins driven properly**: a waypoint follower (brake to ~8.6 km/h, pass the vertex, accelerate out) completes the 513 m `rim-switchbacks` in 78 s at 24 km/h average / 46 km/h peak with 0 stalls, where the fixed-lookahead autopilot cut across the 115–124° corners and stalled. The truck tracks the centreline to 0.1 m on the straights and swings 6.7 m at the apex, still inside the 9.3 m flat platform the corridor grader lays down; grades 2.8 % mean, 9.5 % max over 10 m, +12.8 m of climb |
| world sand | **sand becomes a per-world surface**: `BIOMES.sand` returns to the valley's 0.46 grip / 380 viscosity / 0.075 roll resistance, and `TerrainSystem` now builds `this.surfaces` from a new `WORLD_DEF.surfaces` override that the Dune Sea supplies (0.58 / 200 / 0.045), grassy variant included. Verified in both worlds: valley sand reads 0.46/380/0.075 with an unchanged boot (spawn −134.4, 6.10, −694.4; 9 000 trees, 900 boulders, 26 000 pebbles, 26 paths), dune sand 0.58/200/0.045, and a 4L/10 psi restart still crests the faces it crested before |
| dune missions | **the dune sea runs its own haul**: `WORLD_DEF.missions.haul` moved the haul kit out of `MissionManager` — pickup and drop sites, zone radii, labels, toasts and completion — and the valley's `TIMBER_KIT` is the default, so the mill, the bridge and every measured milestone are unchanged. The dune sea hauls FUEL: Pan Fuel Dump (`700, 22`) to Black Rim Relay (`320, 532`), with a tank-and-drums depot and a leaning pylon that lights into a mast on the second load; the ruined river gatehouse is skipped there (`riverGate: false`). Save state is now keyed by world (`INORLD_EXPEDITION_dunes`), the HUD reads `getProgress()` so it shows `FUEL` and the real tower count (4, not 3), and both kits were driven end to end in a Node harness (valley: `LOADED 1 TIMBER BUNDLE` → `BRIDGE BUILT`; dunes: `LOADED 1 FUEL DRUM` → `RELAY LIT`), bridge and mast becoming visible on the second delivery |
| lobby flow | **start → garage → map → play**: the single lobby card became a four-step flow in `UIManager` (`_bindFlow` / `_flowTo`, `[data-lobby-step]`, `[data-lobby-nav]`), with a `01 / 04` step header, a four-segment progress track and a short fade between steps; the PLAY step names the loaded map (`#play-map-name`) and the chosen step is persisted in `sessionStorage.INORLD_LOBBY_STEP`, so the map-card reload (the world is built at load) lands back on PLAY. Paint/accessory handlers, room codes and `_enterGame()` are untouched |
| realistic pass | **from flat paint to a physical frame**: ACES filmic tone mapping everywhere (renderer, `OverlandStyle`, composer) with the grade/sharpen clamps lifted so HDR highlights survive to the curve; the painted cumulus dome is retired in favour of the three.js `Sky` scattering shader that was already behind it; the toon/ink pass is no longer applied, and `StyleOverhaul.pbrShade()` converts any Lambert/toon material to smooth Standard while keeping authored roughness, metalness, maps and emissive. Terrain switched to `MeshStandardMaterial` with its detail grain restored and **smooth vertex normals sampled from the heightfield** (chunk seams agree exactly), and per-material `envMapIntensity` (0.25 rough / 0.8 metal) replaces the unsupported `scene.environmentIntensity`, which had been flooding every surface with full-strength sky ambient. Phase lighting rebalanced for ACES (golden 2.9 sun / 0.5 fill / 0.72 exposure), verified in the browser with truck shadows, specular paint and terrain grain |
| frame time | **adaptive resolution actually resizes the frame.** `EffectComposer` snapshots `renderer.getPixelRatio()` when it is built and never reads the renderer again, so every governor step only moved the canvas: the scene, bloom, grade, sharpen and grain passes kept rendering into the original target. On a 2× display that is four times the fill of the buffer the governor had just shrunk, which is why "bleeding pixels" bought so little on retina laptops and phones. `AtmosphereAndPostFX.onResolutionChanged(ratio)` now drives `composer.setPixelRatio()` (verified live: renderer 0.8 / composer 0.8 / target 345×518, then 0.7 / 302×453, then back to 1 / 432×648), and bloom follows the real drawing buffer instead of the CSS size. `scaleResolution()` no longer writes `settings.pixelRatio` — the player's value stays 1 while the governor renders at 0.8, and a ladder `applySettings()` no longer snaps the canvas back to native. The governor also gained a sub-native floor (`floor: 0.7`, step 0.2 below 40 FPS) for fill-bound GPUs, where the ladder can take shadows and grass but not the pixels, and `PerformanceOptimizer.update()` now meters FPS on the wall clock instead of the physics-clamped `dt` (a 9 FPS frame was recorded as 10 ms, so the readout said 60 while the game crawled). Verified in the browser at `?preset=HIGH`: no `window.__fatal`, no GL error, the composer tracks every scale change, a ladder settings push leaves an 0.8 scale in place and a player slider change still wins. Frame rate itself is still unmeasurable in this VM — its canvas present costs ~400 ms per frame regardless of the buffer (433 ms at 864×1296, 250 ms at 216×324), so the gain is argued from the fill arithmetic, not from a measured FPS |
| surface realism | **coat, grit, foam and stars**: the truck's paint moved from `MeshStandardMaterial` to `MeshPhysicalMaterial` with a 1.0 clearcoat (dark panels 0.75), which adds the tight resin reflection that was missing from the coloured base coat; the glass became a physical dielectric (IOR 1.52, roughness 0.055, clearcoat 1.0, envMapIntensity 1.2, opacity 0.58) so it reflects the PMREM sky at grazing angles instead of reading as dark plastic. The terrain gained `_buildDetailRoughnessTexture()`: a tileable two-scale wrapped-noise field (0.78–1.0, 7.5 m UVs) driving `roughnessMap`, so dust, grit and damp patches catch the sun differently while the ground stays matte. Shore foam stopped being a binary waterline cut-out: it is now a broken, breathing band driven by depth, two ripple frequencies and `shoreTint`, fading as the bank falls away. The night sky gained a jittered one-star-per-square-degree field in `_installCloudDeck`, tinted blue-white/warm, faded from the horizon and mixed under the cloud deck; `uNight` follows the same phase blend as the light (night phase read 0.896 mid-transition), so dusk does not switch a constellation on in one frame. Verified live at `?preset=HIGH`: no `window.__fatal`, no GLSL/console errors, water patch present, terrain roughness map present, paint `clearcoat: 1`, glass `ior: 1.52`, and `skipTo(0.8)` reaches `phase: night` with stars enabled. The VM's preview host needed the existing signed preview URL; the game reaches its lobby, but the new surfaces were not visually inspected in a screenshot |
| weather response | **rain that reaches the ground**: the overcast phase has always been labelled rain, but nothing fell and the terrain stayed dry under the grey lid. `AtmosphereAndPostFX._buildRain()` adds a single 1,800-streak `LineSegments` curtain in a 64 m camera-local volume; drops fall at 18–27 m/s with wind, wrap horizontally around the truck and reset below the camera, so the shower follows a fast drive without sticking to the lens. `TerrainSystem.setWetness()` darkens the shared terrain colour (1.0 → 0.74) and lowers roughness (0.95 → 0.55) while rain falls, then dries over roughly 75 s; it is visual-only, so the authored physics surfaces keep their grip. Verified live at `?preset=HIGH`: overcast reports `rainAmount 0.982`, the curtain becomes visible at opacity 0.375, terrain wetness rose to 0.127 with roughness 0.899 and tint 0.967, no `window.__fatal` and no JS/GLSL console errors beyond the VM's existing ReadPixels perf warning |
| menu CSS cleanup | **one set of rules, no dead menu selectors**: the minimal-menu work had landed as two large override blocks after the existing styles. Those values now live in the base lobby and settings rules, the two override sections are gone, and the settings button sizing is scoped to `.xh-modal` instead of changing every `.xh-btn` (including HUD pills). Removed the dead `.lobbyCard.hidden`, `.lobby.hidden` and `.start-list` rules, merged the duplicate `.xh-pages` and `.xh-adv` declarations, and dropped the no-op footer gap. No controls, tabs, `<details>` or handlers changed. Re-rendered at 1440×900 and 390×844: desktop card 520×266 start / 520×599 garage / 520×368 play, phone 358×253 / 358×632 / 358×360, settings 680×560 / 374×710, zero horizontal overflow, no fatal or JS errors |
| menu visual audit | **the screenshots changed the layout**: desktop (1440×900) and phone (390×844) captures of START / GARAGE / MAP / PLAY and the settings drawer exposed four real problems the geometry checks missed. The centered auto grid was sizing the lobby to max-content (292 px desktop, 283 phone), so a bounded `minmax(0, 520px)` track now renders 520 / 358 px. The phone garage had a horizontal scrollbar and a 911 px card; a three-column paint grid below 480 px brings it to 632 px with no scroll, and 16 px gutters stay inside the scrollbar-adjusted box. Yellow and cream paint names were unreadable on their own swatches, now fixed with a bottom scrim and white labels. Shadow quality no longer splits into a ragged right-aligned orphan (the row is full-width and left-aligned), mobile segmented controls align under their labels, and Play's three launch buttons are full width. Final captures: desktop card 520×599 garage / 520×368 play, phone card 358×632 garage / 358×360 play, settings 680×560 desktop / 374×710 phone, zero horizontal overflow; no fatal or JS console errors. Screenshots are in the untracked `shots/` folder |
| minimal menus | **fewer boxes, same controls**: the lobby dropped its decorative four-segment progress track, the three-step checklist and the three-line shortcut wall (the track's dead CSS and `_flowSegs` lookup were then removed), leaving the `01 / 04` step line, one-line pitch, one footer hint (`WASD drive · C camera · Esc settings`) and the existing Back/Next flow. the lobby card is now a flat 520 px, 8 px-radius panel with no backdrop blur or glow; map-card lift, accent glow and rounded section treatments were removed. The settings drawer became a flatter 680 px panel with no background blur, compact 8–12 px spacing, section dividers instead of nested cards, and shorter tab labels (`Graphics` / `Controls` / `Audio`); all tabs, toggles, sliders, advanced `<details>` and handlers remain. Live checks at 432×648: card 367 px wide, modal 415 px, zero horizontal overflow on both, settings content scrolls 65 px vertically as intended, the lobby advanced from START to GARAGE, the settings button and drawer opened, and no fatal or JS console error appeared |
| realistic pass 3 | **contact, self-shading and a photographic frame**: `OffroadVehicle` gains a contact-shadow patch (`_buildContactShadow`, tracked by `_updateContactShadow` from the averaged wheel contact points and ground normals) — a shadow map removes direct sun but not the sky the chassis blocks, so without it a slab hovering a metre over the dirt reads as floating; the patch is laid on the ground plane, turned to the heading, smoothed against the faceted terrain, faded and spread with altitude, and kept wider than the body so its penumbra is visible from a chase camera. The sky's cloud deck now self-shadows (second sampling of the field along the sun's azimuth: lit shoulder, shaded lee, darker bases, with the white lift scaled by sky luminance so a night deck stays dark). The post chain ends in `FILM_GRAIN_SHADER`: 0.012 grain weighted to the shadows plus half an 8-bit step of dither, which removes the banding in the scattering gradient. Verified in the browser at `?preset=HIGH`: no `window.__fatal`, lobby → solo expedition renders, grain pass enabled, contact patch placed under all four grounded wheels (opacity 0.62, ~0.9 m below the chassis) |
| mobile steering | **a held turn now survives the phone.** Two writers were erasing the on-screen steering axis after it was set. `ExpeditionHUD._onOrientation` (TILT steering) overwrites `held.steerAxis` on every sensor event, so with `steeringStyle: 'tilt'` a wheel drag was replaced by the phone's tilt — usually level, i.e. zero — on the next 60 Hz event, and the wheel graphic turned while the truck went straight. Tilt is now ignored while a finger is on the wheel or an arrow pad (`_steerDirect`), and resumes on release. `applySettings()` also zeroed `held.steerAxis` on *every* settings notification; the optimiser emits one per frame-rate-governor step, which on a struggling phone is several a second, so a held turn snapped straight while the wheel stayed rotated and the player had to keep wiggling their thumb. The axis is now cleared only when the steering style actually changes. Verified at a 390–432 px touch viewport: wheel and arrows both drive `steerInput` to ±1, a governor-style `applySettings` no longer disturbs a held −0.64, a style switch still clears it, and tilt still steers (gamma −25 → −1) when nothing is held |
| realistic pass 2 | **aliasing, occlusion, grain and clouds**: the composer's half-float target now requests 4× MSAA (0 on `LOW`) — the canvas `antialias` flag never applied to anything drawn through a composer target, so the graded frame was aliased. The terrain bakes ambient occlusion into its vertex colours (each vertex darkened by how far it sits below the mean of ±2 and ±6 cell rings, capped at 26 %, so a 4 m wash bottom loses about a fifth of its skylight) and gained `_buildDetailNormalTexture`, a tileable value-noise normal map answering the grazing-sun problem the albedo grain could not. `shadowRadius` 3/4 → 2/2.5 keeps cast shadows in contact with the ground. The physical sky got the cloud deck it was missing: `AtmosphereAndPostFX._installCloudDeck` injects a noise layer into the `Sky` fragment shader in spherical coordinates, fades it out just above the horizon (where a chase camera spends its sky), tints it from the sky's own radiance, and blends `cloudCover` per phase (dawn 0.70, golden 0.72, overcast 0.30 for a closed lid, night 0.68), fading out over the bottom 8° of the dome so the horizon keeps the scattering gradient. The custom uniforms must be declared in the GLSL by hand — a `ShaderMaterial` does not inject them, and an undeclared uniform fails the program with `useProgram: program not valid` and no sky at all. Verified in the browser: no `window.__fatal`, sky renders with the deck, truck shadow and ground grain visible at `?preset=HIGH` |
| dune winch line | **crests with something to hook on**: `WORLD_DEF.anchors` adds seven authored posts across the open erg (`WINCH_LINE`, −720…−240), registered as `pole` anchors with the same non-colliding body as a route marker, and signed `WINCH LINE` at its east end. `WORLD_DEF.mesaFreeRegions = ['erg']` keeps `MesaField` out of the sand sea, which removes the 16 m box collider the restart study hit 15.8 m up a face (the 39 % pitch is untouched terrain and is not re-graded); the valley passes an empty set and rebuilds the same rock. A fourth fuel stop (Redwater Fuel, −560/−640) closes the 1.5 km gap at the oasis |
| co-op world match | **a room is one world**: `host-sync` now carries `mapId`/`mapLabel`, and a joiner on the other map is told which world the host is driving, sends the room code to `sessionStorage` (`INORLD_REJOIN`), disconnects and reloads into `?map=<host>`; `main.js` rejoins the same code once the new heightfield exists. Before this, a dune-sea host and a valley joiner shared one seed, spawn point and mission state across two different terrains |
| sand prompts | **sand says what it wants**: 1.6 s of throttle-on-sand wheelspin (maximum slip above 0.45, under 12 km/h) prompts `PRESS X TO AIR DOWN` above 16 psi and `EASE OFF AND KEEP MOMENTUM` below it, on a 15 s cooldown, naming the key that exists. Sand also stopped staining the truck: it accumulates a pale dust film (`TactileVFX.dust`, washed off by water) instead of routing through the brown mud coat |
| dune sea restart | **the tyre-pressure lesson, measured**: eight erg faces (23–24 % sustained, 4–10 m to the crest) driven from a standstill. Stock 4H/22 psi crests 1 of 8; 4L at 22 or 18 psi also 1 of 8; 14 psi 6 of 8, 10 psi 6 of 8 in both ranges and in 4L manual 2nd, 8 psi 6 of 8. The range is not the lever — `psiGripFactor` 0.55 → 0.82 is — and 4L manual 1st is worse (4 400 rpm limiter). The two failures at every pressure are a 39 % pitch and a mesa box collider crossing one face at 15.8 m, not sand |
| corridor hook | **the corridor grader lost its sentinel**: the flat platform was switched on by `corridorScale > 1` (a world asking for `0.9` silently got none) and rebuilt `width × scale + pad` inline; it is now an explicit `corridorCore` fraction of the corridor, and the `maxCut` raise is three lines instead of nine. Both worlds rebuild bit-identically — valley heights/biome/water checksums and dune heights unchanged — and `maxCut` was re-checked by dropping it: only two Erg Highway crests change (3.9 m → 2.4 m of cut), so it stays |
| dune sea | **a second, selectable world**: `Atlas.js` chooses between the valley and a new `DuneAtlas.js` before the heightfield is generated and re-exports the chosen world under the names every consumer already imported; `?map=dunes` selects it, the lobby's EXPEDITION MAP buttons reload with the parameter, and the lobby itself became scrollable (`place-content: safe center` + `overflow-y: auto`) so the taller card could not clip the start buttons out of reach on a short window. The dune world adds a warped transverse dune field (6–19 m crests, 155 m spacing), a hardpack salt pan, a 12→46 m stepped basalt rim, a 5 m-deep lake with a dry loop road, five roads, two unmarked trails, four towers, three fuel stops and five signs; its `WORLD_DEF` supplies the landform, a far-away river (so no ford or bank-trail code runs), a 900-tree scrub budget and its spawn. `TerrainSystem` gained the world hooks (baseHeight, river, localTrails, unmarked, bankTrail, trees/sandTrees, spawn) plus a data-driven surface descriptor and `snowLine`/`sage` palette flags — the valley's own path is the default branch, and its scatter drew the same 9 000 trees, 900 boulders, 26 000 pebbles and 112 700 foliage instances as before. `TrailAtlas` gained the four dune grounds in its palette, with a sand fallback for an unknown region. The lobby's map selector was also improved: a 3-column card grid (`.map-grid`) with titles, subtitles and gold-border selection, collapsing to 1 column on phones. |

| mobile landscape | **a quieter phone cockpit**: short landscape hides the duplicated PSI/drivetrain/gate panels, the atlas canvas, the progress bar and the FPS readout, shrinks the wheel to 104 px and pedals to 120 px, and keeps one compact top row; a new `[data-xh-hud-toggle]` button toggles `body.xh-hud-off`, which hides every panel and extra control and leaves only the wheel/arrows, gas and brake, staying visible as `SHOW` to bring the HUD back. The button is bottom-centre in landscape and above the wheel in portrait; emulated 844×390 and 390×844 touch viewports showed no overlaps and no console errors |

| black river | **a third, playable world**: `MichiganAtlas.js` adds Black River — 6 regions, 8 roads/trails, 4 timber lookouts, 4 fuel stops, 8 signs, 11 named POIs, 6 upgrade crates and 3 permanent crossings — selected by `?map=michigan` from a new lobby button. `TerrainSystem` gained `clearings`, `surfaceZones` and `fordFloorAt`: settlement pads are flattened before grading, wet fields/known mud holes are classified off-trail, and a bridge deck pins the approach to the deck instead of the 0.85 m ford. `MichiganField` merges Smithville, the farm, mill, works and dam into per-site meshes (culled past 520 m), builds the three decks, persists upgrade crates in `INORLD_UPGRADES_michigan` and tops a parked truck up at the garage; `PointsOfInterest` keeps timber lookouts and skips ruins (`towerStyle: 'timber'`, `ruins: false`), `MesaField` is not built, and `TrailAtlas` marks POIs as diamonds and upgrades as cool dots. The Old Bridge is a 96 m plank span: two loads from the mill build it, with deck and ramp colliders. Verified in a Node harness: spawn `(-60.0, 6.61, -218.0)`, worst trail leg 8.1 %, bridge centres dry at `5.60 / 5.80 / 8.60`, river 0.95 m deep away from them, farm `mud`, old-bridge deck `6.23`; mission harness rebuilt the span on load 2 with 3 bodies. Not visually inspected and not driven in browser |

Earlier work still in force: 150 m chunked props with distance LOD and far proxies,
catenary wires removed, poles on one side only, shadow pass throttled, water mirror
cadence, ground chunks culled past `1.6 ×` fog, half-res bloom, physics catch-up
capped at 3 ticks, HUD at 12.5 Hz, atmosphere fog scale 0.34.
| mobile landscape | **a quieter phone cockpit**: short landscape hides the duplicated PSI/drivetrain/gate panels, the atlas canvas, the progress bar and the FPS readout, shrinks the wheel to 104 px and pedals to 120 px, and keeps one compact top row; a new `[data-xh-hud-toggle]` button toggles `body.xh-hud-off`, which hides every panel and extra control and leaves only the wheel/arrows, gas and brake, staying visible as `SHOW` to bring the HUD back. The button is bottom-centre in landscape and above the wheel in portrait; emulated 844×390 and 390×844 touch viewports showed no overlaps and no console errors |
| black river | **a third, playable world**: `MichiganAtlas.js` adds Black River — 6 regions, 8 roads/trails, 4 timber lookouts, 4 fuel stops, 8 signs, 11 named POIs, 6 upgrade crates and 3 permanent crossings — selected by `?map=michigan` from a new lobby button. `TerrainSystem` gained `clearings`, `surfaceZones` and `fordFloorAt`: settlement pads are flattened before grading, wet fields/known mud holes are classified off-trail, and a bridge deck pins the approach to the deck instead of the 0.85 m ford. `MichiganField` merges Smithville, the farm, mill, works and dam into per-site meshes (culled past 520 m), builds the three decks, persists upgrade crates in `INORLD_UPGRADES_michigan` and tops a parked truck up at the garage; `PointsOfInterest` keeps timber lookouts and skips ruins (`towerStyle: 'timber'`, `ruins: false`), `MesaField` is not built, and `TrailAtlas` marks POIs as diamonds and upgrades as cool dots. The Old Bridge is a 96 m plank span: two loads from the mill build it, with deck and ramp colliders. Verified in a Node harness: spawn `(-60.0, 6.61, -218.0)`, worst trail leg 8.1 %, bridge centres dry at `5.60 / 5.80 / 8.60`, river 0.95 m deep away from them, farm `mud`, old-bridge deck `6.23`; mission harness rebuilt the span on load 2 with 3 bodies. Not visually inspected and not driven in a browser |
| HUD legibility | **instruments that say what they mean**: the PSI dial gained ten-degree tick marks with `8` / `35` end labels, its numeric readout moved into a flex row with its own `PSI` unit so it no longer collides with the SVG label, and the duplicated `18 TRAIL` button was removed (the block is now `− PSI` / `+ PSI` over the three presets). The RPM arc draws its redline as a rust band for the top 17.5 % and turns rust above 82 %; HUD and cockpit controls got `:focus-visible` rings and a 1 px press offset. Stylesheet `?v=8` |
| minimal HUD | **quiet by default**: the cluster now opens in `body.xh-minimal` — speed, RPM, gear, fuel, the `NEXT` objective with its bearing arrow and the top-bar actions; the CTIS cluster, drivetrain rockers, chassis lamps, winch bar, shift gate, room code, squad list, counters, mission bar, atlas, FPS and preset pills are hidden. A new `[data-xh-density]` top-bar button toggles `MINIMAL` / `FULL`, keeps `aria-pressed` in step and persists the choice as `INORLD_HUD_MINIMAL` (`'0'` means full). Nothing functional was removed: hidden switches keep their handlers and every keyboard shortcut still works. Stylesheet `?v=9` |

Earlier work still in force: 150 m chunked props with distance LOD and far proxies,
catenary wires removed, poles on one side only, shadow pass throttled, water mirror
cadence, ground chunks culled past `1.6 ×` fog, half-res bloom, physics catch-up
capped at 3 ticks, HUD at 12.5 Hz, atmosphere fog scale 0.34.

| depth pass | **the ground threw no shade**: `TerrainSystem.updateLOD` gives `castShadow` to the ground chunks that can reach into the sun's 96 m shadow box — `min(140, viewCutoff × 0.55)` m, so ~2–6 chunks of 5 408 triangles at the 12.5 Hz cadence, shrinking on its own with ladder rungs 3/4 and off entirely on `LOW` (`setGroundShadowRange(0)`) — with `shadowSide = FrontSide` (a heightfield is a single sheet, and back faces write nothing) and `sun.shadow.normalBias` 0.035 → 0.06 for the 4.9 m facets. The baked AO gained a third ±14 cell (69 m) ring at 0.012/metre capped at 18 %, so a basin 20 m below its rims loses a fifth of its skylight instead of matching the ridge above it. `_applyAerialPerspective()` tints the fog colour by heading once per frame (warm/bright into the sun, cooler away, scaled by sun intensity and damped by rain), dividing the previous frame's tint back out so it cannot compound. Verified in the browser at `?preset=HIGH`: no fatal, `shadowSide` 0, `lodStats.groundCasters` 2–6, fog hex shifts from `e2d8d6` toward the sun; a back-to-back A/B render of the same frame with `shadowMap.enabled` toggled changed 301 410 of 1 119 744 pixels (max channel delta 350, 27 % of the frame), so the pass really is shading the scene rather than compiling away. `node --check` clean on all three files. Frame rate is still **unmeasurable** in this VM (software GL, ~1 FPS at any buffer size); the added cost is the bounded shadow-pass geometry above, not a per-frame pass.

| wasm core stage 1 | **a solver-backed core exists, standalone**: `wasm/core-rust/` builds Rapier 0.22 + a 1:1 port of the `OffroadVehicle` TUNE/drivetrain controller to a 728 KB import-free wasm module with a zero-copy state buffer and `init_world`/`set_input`/`step`/`state_ptr` ABI. `node tests/wasm-core.test.mjs` (26 checks) settles it at 0.983 m on four struts, drives 43.1 m to 47 km/h in 5 s, steers, brakes and climbs a 12 % ramp with no NaN and no trap; 6 000 ticks run in 44 ms. **It is not wired into the game** — cannon-es and `OffroadVehicle.js` still own the browser frame — and no parity trace, browser drive test, FPS delta or JS-footprint cutover has been done yet. Invariant 2 is amended to permit the port only through that parity gate |

| webassembly corridor | **the road network left the interpreter too**: `wasm/assembly/terrain-core.ts` gained `buildTrailField`, which replaces the O(vertices × waypoint legs) pass in `TerrainSystem._buildTrailField` — the nearest resampled leg of every trail and road, the inverse-distance blend of their graded heights and widths, and eight corridor diffusion passes — sweeping the shipped 417² grid through six boundary crossings instead of yielding between rows. The JavaScript reference moved into a new `src/TrailField.js` (fallback, or forced with `?nowasm`), and both sides now measure distance with `TrailField.hypot2`, a reimplementation of the engine's scale-then-root `Math.hypot`: plain `sqrt(a²+b²)` disagreed on 749 675 of 2 000 000 sampled pairs, and a different distance grades a different road. `tests/wasm-trailfield.test.mjs` adds 25 checks — `Object.is` equality of all four corridor grids over three synthetic networks including duplicate waypoints, hypot parity, the `1e9` sentinel, width/diffusion sanity and both refusal paths. Bench: corridor field 187.1 → 87.0 ms (×2.15) on an 11-path / 429-leg network; module 3 079 → 4 765 bytes. `terrain.trailFieldBackend` reports the active path |

| webassembly core | **generation's hot loops compiled to wasm**: `wasm/assembly/terrain-core.ts` (AssemblyScript, built with `npm --prefix wasm run build` into a committed 3 KB `src/wasm/terrain-core.wasm`) now owns the seeded simplex noise, the fBm stack and the baked heightfield occlusion; `TerrainCore.makeNoise()` hands `TerrainSystem` wasm-backed streams and `bakeAO()` runs the 24-sample sweep through two preallocated scratch buffers. Bit-parity is asserted, not assumed: `tests/wasm-terrain.test.mjs` compares with `Object.is` over five seeds, four octave counts, the full 417² grid and the whole colour buffer (33 checks), and the shipped build loaded with `?nowasm` and without produces identical FNV hashes of `heights` `ce596164`, `biomeGrid` `6d84f29e`, `waterGrid` `8659e3b4`, `slopeGrid` `8f15211e` and `meshColors` `eac02f2d` (valley) and of `heights` `8d73c70b`, `biomeGrid` `3a4dccd7`, `meshColors` `520b5efd` (Black River) — `terrain.noiseBackend` reads `js` then `wasm`, no fatal, no console errors. The dune sea boots through wasm as well (`heights` `bf469f46`, 900 scrub, no fatal). `tests/wasm-bench.mjs`: fBm 62.5 → 43.6 ms per 400k samples (×1.43), occlusion 52.1 → 11.7 ms (×4.46). The DOM/HUD, WebGL, audio, networking and the vehicle controller stay in JavaScript because they are host surfaces, not compute; a missing module falls back to `Noise.js` with the same world.

---

## 23. Verification checklist

**Static**

```bash
for f in src/*.js src/audio/*.js; do node --check "$f" || echo "FAIL $f"; done
```

**Runtime smoke** (any browser)

1. `python3 serve.py` → open the page. `#boot` must gain `.done`; `window.__fatal`
   must stay `undefined`.
2. Start **SOLO EXPEDITION** from the lobby; the truck must settle on its wheels
   (no sinking, no launch), HUD speed/gear/RPM must live-update.
3. Drive through mud and water; check surface label, sinkage, ruts, water splash.
4. `?test`: the proving-ground audit table prints and every zone is reachable.
5. Co-op: host a room, join from another tab with the code; both trucks mirror at
   20 Hz, mission and winch events propagate.
6. Trail Atlas: in solo, the rounded rectangle shows faceted ground, turquoise
   water, final roads/trails and a centred chevron pointing up; the terrain turns
   beneath it and the north arrow still seeks north. The objective is amber inside
   the 200 m view and an edge arrow outside it. Inspect
   `__game.expeditionHUD.map.{buildMs,lastDrawMs,facets,pathCount}`; do not assume a
   sub-millisecond draw on every device.
7. Progress: scout a tower, deliver a bundle, reload — the tower stays scouted,
   `TIMBER` still shows the delivery and a finished bridge is still driveable
   (`__game.missionManager.getState()`). Join a room as a guest and confirm
   `INORLD_EXPEDITION` is left untouched.
8. Lobby flow: `01 START` → `GARAGE` → `EXPEDITION MAP` → `PLAY`; BACK walks
   back a step, STEP `01` hides BACK, and the PLAY step names the loaded map.
   Pick a different map card and the reload must reopen on PLAY.
9. `?map=michigan`: the lobby's BLACK RIVER button reloads into it; `__map.id`
   must be `michigan`. Check `__michigan.sites.length` (buildings + 3 decks), that
   the mill/farm/works/dam stand clear of their roads, and that the three
   permanent crossings are dry under the deck. Deliver two plank loads and drive
   the Old Bridge both ways; collect a crate and reload — it stays collected.

**Performance**

1. `__targetFps` must be `60`; `__fpsScale` must never fall below `1`.
2. Watch `__fpsScale` and `__fpsDegrade` while driving: the ratio may fall toward
   1×, then the ladder should only move when the frame rate is genuinely short and
   should hand rungs back after sustained headroom.
3. `__game.renderer.info.render.calls` after a drawn frame: expect ≈ 500–540 calls
   / ~236k triangles (the mesa tiles are culled), not ~595k.
4. `__game.terrain.colliderStats.live` should stay small (≈ 5–15) and follow the
   truck as you drive; `total` should match the scattered props.
5. `__boot.longTasks` should show no multi-hundred-ms tasks during play.
6. **Cloud VM caveat:** this environment's rAF is pinned to 60 Hz and its virtual
   GPU stalls ~400 ms per canvas readback, so a 60 FPS readout is impossible there
   by construction. Validate with draw-call/triangle counts and JS timings, and
   state honestly that the frame rate itself was not observed.
