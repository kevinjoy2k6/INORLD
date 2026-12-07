/* ============================================================================
 * AtmosphereAndPostFX — living sky, golden hour, night trail runs, bloom
 *
 *  - Real three.js Sky shader + PMREM environment lighting (sun reflections on
 *    paint, chrome and snow) regenerated only when the light actually changes.
 *  - A full day/night cycle through four authored phases:
 *        Dawn Mist -> Golden Hour -> Overcast (rain/snow) -> Night
 *    The host owns the clock and broadcasts it, so a squad watches the same
 *    sunset (see sendTimeSync/applyTimeSync).
 *  - FogExp2 whose density grows with height and with the selected phase.
 *  - A camera-local rain curtain during the overcast phase, paired with terrain
 *    wetness that darkens the ground, tightens its specular response and dries
 *    out gradually after the shower.
 *  - EffectComposer (RenderPass + bloom + grade + sharpen + OutputPass, all
 *    linear) on MEDIUM/HIGH; a plain forward pass on LOW.
 *  - Night driving: SpotLight headlights, glowing
 *    tail, brake and reverse lamps on truck + trailer.
 *  - Campfire outposts (flicker + embers) with a co-op rest action, and a
 *    cinematic photo mode with free-fly camera, FOV/DOF controls and a
 *    stylised INORLD watermark.
 * ========================================================================== */

import * as THREE from 'three';
import { Sky } from 'three/addons/objects/Sky.js';
import { makeCloudNoiseTexture } from './StyleOverhaul.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';

/* ---- authored phases --------------------------------------------- */
/* `t` runs 0..1 across a full day. Each phase owns its look. */
const PHASES = [
  {
    id: 'dawn',
    label: 'DAWN MIST',
    t0: 0.0,
    // 4 degrees put almost no light on flat ground (N.L = sin(4 deg) = 0.07),
    // so the basin read as flat blue-grey and only the cliff tops caught any
    // sun. Nine degrees still gives long shadows but lights the valley floor.
    elevation: 9,
    azimuth: 100,
    sunColor: 0xffd2a4,
    // ACES exposure needs a key that is clearly stronger than the sky fill,
    // or every surface flattens into the same pale wash.
    sunIntensity: 2.6,
    ambient: 0xdbe5ef,
    ambientIntensity: 0.55,
    fogColor: 0xc2d0dc,
    fogDensity: 0.0095,
    exposure: 0.8,
    bloom: 0.1,
    turbidity: 7.0,
    rayleigh: 2.6,
    mieCoefficient: 0.006,
    mieDirectionalG: 0.82,
    // Fraction of the cloud deck that has closed over. A phase owns it the same
    // way it owns the scattering: thin high cloud at dawn, a broken deck by
    // noon, and a solid lid for the overcast phase.
    cloudCover: 0.7,
    night: false,
    weather: 'mist',
  },
  {
    id: 'golden',
    label: 'GOLDEN HOUR',
    t0: 0.25,
    // 13 degrees lit the ground at 0.22 of full strength: every flat surface
    // went brown while the cliff faces blazed. The reference sun sits high
    // enough to light the whole basin evenly.
    elevation: 42,
    azimuth: 205,
    // These are the tuned values, not the pre-linear ones. The phase used to
    // sit under a latched GOLDEN_MEADOW preset, so its own 3.1-intensity orange
    // sun was never actually rendered; under linear tone mapping that value
    // clips every lit surface to white. The high-key palette lives here now.
    sunColor: 0xfff2d8,
    sunIntensity: 2.9,
    ambient: 0xf0e2d4,
    ambientIntensity: 0.5,
    fogColor: 0xedc9b7,
    fogDensity: 0.0042,
    exposure: 0.72,
    bloom: 0.12,
    turbidity: 2.4,
    rayleigh: 1.6,
    mieCoefficient: 0.0035,
    mieDirectionalG: 0.86,
    cloudCover: 0.72,
    night: false,
    weather: 'clear',
  },
  {
    id: 'overcast',
    label: 'OVERCAST',
    t0: 0.5,
    elevation: 40,
    azimuth: 330,
    // Diffuse, not dim: an overcast lid is mostly ambient, and with linear
    // tone mapping a weak key plus a dark sky just went muddy. The grey comes
    // from turbidity below, the light from the hemisphere.
    sunColor: 0xc3ceda,
    sunIntensity: 1.6,
    ambient: 0xb4c2d0,
    // Overcast is diffuse by definition, so the fill still carries most of the
    // scene — but not so much that the world becomes a white sheet.
    ambientIntensity: 0.95,
    fogColor: 0x93a3b2,
    fogDensity: 0.0075,
    exposure: 0.85,
    bloom: 0.07,
    turbidity: 16.0,
    rayleigh: 0.5,
    mieCoefficient: 0.02,
    mieDirectionalG: 0.55,
    // A rain phase needs a closed lid, not a gradient: this is the phase where
    // the cloud deck is most of the sky the player sees, so the threshold sits
    // low enough that the gaps between cells close up.
    cloudCover: 0.3,
    night: false,
    weather: 'rain',
  },
  {
    id: 'night',
    label: 'NIGHT TRAIL',
    t0: 0.75,
    // A moon above the ridge, not a sun below it. At -14 degrees the key light
    // contributed nothing to the ground, and the old ACES curve happened to
    // lift the ambient into a legible blue; under linear tone mapping the same
    // numbers collapsed to near-black, and the headlights only lit the ruts.
    elevation: 16,
    azimuth: 25,
    sunColor: 0xa9c0ec,
    sunIntensity: 0.55,
    ambient: 0x2f4665,
    ambientIntensity: 0.35,
    fogColor: 0x0b1522,
    fogDensity: 0.014,
    exposure: 1.1,
    bloom: 0.34,
    turbidity: 1.2,
    rayleigh: 0.35,
    mieCoefficient: 0.001,
    mieDirectionalG: 0.9,
    cloudCover: 0.68,
    night: true,
    weather: 'clear',
  },
];

const DAY_SECONDS = 300; // one full cycle in 5 minutes of driving

/*
 * Edge sharpen, applied after the grade and before tone mapping.
 *
 * The low-poly look lives or dies on crisp silhouettes: bloom, fog and the
 * half-resolution output buffer all smear edges, and soft edges make a
 * faceted world read as a blurry one. A nine-tap unsharp mask takes back about
 * a pixel of that without the ringing a full-strength sharpen leaves on the
 * sky. The amount is modulated by local contrast so flat areas (fog, haze,
 * paint) stay smooth and only real edges get the boost.
 */
const SHARPEN_SHADER = {
  uniforms: {
    tDiffuse: { value: null },
    uTexel: { value: new THREE.Vector2(1 / 1280, 1 / 720) },
    uStrength: { value: 0.5 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );
    }`,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform vec2 uTexel;
    uniform float uStrength;
    varying vec2 vUv;

    void main() {
      vec4 base = texture2D( tDiffuse, vUv );
      vec3 c = base.rgb;

      vec3 n = texture2D( tDiffuse, vUv + vec2( 0.0, uTexel.y ) ).rgb;
      vec3 s = texture2D( tDiffuse, vUv - vec2( 0.0, uTexel.y ) ).rgb;
      vec3 e = texture2D( tDiffuse, vUv + vec2( uTexel.x, 0.0 ) ).rgb;
      vec3 w = texture2D( tDiffuse, vUv - vec2( uTexel.x, 0.0 ) ).rgb;
      vec3 ne = texture2D( tDiffuse, vUv + uTexel ).rgb;
      vec3 nw = texture2D( tDiffuse, vUv + vec2( -uTexel.x, uTexel.y ) ).rgb;
      vec3 se = texture2D( tDiffuse, vUv + vec2( uTexel.x, -uTexel.y ) ).rgb;
      vec3 sw = texture2D( tDiffuse, vUv - uTexel ).rgb;

      vec3 blur = ( n + s + e + w ) * 0.15 + ( ne + nw + se + sw ) * 0.1;
      vec3 detail = c - blur;

      // Only crisp real edges: haze and flat paint keep their gradient.
      float edge = smoothstep( 0.003, 0.045, length( detail ) );
      float amount = uStrength * ( 0.4 + 0.6 * edge );

      gl_FragColor = vec4( max( c + detail * amount, 0.0 ), base.a );
    }`,
};

