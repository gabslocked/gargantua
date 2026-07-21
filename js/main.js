// GARGANTUA — Schwarzschild Black Hole Raytracer
// Fullscreen-quad GLSL raytracer + cinematic camera + mission HUD.

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { FullScreenQuad } from 'three/addons/postprocessing/Pass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { RAY_VERT, RAY_FRAG, COMPOSITE_VERT, COMPOSITE_FRAG } from './shaders.js';

/* ================= URL + environment ================= */

const qs = new URLSearchParams(location.search);
const SHOT = qs.has('shot');
const NOCINE = qs.has('nocine');
const URL_CAM = (qs.get('cam') || '').toLowerCase();
const URL_CTIME = parseFloat(qs.get('ctime'));
const URL_BENCH = parseFloat(qs.get('bench')); // dev: publish FPS in the title after N s
const URL_STEPS = parseInt(qs.get('steps'), 10);
const URL_DEBUG = parseInt(qs.get('debug'), 10);
const REDUCED = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

if (SHOT) document.body.classList.add('shot', 'ready');

const PROFILES = [
  { name: 'MINIMAL', steps: 200, dpr: 0.75, lite: true }, // no-GPU / software-GL survival mode
  { name: 'STANDARD', steps: 200, dpr: 1 },
  { name: 'HIGH', steps: 320, dpr: 1.5 },
  { name: 'CINEMATIC', steps: 460, dpr: 2 },
];
let qIndex = 3; // no q -> CINEMATIC (may be lowered by the GPU-tier probe below)
const HAS_Q = qs.has('q');
if (HAS_Q) {
  const q = (qs.get('q') || '').toLowerCase();
  const idx = PROFILES.findIndex(p => p.name.toLowerCase() === q);
  qIndex = idx >= 0 ? idx : 2; // invalid q -> HIGH
}
const URL_FPS = parseInt(qs.get('fps'), 10);
const URL_SCALE = parseFloat(qs.get('scale')); // dev: pin the internal render scale

/* ================= DOM ================= */

const $ = id => document.getElementById(id);
const canvas = $('view');
const deckTitle = $('deck-title');
const noticeEl = $('notice');
const recoverEl = $('recover');
const recoverMsg = $('recover-msg');

function showNotice(msg, ms = 4000) {
  noticeEl.textContent = msg;
  noticeEl.classList.remove('hidden');
  clearTimeout(showNotice._t);
  showNotice._t = setTimeout(() => noticeEl.classList.add('hidden'), ms);
}
function showRecover(msg) {
  recoverMsg.textContent = msg;
  recoverEl.classList.remove('hidden');
}
function hideRecover() { recoverEl.classList.add('hidden'); }

const store = {
  get() {
    try {
      const parsed = JSON.parse(localStorage.getItem('gargantua.params.v1') || '{}');
      return (parsed && typeof parsed === 'object') ? parsed : {};
    } catch (e) { showNotice('⚠ STORAGE UNAVAILABLE — PARAMETERS VOLATILE'); return {}; }
  },
  set(obj) {
    try { localStorage.setItem('gargantua.params.v1', JSON.stringify(obj)); } catch (e) { /* volatile */ }
  },
  clear() {
    try { localStorage.removeItem('gargantua.params.v1'); } catch (e) { /* volatile */ }
  },
};

/* ================= renderer + pipeline ================= */

let renderer;
try {
  renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: false,
    powerPreference: 'high-performance',
    depth: false,     // fullscreen-quad pipeline: no depth/stencil anywhere,
    stencil: false,   // saves fill-rate and memory bandwidth on every pass
    preserveDrawingBuffer: SHOT, // stills must survive compositing for capture tools
  });
} catch (e) {
  showRecover('WEBGL CONTEXT UNAVAILABLE — ' + e.message);
  throw e;
}
renderer.outputColorSpace = THREE.LinearSRGBColorSpace; // composite applies ACES manually
renderer.toneMapping = THREE.NoToneMapping;
renderer.debug.onShaderError = () => showRecover('SHADER COMPILE FAULT — GPU DRIVER REJECTED PROGRAM');

const gl = renderer.getContext();
const halfOK = renderer.capabilities.isWebGL2
  ? !!(gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float'))
  : !!(gl.getExtension('OES_texture_half_float') && gl.getExtension('EXT_color_buffer_half_float'));
const rtType = halfOK ? THREE.HalfFloatType : THREE.UnsignedByteType;
if (!halfOK) showNotice('⚠ HALF-FLOAT UNSUPPORTED — LDR BLOOM FALLBACK');

// GPU-tier probe: without an explicit ?q, weak GPUs start on a lighter profile
// (dynamic resolution still fine-tunes from there).
if (!HAS_Q) {
  try {
    const info = gl.getExtension('WEBGL_debug_renderer_info');
    const gpu = String(info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
    if (/swiftshader|software|llvmpipe/i.test(gpu)) qIndex = 0;      // MINIMAL
    else if (/intel|\buhd\b|iris|\bhd graphics|mali|adreno|powervr/i.test(gpu)) qIndex = 1; // STANDARD
  } catch (e) { /* keep CINEMATIC */ }
}

const fsScene = new THREE.Scene();
const fsCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

const uniforms = {
  uRes: { value: new THREE.Vector2(1, 1) },
  uTime: { value: 0 },
  uCamPos: { value: new THREE.Vector3(4.49, 2.72, 25.46) },
  uCamTarget: { value: new THREE.Vector3(0, 0, 0) },
  uFov: { value: 1 / Math.tan(THREE.MathUtils.degToRad(44) / 2) },
  uSteps: { value: PROFILES[qIndex].steps },
  uRotSign: { value: 1 },
  uDebug: { value: 0 },
  uDin: { value: 2.75 },
  uDout: { value: 40 },
  uDopMax: { value: 1.85 },
  uOpNear: { value: 0.90 },
  uOpFar: { value: 0.80 },
  uDiskBright: { value: 1 },
  uStarBright: { value: 1 },
  uSkyFloor: { value: 0.04 },
  uRotSpeed: { value: 1 },
  uLite: { value: PROFILES[qIndex].lite ? 1 : 0 },
};

const rayMat = new THREE.ShaderMaterial({
  uniforms,
  vertexShader: RAY_VERT,
  fragmentShader: RAY_FRAG,
  depthTest: false,
  depthWrite: false,
});
const fsQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), rayMat);
fsQuad.frustumCulled = false;
fsScene.add(fsQuad);

// observer camera: feeds uniforms only, never rendered
const camera = new THREE.PerspectiveCamera(44, 1, 0.01, 200);
camera.position.set(4.49, 2.72, 25.46);

// The ray pass renders into a sub-rect (viewport) of a fixed-size target, so
// dynamic resolution never reallocates GPU memory — reallocation mid-flight is
// what used to flash the screen black. The upscale pass stretches that sub-rect
// to full size; bloom and composite always run at full, fixed resolution.
const rayTarget = new THREE.WebGLRenderTarget(2, 2, {
  type: rtType,
  depthBuffer: false,
  stencilBuffer: false,
  minFilter: THREE.LinearFilter,
  magFilter: THREE.LinearFilter,
});

const composerTarget = new THREE.WebGLRenderTarget(2, 2, {
  type: rtType,
  depthBuffer: false,
  stencilBuffer: false,
});
const composer = new EffectComposer(renderer, composerTarget);

const upscalePass = new ShaderPass({
  uniforms: {
    tDiffuse: { value: null }, // wired by ShaderPass, unused: we read tRay
    tRay: { value: rayTarget.texture },
    uUvScale: { value: new THREE.Vector2(1, 1) },
    uUvMax: { value: new THREE.Vector2(1, 1) },
  },
  vertexShader: COMPOSITE_VERT,
  fragmentShader: /* glsl */`
    varying vec2 vUv;
    uniform sampler2D tRay;
    uniform vec2 uUvScale;
    uniform vec2 uUvMax;
    void main() {
      // uUvMax clamps half a texel inside the live sub-rect so bilinear taps
      // never bleed in stale pixels from a previous, larger viewport
      gl_FragColor = texture2D(tRay, min(vUv * uUvScale, uUvMax));
    }`,
});
// ShaderPass clones its uniforms — a cloned render-target texture is an empty
// texture, so the live one must be wired up after construction
upscalePass.uniforms.tRay.value = rayTarget.texture;
composer.addPass(upscalePass);

const bloomPass = new UnrealBloomPass(new THREE.Vector2(2, 2), 0.55, 0.35, 0.55);
composer.addPass(bloomPass);

const compositePass = new ShaderPass({
  uniforms: {
    tDiffuse: { value: null },
    uRes: { value: new THREE.Vector2(1, 1) },
    uTime: { value: 0 },
    uVignette: { value: 1 },
    uGrain: { value: 0.045 },
    uCA: { value: 0.0028 },
  },
  vertexShader: COMPOSITE_VERT,
  fragmentShader: COMPOSITE_FRAG,
});
composer.addPass(compositePass);

// MINIMAL fast path: upscale + composite fused into ONE direct-to-screen pass.
// Software GL pays dearly for every full-res pass, so the composer (and its
// internal buffer copies) is bypassed entirely; bloom is off in MINIMAL anyway.
// Uniform objects are shared with the composer passes, so the parameter console
// and applyRenderScale() drive both paths for free.
const liteMat = new THREE.ShaderMaterial({
  uniforms: {
    tRay: { value: rayTarget.texture },
    uUvScale: upscalePass.uniforms.uUvScale,
    uUvMax: upscalePass.uniforms.uUvMax,
    uRes: compositePass.uniforms.uRes,
    uTime: compositePass.uniforms.uTime,
    uVignette: compositePass.uniforms.uVignette,
    uGrain: compositePass.uniforms.uGrain,
    uCA: compositePass.uniforms.uCA,
  },
  vertexShader: COMPOSITE_VERT,
  fragmentShader: /* glsl */`
    precision highp float;
    varying vec2 vUv;
    uniform sampler2D tRay;
    uniform vec2  uUvScale;
    uniform vec2  uUvMax;
    uniform vec2  uRes;
    uniform float uTime;
    uniform float uVignette;
    uniform float uGrain;
    uniform float uCA;
    vec3 aces(vec3 x) {
      return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0);
    }
    vec2 rayUv(vec2 uv) { return min(uv * uUvScale, uUvMax); }
    void main() {
      vec2 dir = vUv - 0.5;
      float ca = uCA * dot(dir, dir);
      float r = texture2D(tRay, rayUv(vUv + dir * ca)).r;
      vec4 c = texture2D(tRay, rayUv(vUv));
      float b = texture2D(tRay, rayUv(vUv - dir * ca)).b;
      vec3 col = aces(vec3(r, c.g, b) * 0.95);
      float aspect = uRes.x / max(uRes.y, 1.0);
      float vig = smoothstep(1.30, 0.30, length(dir * vec2(aspect, 1.0)) * 1.15);
      col *= mix(1.0, vig, uVignette);
      float g = fract(sin(dot(gl_FragCoord.xy + fract(uTime * 13.7) * 97.0,
                              vec2(12.9898, 78.233))) * 43758.5453) - 0.5;
      col += g * uGrain * (1.0 - 0.5 * col);
      gl_FragColor = vec4(col, 1.0);
    }`,
  depthTest: false,
  depthWrite: false,
});
const liteQuad = new FullScreenQuad(liteMat);