/*
 * Final camera pass: film grain and dither, in display space.
 *
 * Two artifacts of a clean digital render give a low-poly world away: the sky's
 * smooth scattering gradient quantises into visible bands in 8 bits, and every
 * surface is mathematically noiseless, which no real lens or sensor is. Grain
 * in the shadows with a sub-Step dither before the canvas quantises fixes both,
 * and it has to run after OutputPass because a linear HDR buffer is not where
 * either artifact lives.
 */
const FILM_GRAIN_SHADER = {
  uniforms: {
    tDiffuse: { value: null },
    uTime: { value: 0 },
    uGrain: { value: 0.012 },
    uDither: { value: 1 / 255 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );
    }`,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform float uTime;
    uniform float uGrain;
    uniform float uDither;
    varying vec2 vUv;

    float hash( vec2 p ) {
      return fract( sin( dot( p, vec2( 12.9898, 78.233 ) ) ) * 43758.5453 );
    }

    void main() {
      vec4 texel = texture2D( tDiffuse, vUv );
      vec3 c = texel.rgb;

      // Per-pixel noise, re-seeded every frame so it crawls like film rather
      // than sitting on the screen as a static pattern.
      float grain = hash( gl_FragCoord.xy + fract( uTime ) * vec2( 137.0, 311.0 ) ) - 0.5;
      float luma = dot( c, vec3( 0.299, 0.587, 0.114 ) );
      // Shadows and midtones carry the grain; a bright sky stays clean.
      c += grain * uGrain * mix( 1.4, 0.3, smoothstep( 0.15, 0.9, luma ) );

      // Half an 8-bit step of noise is enough to break a banded gradient: the
      // eye averages the dither away and the steps disappear.
      c += ( hash( gl_FragCoord.xy * 1.7 ) - 0.5 ) * uDither;

      gl_FragColor = vec4( clamp( c, 0.0, 1.0 ), texel.a );
    }`,
};

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function lerpColor(out, a, b, t) {
  out.setHex(a).lerp(new THREE.Color(b), t);
  return out;
}

export class AtmosphereAndPostFX {
  constructor({
    renderer,
    scene,
    camera,
    sun,
    hemisphere,
    skyDome = null,
    quality,
    vehicle,
    trailer,
    terrain,
    networkManager = null,
    missionManager = null,
  }) {
    this.renderer = renderer;
    this.scene = scene;
    this.camera = camera;
    this.sun = sun;
    this.hemisphere = hemisphere;
    this.skyDome = skyDome;
    this.quality = quality;
    this.vehicle = vehicle;
    this.trailer = trailer;
    this.terrain = terrain;
    this.networkManager = networkManager;
    this.missionManager = missionManager;

    this.time = 0.28; // start in golden hour
    this.running = true;
    this.phase = PHASES[1];
    // A style preset can lock the lights to a fixed look. This is the ONLY
    // other writer of sun/ambient/fog besides the phase blend below, and it is
    // applied as part of that single write. Two systems each setting the sun
    // every frame makes the whole world strobe.
    this.styleOverride = null;
    this.night = false;
    this.weather = 'clear';
    this.daySeconds = DAY_SECONDS;

    this._pmrem = new THREE.PMREMGenerator(renderer);
    this._pmrem.compileEquirectangularShader();
    // Sun direction the current environment map was built from, so the rebuild
    // can be skipped while the sky is effectively unchanged.
    this._lastEnvDir = new THREE.Vector3();
    this._envRT = null;
    this._envDirty = true;
    this._envTimer = 0;

    this._tmpColor = new THREE.Color();
    this._snowFog = new THREE.Color(0xd6e2ec);
    this.weatherMode = 'clear';
    // Rain amount follows the phase blend; wetness follows rain, but lags it so
    // a shower soaks in and then dries for longer than it fell.
    this.rainAmount = 0;
    this.wetness = 0;
    // 240 m was the whole draw of a 640 m valley. On 2 km of ground the
    // treeline has to be two or three ridges out before the haze takes it.
    this.viewDistance = 380;
    this._sunDir = new THREE.Vector3();
    // Aerial-perspective state: the multiplier applied to the fog colour last
    // frame (undone before the next one is computed) and its working vectors.
    this._aerialTint = new THREE.Vector3(1, 1, 1);
    this._aerialForward = new THREE.Vector3();

    /* ---- sky ---- */
    if (this.skyDome) this.skyDome.visible = false; // replaced by the Sky shader
    this.sky = new Sky();
    // The camera far plane is 1200 m, so the dome has to live inside it —
    // the Sky shader only cares about view direction, not distance.
    this.sky.scale.setScalar(900);
    this.sky.material.depthWrite = false;
    this.scene.add(this.sky);

    const u = this.sky.material.uniforms;
    u.turbidity.value = 2.4;
    u.rayleigh.value = 1.6;
    u.mieCoefficient.value = 0.0035;
    u.mieDirectionalG.value = 0.86;
    // Real skies are never the clean gradient a scattering model produces on
    // its own; a broken cloud deck is what makes the horizon read as air.
    this._installCloudDeck();

    /* ---- fog + ambient ---- */
    this.scene.fog = new THREE.FogExp2(0xd9c9b0, 0.008);
    this.scene.background = null; // the Sky shader is the background now

    /* ---- rain ---------------------------------------------------- */
    this._buildRain();

    /* ---- post ---------------------------------------------------- */
    this.composer = null;
    this._buildComposer();

    /* ---- vehicle lighting ---- */
    this._buildVehicleLights();

    /* ---- campfires ---- */
    this.campfires = [];
    this._emberGeometry = new THREE.BufferGeometry();
    this._emberPool = null;

    /* ---- photo mode ---- */
    this.photo = {
      active: false,
      fov: 55,
      dof: 0.35,
      yaw: 0,
      pitch: 0,
      pos: new THREE.Vector3(),
      dragging: false,
    };
    this._photoKeys = new Set();
    this._buildPhotoUI();
    this._bindPhotoInput();

    // Legacy day-time beam ghosts belong to the new system now.
    this.vehicle.setHeadlights?.(false);
    this.setHeadlights(false);
    this.applyPhase(0, true);
  }

  /* ================================================================== *
   *  cloud deck
   * ================================================================== */