/* ================= controls ================= */

const controls = new OrbitControls(camera, canvas);
controls.target.set(0, 0, 0);
controls.enableDamping = true;
controls.dampingFactor = 0.06;
controls.minDistance = 1.62;
controls.maxDistance = 150;
controls.rotateSpeed = 0.55;
controls.zoomSpeed = 0.7;
controls.enablePan = false;
controls.autoRotate = true;
controls.autoRotateSpeed = 0.12;

/* ================= cinematic path ================= */

// closed spherical keyframes: [radius RS, inclination deg, azimuth deg]
const CINE_KEYS = [
  [58, 12, -30], [36, 6, 10], [26, 24, 55], [14, 14, 100],
  [20, 52, 150], [34, 80, 200], [46, 35, 270], [36, 8, 330],
];
// unwrap azimuth so consecutive differences take the short way around ±180°
const AZ_U = (() => {
  const out = [CINE_KEYS[0][2]];
  for (let i = 1; i < CINE_KEYS.length; i++) {
    let d = CINE_KEYS[i][2] - CINE_KEYS[i - 1][2];
    d = ((d % 360) + 540) % 360 - 180;
    out.push(out[i - 1] + d);
  }
  return out;
})();
const N_KEYS = CINE_KEYS.length;
const AZ_WIND = 360; // total winding per loop (closed path)