  /**
   * Draw a cloud layer inside the physical sky shader.
   *
   * The Sky shader is a pure scattering solution, so the sky it produced was a
   * flawless, empty gradient — the single most artificial thing left in the
   * frame. The deck is sampled in spherical coordinates (azimuth, elevation)
   * rather than from a plane at a fixed altitude: a plane projection stacks the
   * whole layer into a few pixels at the horizon, which is exactly where a chase
   * camera spends its sky. Density and colour come out of the sky's own radiance, so
   * the deck is white at noon, peach at golden hour and nearly black at night
   * without a single extra uniform knowing what time it is.
   */
  _installCloudDeck() {
    const material = this.sky?.material;
    if (!material || material.userData.cloudsInstalled) return;
    const marker = 'gl_FragColor = vec4( retColor, 1.0 );';
    if (!material.fragmentShader.includes(marker)) return;

    this._cloudMap = makeCloudNoiseTexture(256);
    material.uniforms.uCloudMap = { value: this._cloudMap };
    material.uniforms.uCloudCover = { value: 0.66 };
    material.uniforms.uCloudDrift = { value: new THREE.Vector2(0.13, 0.04) };
    // x = elevation stretch, y = tiles across the full sky.
    material.uniforms.uCloudLayer = { value: new THREE.Vector2(1.7, 3.0) };
    // Twilight fades the star field in and out with the phase blend instead of
    // switching it on at the exact frame the night flag flips.
    material.uniforms.uNight = { value: 0 };

    // A ShaderMaterial does not inject custom uniforms into the GLSL: they have
    // to be declared in the shader itself or the program fails to link and the
    // sky stops drawing entirely.
    material.fragmentShader = material.fragmentShader
      .replace(
        'void main() {',
        /* glsl */ `
      uniform sampler2D uCloudMap;
      uniform float uCloudCover;
      uniform vec2 uCloudDrift;
      uniform vec2 uCloudLayer;
      uniform float uNight;

      float starHash( vec2 p ) {
        return fract( sin( dot( p, vec2( 127.1, 311.7 ) ) ) * 43758.5453 );
      }

      void main() {`,
      )
      .replace(
      marker,
      /* glsl */ `
      // ---- stars ----
      // A scattering model has no stars in it, so night was a clean blue-black
      // gradient and read as an empty backdrop rather than a sky. One star per
      // roughly square degree, jittered inside its cell so the grid never
      // shows, then faded out toward the horizon and mixed under the clouds.
      if ( uNight > 0.0 && direction.y > 0.01 ) {
        vec2 starCoord = vec2( atan( direction.z, direction.x ), asin( clamp( direction.y, -1.0, 1.0 ) ) ) * 57.29578;
        vec2 starCell = floor( starCoord );
        vec2 starFrac = fract( starCoord ) - 0.5;
        float starSeed = starHash( starCell );
        vec2 starShift = vec2( starHash( starCell + 17.0 ), starHash( starCell + 43.0 ) ) - 0.5;
        float starRadius = 0.035 + starSeed * 0.045;
        float star = smoothstep( starRadius, 0.0, length( starFrac - starShift * 0.6 ) );
        star *= step( 0.982, starSeed );
        star *= smoothstep( 0.01, 0.12, direction.y );
        vec3 starTint = mix(
          vec3( 0.72, 0.82, 1.0 ),
          vec3( 1.0, 0.92, 0.78 ),
          starHash( starCell + 71.0 )
        );
        retColor += starTint * star * uNight * 1.15;
      }

      // ---- cloud deck ----
      if ( direction.y > 0.0 ) {
        // Spherical mapping, not a flat plane at a fixed altitude. A plane
        // projection compresses the whole deck into a couple of pixels right at
        // the horizon, which is exactly where a chase camera spends its sky, so
        // the clouds were technically there and practically invisible. The
        // elevation axis is stretched by uCloudLayer.x so the cells stay wider
        // than they are tall and still read as a layer overhead.
        float elev = asin( clamp( direction.y, 0.0, 1.0 ) );
        float azim = atan( direction.z, direction.x );
        vec2 cloudUv = vec2( azim * 0.1591549, elev * 0.1591549 * uCloudLayer.x ) * uCloudLayer.y;
        cloudUv += uCloudDrift;
        float density = texture2D( uCloudMap, cloudUv ).r;
        // A narrow ramp is what separates a cumulus edge from a milky haze: the
        // noise field averages about 0.5, so a wide smoothstep turned most of
        // the sky into half-transparent wash instead of distinct cloud.
        density = smoothstep( uCloudCover, uCloudCover + 0.16, density );
        // Self-shadowing. One density read gives every cell the same flat tone,
        // which is exactly what makes a procedural deck read as a texture
        // wrapped on the dome. Sampling the field again, offset along the sun's
        // azimuth, says which side of a cell faces the light: where the field
        // thins toward the sun the cloud edge is lit, and where it thickens the
        // surface is in its own shade.
        float sunAzim = atan( vSunDirection.z, vSunDirection.x );
        vec2 sunStep = vec2( cos( sunAzim ), sin( sunAzim ) * 0.55 ) * 0.06;
        float densityToSun = texture2D( uCloudMap, cloudUv + sunStep ).r;
        float relief = clamp( 0.5 + ( densityToSun - density ) * 8.0, 0.15, 1.0 );
        // How much light the sky itself is carrying. At night the same deck must
        // not turn moonlit white just because its lit tone is mixed toward
        // white; the lift scales with the radiance the deck is sitting in.
        float skyLum = clamp( dot( retColor, vec3( 0.299, 0.587, 0.114 ) ) * 2.4, 0.0, 1.0 );
        // The deck thins toward the horizon: at a few degrees of elevation a
        // cloud layer is kilometres deep and reads as haze, and letting it cover
        // that band turned the whole sky into one white sheet. Clouds keep their
        // structure where the eye expects it, higher in the frame, while the
        // scattering gradient still owns the horizon.
        float band = smoothstep( 0.02, 0.14, direction.y );
        // Bases are thicker and dirtier than tops, so the layer gets the vertical
        // gradient of a real overcast instead of one flat wash.
        float baseShade = mix( 0.5, 1.0, smoothstep( 0.015, 0.2, direction.y ) );
        vec3 cloudShade = retColor * 0.58 * baseShade;
        vec3 cloudLit = mix( retColor, vec3( 1.0 ), 0.62 ) * mix( 0.3, 1.0, skyLum );
        vec3 cloud = mix( cloudShade, cloudLit, relief );
        // A denser cell is a deeper one: a little more opacity, a little more
        // contrast against the sky behind it.
        cloud *= 0.88 + 0.24 * density;
        float sunFacing = clamp( dot( direction, vSunDirection ), 0.0, 1.0 );
        cloud += retColor * pow( sunFacing, 8.0 ) * 0.3 * density;
        retColor = mix( retColor, cloud, density * band * 0.92 );
      }

      gl_FragColor = vec4( retColor, 1.0 );`,
      );
    material.needsUpdate = true;
    material.userData.cloudsInstalled = true;
  }

  /* ================================================================== *
   *  rain
   * ================================================================== */

  /**
   * A camera-local curtain of rain streaks.
   *
   * The overcast phase has been called rain since the phases were written, but
   * nothing fell: the ground stayed dry and the air stayed clear under its grey
   * lid. A single LineSegments draw carries the whole shower, in a box that
   * follows the camera. Drops are world-space so they do not stick to the lens;
   * they wrap around the camera volume and reset below it.
   */
  _buildRain() {
    const count = 1800;
    const positions = new Float32Array(count * 6);
    const speeds = new Float32Array(count);
    const cam = this.camera.position;
    for (let i = 0; i < count; i += 1) {
      const x = cam.x + (Math.random() * 2 - 1) * 32;
      const y = cam.y + Math.random() * 26 - 2;
      const z = cam.z + (Math.random() * 2 - 1) * 32;
      const p = i * 6;
      positions[p] = x;
      positions[p + 1] = y;
      positions[p + 2] = z;
      positions[p + 3] = x + 0.08;
      positions[p + 4] = y - 0.62;
      positions[p + 5] = z - 0.03;
      speeds[i] = 18 + Math.random() * 9;
    }

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    const material = new THREE.LineBasicMaterial({
      color: 0xd7e4ef,
      transparent: true,
      opacity: 0,
      depthWrite: false,
      fog: true,
    });
    const mesh = new THREE.LineSegments(geometry, material);
    mesh.name = 'RainCurtain';
    mesh.frustumCulled = false;
    mesh.visible = false;
    mesh.renderOrder = 12;
    this.scene.add(mesh);

    this.rain = { count, positions, speeds, geometry, material, mesh };
  }

  /** Move the shower and size it to the current rain amount. */
  _updateRain(dt, amount) {
    const rain = this.rain;
    if (!rain) return;
    rain.mesh.visible = amount > 0.015;
    if (!rain.mesh.visible) return;

    const { positions, speeds } = rain;
    const cam = this.camera.position;
    const half = 32;
    const bottom = cam.y - 16;
    const windX = 2.4;
    const windZ = -0.9;

    for (let i = 0; i < rain.count; i += 1) {
      const p = i * 6;
      let x = positions[p] + windX * dt;
      let y = positions[p + 1] - speeds[i] * dt;
      let z = positions[p + 2] + windZ * dt;

      // Wrap horizontally around the camera. The box is only 64 m across, so a
      // 70 km/h truck would otherwise outrun its own shower in half a second.
      if (x > cam.x + half) x -= half * 2;
      else if (x < cam.x - half) x += half * 2;
      if (z > cam.z + half) z -= half * 2;
      else if (z < cam.z - half) z += half * 2;
      if (y < bottom) {
        y = cam.y + 10 + Math.random() * 12;
        x = cam.x + (Math.random() * 2 - 1) * half;
        z = cam.z + (Math.random() * 2 - 1) * half;
      }

      positions[p] = x;
      positions[p + 1] = y;
      positions[p + 2] = z;
      positions[p + 3] = x + windX * 0.03;
      positions[p + 4] = y - 0.62;
      positions[p + 5] = z + windZ * 0.03;
    }

    rain.material.opacity = 0.1 + amount * 0.28;
    rain.geometry.attributes.position.needsUpdate = true;
  }

  /* ================================================================== *
   *  composer
   * ================================================================== */

  _buildComposer() {
    const size = this.renderer.getSize(new THREE.Vector2());
    // Silhouettes are the one thing a faceted world cannot fake: with no MSAA
    // every ridge, tyre and pine edge is a staircase of hard pixels. The
    // composer renders into its own target, so the canvas's own antialias flag
    // never applied to anything drawn through it — the whole graded frame was
    // aliased. A 4x resolve on the half-float target is the largest realism
    // gain per millisecond in the pipeline; LOW keeps it off because two extra
    // full-screen resolves are real fill on an integrated GPU.
    const maxSamples = this.renderer.capabilities?.maxSamples ?? 0;
    const samples = this.quality?.tier === 'LOW' ? 0 : Math.min(4, maxSamples);
    const rt = new THREE.WebGLRenderTarget(size.x, size.y, {
      type: THREE.HalfFloatType,
      samples,
    });
    this.composer = new EffectComposer(this.renderer, rt);
    this.composer.addPass(new RenderPass(this.scene, this.camera));

    this.bloom = new UnrealBloomPass(
      new THREE.Vector2(size.x, size.y),
      0.3, // strength
      // A tight radius keeps the glow on the lamp it belongs to. A wide one
      // bleeds across silhouettes and undoes the faceted read of the world.
      0.32, // radius
      0.95, // threshold
    );
    // Bloom is a chain of full-screen mip blurs, so its cost is pure fill. At
    // the strength the game actually runs it (0.12) the difference between a
    // full-resolution and a half-resolution bloom chain is invisible, and the
    // halved fill is the cheapest frame time in the whole pipeline.
    const bloomSetSize = this.bloom.setSize.bind(this.bloom);
    this.bloom.setSize = (width, height) => {
      bloomSetSize(Math.max(64, Math.round(width * 0.5)), Math.max(64, Math.round(height * 0.5)));
    };
    this.composer.addPass(this.bloom);

    // Film grade: lift saturation, add a gentle S-curve and split the shadows
    // cool and the highlights warm. This is what stops the toon shading from
    // reading as flat grey paste under the fog.
    this.grade = new ShaderPass({
      uniforms: {
        tDiffuse: { value: null },
        // ACES desaturates a touch on the way through, so the grade puts a
        // little chroma back without going back to the cartoon palette.
        saturation: { value: 1.1 },
        contrast: { value: 1.06 },
        // No display-space lift: ACES already opens the shadows, and lifting
        // again turns night into grey mud.
        lift: { value: 0.0 },
        warm: { value: new THREE.Vector3(1.015, 1.0, 0.985) },
        cool: { value: new THREE.Vector3(0.98, 1.0, 1.02) },
      },
      vertexShader: `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );
        }`,
      fragmentShader: `
        uniform sampler2D tDiffuse;
        uniform float saturation;
        uniform float contrast;
        uniform float lift;
        uniform vec3 warm;
        uniform vec3 cool;
        varying vec2 vUv;

        void main() {
          vec4 texel = texture2D( tDiffuse, vUv );
          vec3 c = texel.rgb;

          float luma = dot( c, vec3( 0.299, 0.587, 0.114 ) );
          c = mix( vec3( luma ), c, saturation );
          c = ( c - 0.5 ) * contrast + 0.5 + lift;

          float shadowWeight = 1.0 - smoothstep( 0.0, 0.55, luma );
          float highlightWeight = smoothstep( 0.45, 1.0, luma );
          c *= mix( vec3( 1.0 ), cool, shadowWeight * 0.55 );
          c *= mix( vec3( 1.0 ), warm, highlightWeight * 0.4 );

          // Vignette: a gentle corner falloff keeps the eye on the truck and
          // takes the edge off a soft upscaled frame. 0.86 at the corners, no
          // tint, so it never reads as a filter.
          vec2 v = ( vUv - 0.5 ) * 1.34;
          float vignette = 1.0 - smoothstep( 0.42, 1.02, length( v ) ) * 0.12;
          c *= vignette;

          // Do not clip the top of the range: ACES still has to roll the
          // highlights off after this pass.
          gl_FragColor = vec4( max( c, 0.0 ), texel.a );
        }`,
    });
    this.composer.addPass(this.grade);

    this.sharpen = new ShaderPass(SHARPEN_SHADER);
    this.composer.addPass(this.sharpen);

    this.composer.addPass(new OutputPass());

    // Grain and dither last, after tone mapping and the sRGB encode.
    this.grain = new ShaderPass(FILM_GRAIN_SHADER);
    this.composer.addPass(this.grain);

    this.composer.setSize(size.x, size.y);
    this._syncSharpenTexel();
    // OutputPass applies the renderer's curve, so the HDR scene, bloom and
    // grade all travel through ACES before the sRGB encode.
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
  }

  /** One sharpen texel, in drawing-buffer pixels, so the radius holds at any DPR. */
  _syncSharpenTexel() {
    if (!this.sharpen) return;
    const buffer = this.renderer.getDrawingBufferSize(new THREE.Vector2());
    this.sharpen.uniforms.uTexel.value.set(1 / Math.max(1, buffer.x), 1 / Math.max(1, buffer.y));
  }

  /** Phase 8: post-processing can be toggled independently of the tier. */
  /** Live sun direction, for water and anything else that mirrors the sky. */
  get sunDirection() {
    return this._sunDir;
  }

  setPostProcessing(on) {
    this.composerEnabled = !!on;
    if (this.bloom) this.bloom.enabled = this.composerEnabled;
    if (this.grade) this.grade.enabled = this.composerEnabled;
    if (this.sharpen) this.sharpen.enabled = this.composerEnabled;
    if (this.grain) this.grain.enabled = this.composerEnabled;
  }

  /** Phase 8: how far the world is drawn; fog is clamped to hide the cut. */
  setViewDistance(distance) {
    this.viewDistance = distance;
  }