function keyAt(j) {
  const m = ((j % N_KEYS) + N_KEYS) % N_KEYS;
  const wind = Math.floor(j / N_KEYS) * AZ_WIND;
  return { r: CINE_KEYS[m][0], inc: CINE_KEYS[m][1], az: AZ_U[m] + wind };
}
function catmull(p0, p1, p2, p3, t) {
  const t2 = t * t, t3 = t2 * t;
  return 0.5 * ((2 * p1) + (-p0 + p2) * t +
    (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 +
    (-p0 + 3 * p1 - 3 * p2 + p3) * t3);
}
function sphToVec(r, incDeg, azDeg, out) {
  const inc = THREE.MathUtils.degToRad(incDeg);
  const az = THREE.MathUtils.degToRad(azDeg);
  return out.set(
    r * Math.cos(inc) * Math.sin(az),
    r * Math.sin(inc),
    r * Math.cos(inc) * Math.cos(az));
}
const _pathV = new THREE.Vector3();
function cinePos(time, out) {
  const seg = state.cineSegment;
  const tSeg = (time / seg) % N_KEYS;
  const i = Math.floor(tSeg), f = tSeg - i;
  const a = keyAt(i - 1), b = keyAt(i), c = keyAt(i + 1), d = keyAt(i + 2);
  return sphToVec(
    catmull(a.r, b.r, c.r, d.r, f),
    catmull(a.inc, b.inc, c.inc, d.inc, f),
    catmull(a.az, b.az, c.az, d.az, f),
    out);
}
const easeCubic = t => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

const PRESETS = {
  poster: { r: 24, inc: 38, az: 30 },
  edge: { r: 26, inc: 6, az: 10 },
  polar: { r: 28, inc: 82, az: 0 },
  close: { r: 9, inc: 14, az: 55 },
};

/* ================= mutable state ================= */

const state = {}; // param values, filled by param system
let cineMode = !NOCINE && !SHOT && !REDUCED;
let cineTime = Number.isFinite(URL_CTIME) ? URL_CTIME : 0;
let cineBlend = -1;          // >=0: blending into path over 2 s
const blendFrom = new THREE.Vector3();
let flight = null;           // preset flight {from:{r,inc,az}, to:{r,inc,az}, t}
let simTime = 0;
let frames = 0;
let rafId = 0;
let running = false;
let manualHintShown = false;
const t0 = performance.now();

/* ================= parameter console (21 controls) ================= */

const PARAM_DEFS = [
  { k: 'uSteps', label: 'GEODESIC STEPS', min: 60, max: 600, step: 10, def: () => PROFILES[qIndex].steps, dec: 0,
    apply: v => { uniforms.uSteps.value = Math.round(v); } },
  { k: 'uDin', label: 'DISK INNER RADIUS', min: 2, max: 4, step: 0.05, def: 2.75, dec: 2,
    apply: v => { uniforms.uDin.value = v; } },
  { k: 'uDout', label: 'DISK OUTER RADIUS', min: 10, max: 80, step: 1, def: 40, dec: 0,
    apply: v => { uniforms.uDout.value = v; } },
  { k: 'uDopMax', label: 'DOPPLER MAX', min: 1, max: 3, step: 0.05, def: 1.85, dec: 2,
    apply: v => { uniforms.uDopMax.value = v; } },
  { k: 'uOpNear', label: 'OPACITY INNER', min: 0.50, max: 1, step: 0.01, def: 0.90, dec: 2,
    apply: v => { uniforms.uOpNear.value = v; } },
  { k: 'uOpFar', label: 'OPACITY OUTER', min: 0.30, max: 1, step: 0.01, def: 0.80, dec: 2,
    apply: v => { uniforms.uOpFar.value = v; } },
  { k: 'diskBrightness', label: 'DISK BRIGHTNESS', min: 0.2, max: 3, step: 0.05, def: 1, dec: 2,
    apply: v => { uniforms.uDiskBright.value = v; } },
  { k: 'starBrightness', label: 'STAR BRIGHTNESS', min: 0.2, max: 3, step: 0.05, def: 1, dec: 2,
    apply: v => { uniforms.uStarBright.value = v; } },
  { k: 'skyFloor', label: 'SKY FLOOR', min: 0, max: 0.15, step: 0.005, def: 0.04, dec: 3,
    apply: v => { uniforms.uSkyFloor.value = v; } },
  { k: 'rotation', label: 'DISK ROTATION', min: 0, max: 3, step: 0.05, def: 1, dec: 2,
    apply: v => { uniforms.uRotSpeed.value = v; } },
  { k: 'bloomStrength', label: 'BLOOM STRENGTH', min: 0, max: 1.5, step: 0.05, def: 0.55, dec: 2,
    apply: v => { bloomPass.strength = v; } },
  { k: 'bloomRadius', label: 'BLOOM RADIUS', min: 0, max: 1, step: 0.05, def: 0.35, dec: 2,
    apply: v => { bloomPass.radius = v; } },
  { k: 'bloomThreshold', label: 'BLOOM THRESHOLD', min: 0, max: 1, step: 0.05, def: 0.55, dec: 2,
    apply: v => { bloomPass.threshold = v; } },
  { k: 'vignette', label: 'VIGNETTE', min: 0, max: 1.5, step: 0.05, def: 1, dec: 2,
    apply: v => { compositePass.uniforms.uVignette.value = v; } },
  { k: 'grain', label: 'FILM GRAIN', min: 0, max: 0.15, step: 0.005, def: 0.045, dec: 3,
    apply: v => { compositePass.uniforms.uGrain.value = v; } },
  { k: 'ca', label: 'CHROMATIC ABERRATION', min: 0, max: 0.01, step: 0.0005, def: 0.0028, dec: 4,
    apply: v => { compositePass.uniforms.uCA.value = v; } },
  { k: 'fov', label: 'FIELD OF VIEW °', min: 25, max: 80, step: 1, def: 44, dec: 0,
    apply: v => {
      camera.fov = v;
      camera.updateProjectionMatrix();
      uniforms.uFov.value = 1 / Math.tan(THREE.MathUtils.degToRad(v) / 2);
    } },
  { k: 'maxDistance', label: 'MAX DISTANCE RS', min: 40, max: 300, step: 5, def: 150, dec: 0,
    apply: v => { controls.maxDistance = v; } },
  { k: 'orbitSpeed', label: 'AUTO-ORBIT SPEED', min: 0, max: 1, step: 0.02, def: 0.12, dec: 2,
    apply: v => { controls.autoRotateSpeed = v; } },
  { k: 'cineSegment', label: 'CINE SEGMENT S', min: 4, max: 30, step: 1, def: 11, dec: 0,
    apply: () => {} },
  { k: 'debug', label: 'DEBUG MODE', min: 0, max: 9, step: 1, def: 0, dec: 0,
    apply: v => { uniforms.uDebug.value = Math.round(v); } },
];

const paramInputs = {};
const paramVals = {};

function defOf(d) { return typeof d.def === 'function' ? d.def() : d.def; }

function buildParams() {
  const rows = $('param-rows');
  const stored = store.get();
  for (const d of PARAM_DEFS) {
    let v = defOf(d);
    if (Number.isFinite(stored[d.k])) v = THREE.MathUtils.clamp(stored[d.k], d.min, d.max);
    state[d.k] = v;

    const row = document.createElement('div');
    row.className = 'prow';
    const head = document.createElement('div');
    head.className = 'phead';
    const lab = document.createElement('label');
    lab.textContent = d.label;
    lab.htmlFor = 'p-' + d.k;
    const val = document.createElement('span');
    val.className = 'pval';
    head.append(lab, val);
    const inp = document.createElement('input');
    inp.type = 'range';
    inp.id = 'p-' + d.k;
    inp.min = d.min; inp.max = d.max; inp.step = d.step;
    inp.value = v;
    inp.setAttribute('aria-label', d.label);
    inp.addEventListener('input', () => {
      const nv = parseFloat(inp.value);
      state[d.k] = nv;
      d.apply(nv);
      val.textContent = nv.toFixed(d.dec);
      persistParams();
    });
    row.append(head, inp);
    rows.append(row);
    paramInputs[d.k] = inp;
    paramVals[d.k] = val;
    val.textContent = v.toFixed(d.dec);
  }

  // URL overrides for this run only (not persisted)
  if (Number.isFinite(URL_STEPS)) state.uSteps = THREE.MathUtils.clamp(URL_STEPS, 60, 600);
  if (Number.isFinite(URL_DEBUG)) state.debug = THREE.MathUtils.clamp(URL_DEBUG, 0, 9);
  applyAllParams();
}

function applyAllParams() {
  for (const d of PARAM_DEFS) {
    d.apply(state[d.k]);
    paramInputs[d.k].value = state[d.k];
    paramVals[d.k].textContent = Number(state[d.k]).toFixed(d.dec);
  }
}

function persistParams() {
  const out = {};
  for (const d of PARAM_DEFS) out[d.k] = state[d.k];
  store.set(out);
}

function resetParams() {
  store.clear();
  for (const d of PARAM_DEFS) state[d.k] = defOf(d);
  applyAllParams();
}

/* ================= quality ================= */

function applyQuality(persistSteps) {
  const p = PROFILES[qIndex];
  if (persistSteps) {
    state.uSteps = p.steps;
    persistParams();
  }
  uniforms.uLite.value = p.lite ? 1 : 0;
  bloomPass.enabled = !p.lite; // bloom's blur chain is the costliest post pass
  uniforms.uSteps.value = Math.round(state.uSteps);
  if (paramInputs.uSteps) {
    paramInputs.uSteps.value = state.uSteps;
    paramVals.uSteps.textContent = String(Math.round(state.uSteps));
  }
  resize();
  $('t-prof').textContent = profLabel();
}

/* ================= resize ================= */

/* dynamic resolution: the ray pass renders into a viewport sub-rect scaled by
   renderScale — continuous, reallocation-free, invisible to change. Buffers are
   (re)allocated only here, on window resize or profile switch. */
let renderScale = Number.isFinite(URL_SCALE) ? THREE.MathUtils.clamp(URL_SCALE, 0.25, 1) : 1;
const MIN_SCALE = 0.3;
const BLOOM_CAP = 1280; // bloom is low-frequency glow; capping its chain is invisible

function effectiveDpr() {
  if (SHOT) return PROFILES[qIndex].dpr; // deterministic, supersampled stills
  // live: never render more device pixels than the display actually has
  const cap = Math.max(window.devicePixelRatio || 1, 1);
  return Math.min(PROFILES[qIndex].dpr, cap);
}

function applyRenderScale(force) {
  const sw = Math.max(1, Math.round(_dbSize.x * renderScale));
  const sh = Math.max(1, Math.round(_dbSize.y * renderScale));
  if (!force && sw === uniforms.uRes.value.x && sh === uniforms.uRes.value.y) return;
  rayTarget.viewport.set(0, 0, sw, sh);
  uniforms.uRes.value.set(sw, sh);
  upscalePass.uniforms.uUvScale.value.set(sw / _dbSize.x, sh / _dbSize.y);
  upscalePass.uniforms.uUvMax.value.set((sw - 0.5) / _dbSize.x, (sh - 0.5) / _dbSize.y);
}

const _dbSize = new THREE.Vector2();
function resize() {
  const w = window.innerWidth, h = window.innerHeight;
  const dpr = effectiveDpr();
  renderer.setPixelRatio(dpr);
  renderer.setSize(w, h);
  composer.setPixelRatio(dpr);
  composer.setSize(w, h);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  renderer.getDrawingBufferSize(_dbSize);
  rayTarget.setSize(_dbSize.x, _dbSize.y);
  applyRenderScale(true);
  if (_dbSize.x > BLOOM_CAP) {
    bloomPass.setSize(BLOOM_CAP, Math.max(1, Math.round(_dbSize.y * BLOOM_CAP / _dbSize.x)));
  }
  compositePass.uniforms.uRes.value.copy(_dbSize);
  uniforms.uFov.value = 1 / Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2);

  // parameter panel never overlaps the deck
  const deckTop = $('deck').getBoundingClientRect().top;
  $('params').style.maxHeight = Math.max(180, deckTop - 88 - 12) + 'px';
}
window.addEventListener('resize', resize);
window.addEventListener('orientationchange', () => setTimeout(resize, 60));