  /**
   * Rebuild the post chain for the renderer's current pixel ratio.
   *
   * EffectComposer snapshots `renderer.getPixelRatio()` when it is built and
   * never looks at the renderer again, so a pixel-ratio change only moved the
   * canvas: the scene, bloom, grade, sharpen and grain passes all kept
   * rendering into the old, larger target. On a 2x display that is four times
   * the fill of the buffer they were supposed to follow, and it made the
   * governor's adaptive resolution almost free of benefit exactly when it was
   * needed. The ratio is therefore pushed into the composer here.
   */
  onResolutionChanged(ratio) {
    const requested = Number.isFinite(ratio) ? ratio : this.renderer.getPixelRatio();
    const pixelRatio = Math.max(0.5, Math.min(2, requested));
    const size = this.renderer.getSize(new THREE.Vector2());
    if (this.composer) {
      if (typeof this.composer.setPixelRatio === 'function') {
        this.composer.setPixelRatio(pixelRatio);
      } else {
        this.composer._pixelRatio = pixelRatio;
      }
      this.composer.setSize(size.x, size.y);
    }
    // Bloom must follow the real drawing buffer, not the CSS size: its chain is
    // pure fill and the whole point of half-res bloom is to be half of what is
    // actually rendered.
    const buffer = this.renderer.getDrawingBufferSize(new THREE.Vector2());
    if (this.bloom) this.bloom.resolution.set(buffer.x, buffer.y);
    this._syncSharpenTexel();
  }

  /** Phase 8: the player can pin the clock from Settings. */
  setDynamicCycle(on) {
    this.running = !!on;
    if (this.running) {
      this.weatherMode = 'clear';
      // Letting the clock run has to win over a latched look, or the world
      // sits in one preset while the sun marches across the sky behind it.
      this.clearStyleOverride();
    }
  }

  setTimePreset(id) {
    const map = { dawn: 0.02, golden: 0.29, overcast: 0.52, snow: 0.40, night: 0.78 };
    if (!(id in map)) return;
    this.running = false;
    this.weatherMode = id === 'snow' ? 'snow' : 'clear';
    // Picking a time of day is an explicit request for that phase's look.
    this.clearStyleOverride();
    this.skipTo(map[id]);
  }

  setQuality(settings) {
    const tier = this.quality.tier;
    this.composerEnabled = tier !== 'LOW';
    const size = this.renderer.getSize(new THREE.Vector2());
    this.composer.setSize(size.x, size.y);
    if (this.bloom) this.bloom.enabled = this.composerEnabled;
    if (this.sharpen) this.sharpen.enabled = this.composerEnabled;
    if (this.grain) this.grain.enabled = this.composerEnabled;
    if (this._spotLights) {
      for (const s of this._spotLights) s.castShadow = tier === 'HIGH';
    }
  }

  resize() {
    // The renderer is the single source of truth for the buffer size; going
    // through onResolutionChanged keeps the composer's pixel ratio in step after
    // a window resize as well as after a governor step.
    this.onResolutionChanged();
  }

  /* ================================================================== *
   *  day / night
   * ================================================================== */

  setTime(t) {
    this.time = ((t % 1) + 1) % 1;
    this.applyPhase(0);
  }

  /** Advance the clock (host authoritative; joiners follow sync packets). */
  advance(dt) {
    if (!this.running) return;
    this.time = (this.time + dt / this.daySeconds) % 1;
  }

  skipTo(nextTime) {
    this.time = ((nextTime % 1) + 1) % 1;
    this.applyPhase(0, true);
    this._envDirty = true;
  }

  _phaseFor(t) {
    // Find the phase segment containing t and blend into the next one.
    let a = PHASES[PHASES.length - 1];
    let b = PHASES[0];
    for (let i = 0; i < PHASES.length; i += 1) {
      const cur = PHASES[i];
      const next = PHASES[(i + 1) % PHASES.length];
      const start = cur.t0;
      const end = next.t0 > cur.t0 ? next.t0 : next.t0 + 1;
      const local = t >= start ? (t - start) / (end - start) : (t + 1 - start) / (end - start);
      if (t >= start && t < end) {
        a = cur;
        b = next;
        return { a, b, k: Math.min(1, Math.max(0, local)) };
      }
    }
    return { a, b, k: 0 };
  }

  /**
   * Lock (or release, with null) a fixed lighting look on top of the phase
   * cycle. Applied inside applyPhase so there is still only one writer per
   * frame.
   */
  setStyleOverride(override) {
    this.styleOverride = override || null;
    this.applyPhase(0, true);
  }

  /**
   * Hand the lights back to the clock. A latched preset used to survive every
   * time-of-day change, so "night" still rendered as golden hour with a low
   * sun and the phase system looked broken.
   */
  clearStyleOverride() {
    if (!this.styleOverride) return;
    this.styleOverride = null;
    this.applyPhase(0, true);
  }

  /**
   * Blend the two neighbouring phases into the live lights/sky/fog.
   * `force` regenerates the environment map immediately.
   */
  applyPhase(_dt = 0, force = false) {
    const { a, b, k } = this._phaseFor(this.time);
    const smooth = k * k * (3 - 2 * k);

    const elevation = lerp(a.elevation, b.elevation, smooth);
    const azimuth = lerp(a.azimuth, b.azimuth, smooth);

    // Sun / moon direction from spherical angles.
    const phi = THREE.MathUtils.degToRad(90 - elevation);
    const theta = THREE.MathUtils.degToRad(azimuth);
    this._sunDir.setFromSphericalCoords(1, phi, theta);

    // Sky shader uses the sun direction uniform.
    const u = this.sky.material.uniforms;
    u.sunPosition.value.copy(this._sunDir);
    // Scattering belongs to the phase as much as the lights do. High turbidity
    // with almost no Rayleigh is what turns the shader's clear blue into an
    // overcast lid; a thin, dark atmosphere is what lets night read as night
    // rather than a dim blue noon.
    u.turbidity.value = lerp(a.turbidity ?? 2.4, b.turbidity ?? 2.4, smooth);
    u.rayleigh.value = lerp(a.rayleigh ?? 1.6, b.rayleigh ?? 1.6, smooth);
    u.mieCoefficient.value = lerp(a.mieCoefficient ?? 0.0035, b.mieCoefficient ?? 0.0035, smooth);
    u.mieDirectionalG.value = lerp(a.mieDirectionalG ?? 0.86, b.mieDirectionalG ?? 0.86, smooth);
    if (u.uCloudCover) u.uCloudCover.value = lerp(a.cloudCover ?? 0.66, b.cloudCover ?? 0.66, smooth);

    // The scene's directional light follows it, riding along with the truck.
    // The anchor snaps to whole shadow-map texels in light space: without it a
    // truck creeping forward shifts every shadow edge by a fraction of a texel
    // each frame, which the eye reads as crawling even though nothing is wrong.
    const bodyPos = this.vehicle.body.position;
    const shadow = this.sun.shadow;
    const shadowCam = shadow && shadow.camera;
    const mapSize = shadow && shadow.mapSize ? shadow.mapSize.x : 0;
    const texel = shadowCam && mapSize > 0 ? Math.abs(shadowCam.right - shadowCam.left) / mapSize : 0;
    const snap = this._shadowSnap || (this._shadowSnap = {
      anchor: new THREE.Vector3(),
      right: new THREE.Vector3(),
      back: new THREE.Vector3(),
      up: new THREE.Vector3(0, 1, 0),
    });
    snap.anchor.copy(bodyPos);
    if (texel > 0) {
      snap.right.crossVectors(snap.up, this._sunDir);
      if (snap.right.lengthSq() < 1e-6) snap.right.set(1, 0, 0);
      snap.right.normalize();
      snap.back.crossVectors(this._sunDir, snap.right).normalize();
      const alongU = snap.anchor.dot(snap.right);
      const alongV = snap.anchor.dot(snap.back);
      snap.anchor.addScaledVector(snap.right, Math.round(alongU / texel) * texel - alongU);
      snap.anchor.addScaledVector(snap.back, Math.round(alongV / texel) * texel - alongV);
    }
    this.sun.target.position.copy(snap.anchor);
    this.sun.position.set(
      snap.anchor.x + this._sunDir.x * 120,
      snap.anchor.y + Math.max(18, this._sunDir.y * 120),
      snap.anchor.z + this._sunDir.z * 120,
    );
    this.sun.intensity = lerp(a.sunIntensity, b.sunIntensity, smooth);
    this.sun.color.copy(lerpColor(this._tmpColor, a.sunColor, b.sunColor, smooth));

    this.hemisphere.color.copy(lerpColor(new THREE.Color(), a.ambient, b.ambient, smooth));
    this.hemisphere.intensity = lerp(a.ambientIntensity, b.ambientIntensity, smooth);

    // Fog: density grows with the phase, plus the height factor below.
    const fogColor = lerpColor(new THREE.Color(), a.fogColor, b.fogColor, smooth);
    this.scene.fog.color.copy(fogColor);
    this.baseFogDensity = lerp(a.fogDensity, b.fogDensity, smooth);

    this.renderer.toneMappingExposure = lerp(a.exposure, b.exposure, smooth);

    // The star field follows the same phase blend as the light, so dusk does
    // not cut from a bright sky to a full constellation in one frame.
    const stars = this.sky?.material?.uniforms?.uNight;
    if (stars) stars.value = lerp(a.night ? 1 : 0, b.night ? 1 : 0, smooth);

    const style = this.styleOverride;
    if (style) {
      if (style.sunColor) this.sun.color.copy(style.sunColor);
      if (style.sunIntensity != null) this.sun.intensity = style.sunIntensity;
      if (style.hemiColor) this.hemisphere.color.copy(style.hemiColor);
      if (style.hemiGround) this.hemisphere.groundColor.copy(style.hemiGround);
      if (style.hemiIntensity != null) this.hemisphere.intensity = style.hemiIntensity;
      if (style.fogColor) this.scene.fog.color.copy(style.fogColor);
      if (style.fogDensity != null) this.baseFogDensity = style.fogDensity;
      if (style.exposure != null) this.renderer.toneMappingExposure = style.exposure;
    }

    const bloomStrength = lerp(a.bloom, b.bloom, smooth);
    if (this.bloom) this.bloom.strength = bloomStrength;

    this.night = smooth > 0.5 ? b.night : a.night;
    this.phaseLabel = smooth > 0.5 ? b.label : a.label;
    this.phaseId = smooth > 0.5 ? b.id : a.id;
    this.rainAmount = lerp(a.weather === 'rain' ? 1 : 0, b.weather === 'rain' ? 1 : 0, smooth);

    if (this.night && !this._wasNight) this.setHeadlights(true);
    if (!this.night && this._wasNight) this.setHeadlights(false);
    this._wasNight = this.night;

    if (force || this._envDirty) {
      this._updateEnvironment();
      this._envDirty = false;
    }
  }

  _updateEnvironment() {
    // Render the live sky into a PMREM cubemap so metal and paint reflect it.
    // The capture scene/sky are built once and reused — rebuilding them every
    // few seconds would leak geometry into GPU memory.
    if (!this._envScene) {
      this._envScene = new THREE.Scene();
      this._envSky = new Sky();
      // PMREMGenerator's capture camera far plane is 1000 m.
      this._envSky.scale.setScalar(400);
      this._envScene.add(this._envSky);
    }
    const skyCopy = this._envSky;
    const src = this.sky.material.uniforms;
    skyCopy.material.uniforms.turbidity.value = src.turbidity.value;
    skyCopy.material.uniforms.rayleigh.value = src.rayleigh.value;
    skyCopy.material.uniforms.mieCoefficient.value = src.mieCoefficient.value;
    skyCopy.material.uniforms.mieDirectionalG.value = src.mieDirectionalG.value;
    skyCopy.material.uniforms.sunPosition.value.copy(this._sunDir);
    const skyScene = this._envScene;

    try {
      if (this._envRT) this._envRT.dispose();
      this._envRT = this._pmrem.fromScene(skyScene, 0.02);
      this.scene.environment = this._envRT.texture;
      // PBR needs a real sky to reflect. The physical sky is baked into the
      // PMREM here, and a brighter environment is what gives chrome, glass and
      // wet paint their highlights instead of flat colour.
      this.scene.environmentIntensity = this.night ? 0.4 : 0.95;
      this._lastEnvDir.copy(this._sunDir);
    } catch {
      // PMREM can fail on very small GPUs; the scene just keeps its last env.
    }
  }

  /* ================================================================== *
   *  vehicle lights (headlights, brake, reverse)
   * ================================================================== */

  _buildVehicleLights() {
    const group = this.vehicle.group;
    this._spotLights = [];
    this._lamps = {};

    for (const side of [-1, 1]) {
      const spot = new THREE.SpotLight(0xfff3d0, 0, 62, Math.PI / 7.2, 0.42, 1.35);
      spot.position.set(side * 0.62, 0.55, 2.0);
      spot.target.position.set(side * 0.5, -0.4, 24);
      spot.castShadow = false; // shadows from two spots would double the shadow pass
      group.add(spot);
      group.add(spot.target);
      this._spotLights.push(spot);
    }

    // Glowing lamp faces: headlamps, tail/brake, reverse.
    const lamp = (color, position, size) => {
      const mat = new THREE.MeshBasicMaterial({ color, toneMapped: false });
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(size[0], size[1], 0.06), mat);
      mesh.position.set(position[0], position[1], position[2]);
      group.add(mesh);
      return mat;
    };

    this._lamps.head = [
      lamp(0xfff6d8, [-0.62, 0.55, 2.36], [0.34, 0.16]),
      lamp(0xfff6d8, [0.62, 0.55, 2.36], [0.34, 0.16]),
    ];
    this._lamps.brake = [
      lamp(0x5a0c0c, [-0.72, 0.62, -2.32], [0.26, 0.14]),
      lamp(0x5a0c0c, [0.72, 0.62, -2.32], [0.26, 0.14]),
    ];
    this._lamps.reverse = [
      lamp(0x2a2a2a, [-0.42, 0.5, -2.34], [0.18, 0.1]),
      lamp(0x2a2a2a, [0.42, 0.5, -2.34], [0.18, 0.1]),
    ];