/* ================= cinema / presets / manual ================= */

function setCine(on, blend) {
  cineMode = on;
  const btn = $('btn-cine');
  btn.classList.toggle('active', on);
  btn.setAttribute('aria-pressed', String(on));
  deckTitle.textContent = on ? 'CINEMATIC SEQUENCE' : 'NAVIGATION';
  controls.enabled = !on;
  if (on) {
    flight = null;
    controls.autoRotate = false;
    syncAutoBtn();
    if (blend) { cineBlend = 0; blendFrom.copy(camera.position); }
    else cineBlend = -1;
    if (audio.on) alignAudioToCine();
  } else {
    controls.target.set(0, 0, 0);
    controls.update();
  }
}

function breakCine(fromUser) {
  if (flight) flight = null;
  if (!cineMode) return;
  setCine(false, false);
  if (fromUser && !manualHintShown) {
    manualHintShown = true;
    showHint(6000);
  }
}

canvas.addEventListener('pointerdown', () => breakCine(true), true);
canvas.addEventListener('wheel', () => breakCine(true), { capture: true, passive: true });
controls.addEventListener('start', () => breakCine(true));

function camSpherical() {
  const p = camera.position;
  const r = p.length();
  return {
    r,
    inc: THREE.MathUtils.radToDeg(Math.asin(THREE.MathUtils.clamp(p.y / Math.max(r, 1e-6), -1, 1))),
    az: THREE.MathUtils.radToDeg(Math.atan2(p.x, p.z)),
  };
}

function flyToPreset(name) {
  const t = PRESETS[name];
  if (!t) return;
  setCine(false, false);
  const from = camSpherical();
  let dAz = t.az - from.az;
  dAz = ((dAz % 360) + 540) % 360 - 180;
  flight = { from, to: { r: t.r, inc: t.inc, az: from.az + dAz }, t: 0, dur: 2.6 };
  controls.enabled = false;
}

function jumpToPreset(name) {
  const t = PRESETS[name];
  if (!t) return;
  setCine(false, false);
  sphToVec(t.r, t.inc, t.az, camera.position);
  camera.lookAt(0, 0, 0);
  controls.update();
}

function updateFlight(dt) {
  flight.t += dt;
  const k = easeCubic(Math.min(flight.t / flight.dur, 1));
  const f = flight.from, to = flight.to;
  sphToVec(
    f.r + (to.r - f.r) * k,
    f.inc + (to.inc - f.inc) * k,
    f.az + (to.az - f.az) * k,
    camera.position);
  camera.lookAt(0, 0, 0);
  if (flight.t >= flight.dur) {
    flight = null;
    controls.enabled = true;
    controls.target.set(0, 0, 0);
    controls.update();
  }
}

function updateCine(dt) {
  cineTime += dt;
  cinePos(cineTime, _pathV);
  if (cineBlend >= 0) {
    cineBlend += dt;
    const k = easeCubic(Math.min(cineBlend / 2, 1));
    camera.position.lerpVectors(blendFrom, _pathV, k);
    if (cineBlend >= 2) cineBlend = -1;
  } else {
    camera.position.copy(_pathV);
  }
  camera.lookAt(0, 0, 0);
}

function syncAutoBtn() {
  const b = $('btn-auto');
  b.classList.toggle('active', controls.autoRotate && !cineMode);
  b.setAttribute('aria-pressed', String(controls.autoRotate && !cineMode));
}

/* ================= HUD ================= */

let fpsFrames = 0, fpsTime = 0, fpsValue = 0;
let hudAccum = 1;
let fpsCapMode = URL_FPS === 30; // sticky 30 fps frame lock for weak machines
let capCountdown = 0, downgradeCountdown = 0;

function profLabel() {
  const s = renderScale;
  return PROFILES[qIndex].name +
    (s < 0.995 ? ' · ' + Math.round(s * 100) + '%' : '') +
    (fpsCapMode ? ' · 30 LOCK' : '');
}

// Degradation ladder, all reallocation-free until the last rung:
// continuous render scale -> 30 fps frame lock -> profile downgrade.
function adaptResolution() {
  if (SHOT || document.hidden || Number.isFinite(URL_SCALE)) return;
  const target = fpsCapMode ? 30 : 60;
  if (fpsValue < target - 8) {
    renderScale = Math.max(MIN_SCALE, renderScale * Math.max(0.72, fpsValue / target));
    applyRenderScale();
  } else if (fpsValue > target - 2.5 && renderScale < 1) {
    renderScale = Math.min(1, renderScale * 1.05);
    applyRenderScale();
  }
  const floored = renderScale <= MIN_SCALE + 0.01;
  if (!fpsCapMode && floored && fpsValue < 45) {
    if (++capCountdown >= 4) {
      fpsCapMode = true;
      showNotice('⚠ 30 FPS LOCK — STABILITY MODE', 5000);
    }
  } else capCountdown = 0;
  if (fpsCapMode && floored && fpsValue < 24 && qIndex > 0) {
    if (++downgradeCountdown >= 6) {
      downgradeCountdown = 0;
      qIndex--;
      state.uSteps = PROFILES[qIndex].steps; // session only, not persisted
      renderScale = 1; // new profile: re-tune from full scale
      applyQuality(false);
      showNotice('⚠ AUTO PROFILE: ' + PROFILES[qIndex].name, 5000);
    }
  } else downgradeCountdown = 0;
}

function updateHUD() {
  const p = camera.position;
  const r = p.length();
  $('t-dist').textContent = r.toFixed(2) + ' RS';
  $('t-inc').textContent =
    THREE.MathUtils.radToDeg(Math.asin(THREE.MathUtils.clamp(p.y / Math.max(r, 1e-6), -1, 1))).toFixed(1) + '°';
  $('t-steps').textContent = String(Math.round(uniforms.uSteps.value));
  $('t-prof').textContent = profLabel();
  $('t-fps').textContent = fpsValue > 0 ? fpsValue.toFixed(0) + ' FPS' : '—';

  const el = Math.floor((performance.now() - t0) / 1000);
  const hh = String(Math.floor(el / 3600)).padStart(2, '0');
  const mm = String(Math.floor((el % 3600) / 60)).padStart(2, '0');
  const ss = String(el % 60).padStart(2, '0');
  $('met-time').textContent = `${hh}:${mm}:${ss}`;
}