    // The trailer gets its own pair of tail/brake and reverse lamps.
    const trailerBody = this.trailer?.bodyGroup;
    if (trailerBody) {
      const trailerLamp = (color, x, y, z, w, h) => {
        const mat = new THREE.MeshBasicMaterial({ color, toneMapped: false });
        const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, 0.06), mat);
        mesh.position.set(x, y, z);
        trailerBody.add(mesh);
        return mat;
      };
      this._lamps.brake.push(
        trailerLamp(0x5a0c0c, -0.72, 0.86, -1.86, 0.28, 0.13),
        trailerLamp(0x5a0c0c, 0.72, 0.86, -1.86, 0.28, 0.13),
      );
      this._lamps.reverse.push(
        trailerLamp(0x2a2a2a, -0.38, 0.82, -1.86, 0.16, 0.1),
        trailerLamp(0x2a2a2a, 0.38, 0.82, -1.86, 0.16, 0.1),
      );
    }

    this.headlightsOn = false;
  }

  setHeadlights(on) {
    this.headlightsOn = !!on;
    for (const s of this._spotLights) s.intensity = on ? 220 : 0;
    for (const m of this._lamps.head) m.color.setHex(on ? 0xfff6d8 : 0x2a2a26);
    this.vehicle.setHeadlights?.(on);
  }

  toggleHeadlights() {
    this.setHeadlights(!this.headlightsOn);
    return this.headlightsOn;
  }

  /** Brake / reverse lamps follow the pedals and gear. */
  _updateLamps(telemetry) {
    const braking = telemetry.brake > 0.05 || telemetry.handbrake;
    const reversing = telemetry.gearId === 'R' || telemetry.speedKmh < -0.5;
    for (const m of this._lamps.brake) {
      m.color.setHex(braking ? 0xff3b25 : this.headlightsOn ? 0x8c1a12 : 0x5a0c0c);
    }
    for (const m of this._lamps.reverse) m.color.setHex(reversing ? 0xe8f3ff : 0x2a2a2a);
  }

  /* ================================================================== *
   *  campfires
   * ================================================================== */

  addCampfire(position, name = 'CAMP') {
    const group = new THREE.Group();
    group.position.copy(position);

    const stone = new THREE.MeshStandardMaterial({ color: 0x6b625a, roughness: 0.95 });
    for (let i = 0; i < 9; i += 1) {
      const a = (i / 9) * Math.PI * 2;
      const s = new THREE.Mesh(new THREE.IcosahedronGeometry(0.22, 0), stone);
      s.position.set(Math.cos(a) * 0.85, 0.08, Math.sin(a) * 0.85);
      s.castShadow = true;
      group.add(s);
    }

    // Logs.
    const logMat = new THREE.MeshStandardMaterial({ color: 0x4a3524, roughness: 0.95 });
    for (let i = 0; i < 4; i += 1) {
      const log = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.11, 1.3, 6), logMat);
      log.rotation.z = Math.PI / 2;
      log.rotation.y = (i / 4) * Math.PI;
      log.position.y = 0.16;
      group.add(log);
    }

    // Flame: two crossed additive quads that flicker.
    const flameMat = new THREE.MeshBasicMaterial({
      color: 0xff8a2b,
      transparent: true,
      opacity: 0.85,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const flame = new THREE.Mesh(new THREE.ConeGeometry(0.42, 1.15, 10, 1, true), flameMat);
    flame.position.y = 0.72;
    group.add(flame);

    const light = new THREE.PointLight(0xff9a45, 14, 22, 2);
    light.position.y = 1.0;
    group.add(light);

    this.scene.add(group);

    const fire = {
      name,
      position: position.clone(),
      group,
      flame,
      light,
      phase: Math.random() * Math.PI * 2,
      radius: 9,
    };
    this.campfires.push(fire);
    return fire;
  }

  /** Camp rest: repair, refuel, jump the clock forward. Call once per press. */
  restAtNearestCampfire(vehicle, maxDistance = 12) {
    const v = vehicle.body.position;
    let near = null;
    let best = Infinity;
    for (const f of this.campfires) {
      const d = Math.hypot(f.position.x - v.x, f.position.z - v.z);
      if (d < best) {
        best = d;
        near = f;
      }
    }
    if (!near || best > maxDistance) return { ok: false, reason: 'NO CAMP NEARBY' };

    vehicle.fuel = vehicle.fuelCapacity;
    if (typeof vehicle.repair === 'function') vehicle.repair();
    vehicle.chassisDamage = 0;

    // Fast-forward to the next phase, keeping the squad in sync.
    const next = (Math.floor(this.time * 4) + 1) / 4;
    this.skipTo(next);
    this.networkManager?.sendTimeSync?.(this.getState());

    return { ok: true, camp: near.name, time: this.time, phase: this.phaseLabel };
  }

  /* ================================================================== *
   *  per-frame
   * ================================================================== */

  update(dt, now, telemetry) {
    this.advance(dt);

    // Blending every frame is cheap; the PMREM rebuild is throttled hard.
    this.applyPhase(dt);

    // Grain is re-seeded from the clock, so give the shader a monotonically
    // increasing value rather than the page-relative `now`.
    if (this.grain) this.grain.uniforms.uTime.value += dt;

    // Cloud drift: the deck is anchored in world space, so this is the wind
    // moving it across the fog plane, a few metres a second.
    const cloudDrift = this.sky?.material?.uniforms?.uCloudDrift;
    if (cloudDrift) {
      cloudDrift.value.x += dt * 0.0008;
      cloudDrift.value.y += dt * 0.0003;
    }

    // Rebuilding the PMREM cubemap is a multi-millisecond GPU job, and in eight
    // seconds the sun moves a few degrees. Rebuilding it every 2.5 s spent a
    // dropped frame on a reflection almost nobody can see; now it only happens
    // when the sky has actually changed enough to be worth the hitch.
    this._envTimer += dt;
    if (this._envTimer > 8) {
      this._envTimer = 0;
      if (this._lastEnvDir.angleTo(this._sunDir) > 0.005) {
        this._envDirty = true;
        this.applyPhase(dt, true);
      }
    }

    // Rain wets the terrain while it falls and dries for much longer after it
    // stops. The visual surface is separate from the physics table, so this
    // changes how the ground looks without changing how it drives.
    const rainTarget = this.weatherMode === 'snow' ? 0 : this.rainAmount;
    const wetRate = rainTarget > this.wetness ? 1 / 8 : 1 / 75;
    this.wetness += (rainTarget - this.wetness) * Math.min(1, dt * wetRate);
    this.terrain?.setWetness?.(this.wetness);
    this._updateRain(dt, rainTarget);

    // Height-based exponential fog: thin air up high, soup in the valley.
    const camY = this.camera.position.y;
    const heightFactor = THREE.MathUtils.clamp(1 - (camY - 4) / 90, 0.35, 1.4);
    const reveal = this.missionManager ? this.missionManager.discovered.size : 0;
    // 0.8 on the authored haze: at full strength a 300 m butte was a pale ghost
    // and the valley read as milk. The floor below still hides the draw cut.
    let density = this.baseFogDensity * (this.fogScale ?? 1) * heightFactor * (1 - reveal * 0.1) * 0.8;
    // Keep the draw-distance cut in the murk instead of a visible wall. The
    // floor has to stay below the authored haze or it becomes the whole look:
    // at 1.45 / 350 m the valley disappeared into a white sheet at 200 m, with
    // haze thick enough to erase every ridge and every mesa behind them.
    // The floor hides the prop/draw cut, but it must not swallow the country.
    // At 350 m the cut is far enough that 0.6 / viewDistance is a whisper; at
    // the low preset's 130 m the same formula is 0.0046 and the canyon's mesas
    // became pale ghosts by 200 m. Cap the divisor so short draw distances keep
    // the haze they need and no more.
    if (this.viewDistance) density = Math.max(density, 0.6 / Math.max(this.viewDistance, 240));
    if (this.weatherMode === 'snow') density *= 1.3;
    this.scene.fog.density = density;
    if (this.weatherMode === 'snow') {
      this.scene.fog.color.lerp(this._snowFog, 0.45);
    }

    // Campfire flicker + embers.
    for (const f of this.campfires) {
      const flicker = 0.78 + 0.22 * Math.sin(now * 0.011 + f.phase) + 0.08 * Math.sin(now * 0.037);
      f.light.intensity = 9 + flicker * 9;
      f.flame.scale.set(1 + 0.08 * Math.sin(now * 0.02 + f.phase), 0.85 + flicker * 0.35, 1);
      f.flame.material.opacity = 0.6 + flicker * 0.3;
    }

    if (telemetry) this._updateLamps(telemetry);

    // Keep the dome centred on the camera and inside the far plane, which the
    // performance governor changes with the draw distance.
    this.sky.position.copy(this.camera.position);
    const domeScale = Math.min(880, Math.max(260, this.camera.far * 0.86));
    if (Math.abs(this.sky.scale.x - domeScale) > 1) this.sky.scale.setScalar(domeScale);

    if (this.photo.active) this._updatePhoto(dt);
  }

  /**
   * Aerial perspective.
   *
   * Haze is not a grey curtain: it is sky seen through kilometres of air, so
   * looking into the sun it is bright and warm, and with the sun at your back
   * it is dimmer and cooler. One fog colour for every heading gave every ridge
   * the same flat paste - which is most of why the distance read as paper
   * rather than air. Three multiplies per channel, once per frame, after
   * StyleDNA has written its regional fog colour; no pass, no draw call, no
   * shader change. Last frame's tint is divided back out first so the tint can
   * never compound into a colour cast.
   */
  _applyAerialPerspective() {
    const fog = this.scene.fog;
    if (!fog || !fog.color) return;

    const last = this._aerialTint;
    if (last.x !== 1 || last.y !== 1 || last.z !== 1) {
      fog.color.setRGB(
        THREE.MathUtils.clamp(fog.color.r / last.x, 0, 4),
        THREE.MathUtils.clamp(fog.color.g / last.y, 0, 4),
        THREE.MathUtils.clamp(fog.color.b / last.z, 0, 4),
      );
    }

    this.camera.getWorldDirection(this._aerialForward);
    // +1 looking straight into the sun, -1 with it directly behind.
    const toward = this._aerialForward.dot(this._sunDir);
    // A low or dim sun colours the haze less, and a rain curtain hides the
    // effect almost entirely - grey rain does not glow toward the light.
    const strength =
      THREE.MathUtils.clamp(this.sun.intensity / 2.6, 0.12, 1) * (1 - this.rainAmount * 0.65);
    const warm = Math.max(0, toward) * strength;
    const cool = Math.max(0, -toward) * strength;

    last.set(
      1 + 0.16 * warm - 0.07 * cool,
      1 + 0.07 * warm - 0.01 * cool,
      1 - 0.06 * warm + 0.09 * cool,
    );
    fog.color.setRGB(
      Math.min(4, fog.color.r * last.x),
      Math.min(4, fog.color.g * last.y),
      Math.min(4, fog.color.b * last.z),
    );
  }

  /** Draw the scene through the composer when the tier allows it. */
  render() {
    this._applyAerialPerspective();
    if (this.composerEnabled && !this.photo.raw) this.composer.render();
    else this.renderer.render(this.scene, this.camera);
  }

  /* ================================================================== *
   *  co-op clock sync
   * ================================================================== */

  getState() {
    return { time: this.time, running: this.running };
  }

  applyTimeSync(payload) {
    if (!payload || typeof payload.time !== 'number') return;
    // Joiners follow the host's clock.
    this.time = payload.time;
    if (typeof payload.running === 'boolean') this.running = payload.running;
    this._envDirty = true;
  }

  /* ================================================================== *
   *  photo mode
   * ================================================================== */

  _buildPhotoUI() {
    const wrap = document.createElement('div');
    wrap.id = 'photo-mode';
    wrap.className = 'photo-mode';
    wrap.hidden = true;
    wrap.innerHTML = `
      <div class="photo-bars" aria-hidden="true"></div>
      <div class="photo-mark">INORLD</div>
      <div class="photo-panel">
        <div class="photo-title">PHOTO MODE</div>
        <label>FOV <input id="photo-fov" type="range" min="24" max="95" value="55" /></label>
        <label>DOF <input id="photo-dof" type="range" min="0" max="100" value="35" /></label>
        <label>TIME <input id="photo-time" type="range" min="0" max="100" value="28" /></label>
        <div class="photo-hint">DRAG TO LOOK &middot; WASD MOVE &middot; Q/E UP/DOWN &middot; P EXIT</div>
      </div>
    `;
    document.body.appendChild(wrap);
    this.photoEl = wrap;

    const fov = wrap.querySelector('#photo-fov');
    const dof = wrap.querySelector('#photo-dof');
    const time = wrap.querySelector('#photo-time');
    fov?.addEventListener('input', () => {
      this.photo.fov = parseFloat(fov.value);
      this.camera.fov = this.photo.fov;
      this.camera.updateProjectionMatrix();
    });
    dof?.addEventListener('input', () => {
      this.photo.dof = parseFloat(dof.value) / 100;
    });
    time?.addEventListener('input', () => {
      this.setTime(parseFloat(time.value) / 100);
    });
  }

  _bindPhotoInput() {
    const dom = this.renderer.domElement;
    const onDown = (e) => {
      if (!this.photo.active) return;
      this.photo.dragging = true;
      this.photo.lastX = e.clientX;
      this.photo.lastY = e.clientY;
    };
    const onUp = () => { this.photo.dragging = false; };
    const onMove = (e) => {
      if (!this.photo.active || !this.photo.dragging) return;
      const dx = e.clientX - this.photo.lastX;
      const dy = e.clientY - this.photo.lastY;
      this.photo.lastX = e.clientX;
      this.photo.lastY = e.clientY;
      this.photo.yaw -= dx * 0.0035;
      this.photo.pitch = THREE.MathUtils.clamp(this.photo.pitch - dy * 0.0035, -1.2, 1.2);
    };
    dom.addEventListener('pointerdown', onDown);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointermove', onMove);

    window.addEventListener('keydown', (e) => {
      if (!this.photo.active) return;
      this._photoKeys.add(e.code);
    });
    window.addEventListener('keyup', (e) => this._photoKeys.delete(e.code));
  }

  enterPhotoMode() {
    if (this.photo.active) return;
    this.photo.active = true;
    this.photo.pos.copy(this.camera.position);
    const euler = new THREE.Euler().setFromQuaternion(this.camera.quaternion, 'YXZ');
    this.photo.yaw = euler.y;
    this.photo.pitch = euler.x;
    this.photo.fov = this.camera.fov;
    document.body.classList.add('photo-active');
    if (this.photoEl) this.photoEl.hidden = false;
    this.photo.raw = false;
    const t = this.photoEl?.querySelector('#photo-time');
    if (t) t.value = String(Math.round(this.time * 100));
  }

  exitPhotoMode() {
    if (!this.photo.active) return;
    this.photo.active = false;
    document.body.classList.remove('photo-active');
    if (this.photoEl) this.photoEl.hidden = true;
    this.camera.fov = 58;
    this.camera.updateProjectionMatrix();
    this._photoKeys.clear();
  }

  togglePhotoMode() {
    if (this.photo.active) this.exitPhotoMode();
    else this.enterPhotoMode();
    return this.photo.active;
  }

  _updatePhoto(dt) {
    const speed = this._photoKeys.has('ShiftLeft') ? 42 : 14;
    const forward = new THREE.Vector3(0, 0, -1).applyEuler(
      new THREE.Euler(this.photo.pitch, this.photo.yaw, 0, 'YXZ'),
    );
    const right = new THREE.Vector3(1, 0, 0).applyEuler(new THREE.Euler(0, this.photo.yaw, 0, 'YXZ'));

    if (this._photoKeys.has('KeyW')) this.photo.pos.addScaledVector(forward, speed * dt);
    if (this._photoKeys.has('KeyS')) this.photo.pos.addScaledVector(forward, -speed * dt);
    if (this._photoKeys.has('KeyA')) this.photo.pos.addScaledVector(right, -speed * dt);
    if (this._photoKeys.has('KeyD')) this.photo.pos.addScaledVector(right, speed * dt);
    if (this._photoKeys.has('KeyQ')) this.photo.pos.y -= speed * dt;
    if (this._photoKeys.has('KeyE')) this.photo.pos.y += speed * dt;

    this.camera.position.copy(this.photo.pos);
    this.camera.quaternion.setFromEuler(new THREE.Euler(this.photo.pitch, this.photo.yaw, 0, 'YXZ'));

    // Cheap depth-of-field stand-in: narrow the aperture by lowering FOV and
    // letting bloom bleed the highlights (real BokehPass is too hot for LOW).
    if (this.bloom) {
      this.bloom.strength = 0.25 + this.photo.dof * 1.15;
      this.bloom.radius = 0.4 + this.photo.dof * 0.9;
    }
  }

  dispose() {
    if (this._envRT) this._envRT.dispose();
    this._pmrem.dispose();
    this.scene.remove(this.sky);
  }
}

export { PHASES, DAY_SECONDS };