let hintTimer = 0;
function showHint(ms) {
  const hint = $('hint');
  hint.classList.add('show');
  clearTimeout(hintTimer);
  hintTimer = setTimeout(() => hint.classList.remove('show'), ms);
}

/* ================= audio ================= */

const audio = { on: false, intro: null, main: null, fade: 0, blocked: false };
const MAIN_LOOP_LEN = 176;

function initAudio() {
  const probe = document.createElement('audio');
  let mainSrc = 'audio/gargantua-main.ogg';
  if (probe.canPlayType('audio/ogg; codecs="opus"')) mainSrc = 'audio/gargantua-main.opus';
  else if (probe.canPlayType('audio/mpeg')) mainSrc = 'audio/gargantua-main.mp3';

  audio.intro = new Audio('audio/gargantua-intro.mp3');
  audio.intro.preload = 'auto';
  audio.main = new Audio(mainSrc);
  audio.main.preload = 'auto';
  audio.main.loop = true;
  document.body.append(audio.intro, audio.main);
}

function soundLabel() {
  const b = $('btn-sound');
  if (audio.blocked) b.innerHTML = '⚠ SOUND: BLOCKED';
  else b.innerHTML = audio.on ? '🔊 SOUND: ON' : '🔇 SOUND: OFF';
  b.classList.toggle('active', audio.on);
  b.setAttribute('aria-pressed', String(audio.on));
}

function audioBlocked() {
  audio.on = false;
  audio.blocked = true;
  soundLabel();
  setTimeout(() => { audio.blocked = false; soundLabel(); }, 2500);
}

function fadeMainTo(target, ms) {
  const startV = audio.main.volume;
  const startT = performance.now();
  cancelAnimationFrame(audio.fade);
  const step = () => {
    const k = Math.min((performance.now() - startT) / ms, 1);
    audio.main.volume = startV + (target - startV) * k;
    if (k < 1) audio.fade = requestAnimationFrame(step);
  };
  step();
}

function alignAudioToCine() {
  try { audio.main.currentTime = cineTime % MAIN_LOOP_LEN; } catch (e) { /* not seekable yet */ }
}

function startMain(fade) {
  if (cineMode) alignAudioToCine();
  audio.main.volume = fade ? 0.35 : 0.85;
  audio.main.play().then(() => { if (fade) fadeMainTo(0.85, 800); }).catch(audioBlocked);
}

function toggleSound() {
  if (audio.on) {
    audio.on = false;
    audio.intro.pause();
    audio.main.pause();
    soundLabel();
    return;
  }
  audio.on = true;
  soundLabel();
  const introVisible = !document.body.classList.contains('ready');
  if (introVisible) {
    audio.intro.volume = 0.85;
    audio.intro.onended = () => { if (audio.on) startMain(false); };
    audio.intro.play().catch(audioBlocked);
  } else {
    startMain(true);
  }
}

/* ================= UI wiring ================= */

$('btn-cine').addEventListener('click', () => {
  if (cineMode) setCine(false, false);
  else setCine(true, true);
});
$('btn-p1').addEventListener('click', () => flyToPreset('poster'));
$('btn-p2').addEventListener('click', () => flyToPreset('edge'));
$('btn-p3').addEventListener('click', () => flyToPreset('polar'));
$('btn-p4').addEventListener('click', () => flyToPreset('close'));
$('btn-auto').addEventListener('click', () => {
  if (cineMode) return;
  controls.autoRotate = !controls.autoRotate;
  syncAutoBtn();
});
$('btn-quality').addEventListener('click', () => {
  qIndex = (qIndex + 1) % PROFILES.length;
  renderScale = 1; // fresh start; adaptation re-tunes from full scale
  applyQuality(true);
  showNotice('RENDER PROFILE: ' + PROFILES[qIndex].name + ' — ' + PROFILES[qIndex].steps + ' STEPS / DPR ' + PROFILES[qIndex].dpr, 2200);
});
$('btn-params').addEventListener('click', toggleParams);
$('btn-hud').addEventListener('click', toggleHUD);
$('btn-sound').addEventListener('click', toggleSound);
$('btn-reset').addEventListener('click', resetParams);
$('btn-retry').addEventListener('click', () => location.reload());
$('btn-lowq').addEventListener('click', () => {
  qIndex = 0;
  applyQuality(true);
  hideRecover();
  if (!running) startLoop();
});

function toggleParams() {
  const el = $('params');
  el.classList.toggle('hidden');
  const open = !el.classList.contains('hidden');
  $('btn-params').classList.toggle('active', open);
  $('btn-params').setAttribute('aria-pressed', String(open));
}

function toggleHUD() {
  const hud = $('hud');
  hud.classList.toggle('off');
  const on = !hud.classList.contains('off');
  $('btn-hud').classList.toggle('active', on);
  $('btn-hud').setAttribute('aria-pressed', String(on));
}

window.addEventListener('keydown', e => {
  const tag = (document.activeElement && document.activeElement.tagName) || '';
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
  switch (e.key.toLowerCase()) {
    case '1': flyToPreset('poster'); break;
    case '2': flyToPreset('edge'); break;
    case '3': flyToPreset('polar'); break;
    case '4': flyToPreset('close'); break;
    case 'c': cineMode ? setCine(false, false) : setCine(true, true); break;
    case 'r': resetParams(); break;
    case 'p': toggleParams(); break;
    case 'm': toggleSound(); break;
    case 'h': toggleHUD(); break;
  }
});

/* ================= context loss ================= */

canvas.addEventListener('webglcontextlost', e => {
  e.preventDefault();
  stopLoop();
  showRecover('WEBGL CONTEXT LOST — AWAITING GPU RECOVERY');
});
canvas.addEventListener('webglcontextrestored', () => {
  hideRecover();
  resize();
  startLoop();
});
window.addEventListener('unhandledrejection', () => { /* audio promise rejections handled locally */ });

/* ================= main loop ================= */

const clock = new THREE.Clock();
let readyDone = false;

let smoothDt = 1 / 60;
let lastFrameStamp = 0;

function frame(now) {
  rafId = requestAnimationFrame(frame);
  // 30 fps lock: skipped frames cost nothing; clock.getDelta() on the next
  // rendered frame covers the whole gap, so simulation time stays continuous
  if (fpsCapMode && !SHOT) {
    if (now - lastFrameStamp < 1000 / 30 - 0.5) return;
    lastFrameStamp = now;
  }
  const dt = Math.min(clock.getDelta(), 0.1);
  simTime += dt;

  // camera motion consumes a low-passed delta so frame-time jitter never
  // becomes visible spatial jitter along the cinematic path
  smoothDt += (Math.min(dt, 1 / 20) - smoothDt) * 0.12;

  if (flight) updateFlight(smoothDt);
  else if (cineMode) updateCine(smoothDt);
  else controls.update();

  uniforms.uTime.value = simTime;
  uniforms.uCamPos.value.copy(camera.position);
  uniforms.uCamTarget.value.copy(controls.target);
  compositePass.uniforms.uTime.value = simTime;

  try {
    renderer.setRenderTarget(rayTarget);
    renderer.render(fsScene, fsCam);
    renderer.setRenderTarget(null);
    if (PROFILES[qIndex].lite) liteQuad.render(renderer);
    else composer.render();
  } catch (err) {
    stopLoop();
    showRecover('RENDER FAULT — ' + (err && err.message ? err.message : 'UNKNOWN'));
    return;
  }
  frames++;

  if (!readyDone) {
    readyDone = true;
    // dismiss the intro on the first WebGL frame, but never cut the 5.2 s card
    // sequence short on machines that compile the shader quickly
    const wait = SHOT ? 0 : Math.max(0, 3600 - (performance.now() - t0));
    setTimeout(() => {
      document.body.classList.add('ready');
      if (!SHOT) setTimeout(() => showHint(10000), 2500 + 1600);
    }, wait);
  }

  if (SHOT && frames >= 4) {
    stopLoop();
    updateHUD();
    if (qs.has('dump')) {
      // expose the still as a data URL for headless capture via --dump-dom
      const d = document.createElement('div');
      d.id = 'shot-data';
      d.style.display = 'none';
      d.textContent = renderer.domElement.toDataURL('image/png');
      document.body.appendChild(d);
    }
    document.title = 'SHOT_OK';
    return;
  }

  fpsFrames++;
  fpsTime += dt;
  if (fpsTime >= 1) {
    fpsValue = fpsFrames / fpsTime;
    fpsFrames = 0; fpsTime = 0;
    adaptResolution();
  }
  hudAccum += dt;
  if (hudAccum >= 0.25) { hudAccum = 0; updateHUD(); }

  if (Number.isFinite(URL_BENCH) && !frame._benchDone &&
      performance.now() - t0 > URL_BENCH * 1000 && fpsValue > 0) {
    frame._benchDone = true;
    document.title = 'BENCH_OK fps=' + fpsValue.toFixed(1) +
      ' scale=' + Math.round(renderScale * 100) +
      ' prof=' + PROFILES[qIndex].name +
      ' dpr=' + (window.devicePixelRatio || 1) +
      ' buf=' + _dbSize.x + 'x' + _dbSize.y;
  }
}

function startLoop() {
  if (running) return;
  running = true;
  clock.getDelta();
  rafId = requestAnimationFrame(frame);
}
function stopLoop() {
  running = false;
  cancelAnimationFrame(rafId);
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) stopLoop();
  else if (!SHOT || frames < 4) startLoop();
});

/* ================= startup ================= */

buildParams();
applyQuality(false);
initAudio();
soundLabel();

if (SHOT || REDUCED) controls.autoRotate = false; // deterministic captures / calm start

if (PRESETS[URL_CAM]) {
  jumpToPreset(URL_CAM);
} else if (cineMode || (SHOT && Number.isFinite(URL_CTIME))) {
  cinePos(cineTime, _pathV);
  camera.position.copy(_pathV);
  camera.lookAt(0, 0, 0);
}

setCine(cineMode && !SHOT, false);
if (REDUCED) { controls.autoRotate = false; }
syncAutoBtn();
resize();
updateHUD();

// safety escape: never trap the user behind the intro
setTimeout(() => document.body.classList.add('ready'), 9000);

startLoop();
