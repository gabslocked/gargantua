// GARGANTUA — GLSL sources.
// RAY_FRAG integrates Schwarzschild null geodesics per pixel (RS = 1, c = G = 1)
// and shades the accretion disk, halo, photon ring and lensed background.

export const RAY_VERT = /* glsl */`
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

export const RAY_FRAG = /* glsl */`
precision highp float;
precision highp int;

varying vec2 vUv;

uniform vec2  uRes;
uniform float uTime;
uniform vec3  uCamPos;
uniform vec3  uCamTarget;
uniform float uFov;
uniform int   uSteps;
uniform float uRotSign;
uniform int   uDebug;
uniform float uDin;
uniform float uDout;
uniform float uDopMax;
uniform float uOpNear;
uniform float uOpFar;
uniform float uDiskBright;
uniform float uStarBright;
uniform float uSkyFloor;
uniform float uRotSpeed;
uniform int   uLite;   // 1 = MINIMAL profile: cheaper noise + sparser sky

#define RS 1.0
#define PI 3.14159265359

/* ---------- hash / value noise / fbm ---------- */

float hash13(vec3 p) {
  p = fract(p * 0.1031);
  p += dot(p, p.zyx + 31.32);
  return fract((p.x + p.y) * p.z);
}

vec3 hash33(vec3 p) {
  p = fract(p * vec3(0.1031, 0.1030, 0.0973));
  p += dot(p, p.yxz + 33.33);
  return fract((p.xxy + p.yxx) * p.zyx);
}

float vnoise(vec3 p) {
  vec3 i = floor(p);
  vec3 f = fract(p);
  vec3 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(mix(hash13(i + vec3(0., 0., 0.)), hash13(i + vec3(1., 0., 0.)), u.x),
        mix(hash13(i + vec3(0., 1., 0.)), hash13(i + vec3(1., 1., 0.)), u.x), u.y),
    mix(mix(hash13(i + vec3(0., 0., 1.)), hash13(i + vec3(1., 0., 1.)), u.x),
        mix(hash13(i + vec3(0., 1., 1.)), hash13(i + vec3(1., 1., 1.)), u.x), u.y),
    u.z);
}

// Five octaves, frequency x2.03 plus offset 11.3, amplitude halved from .5.
float fbm(vec3 p) {
  float a = 0.5;
  float s = 0.0;
  for (int i = 0; i < 5; i++) {
    s += a * vnoise(p);
    p = p * 2.03 + 11.3;
    a *= 0.5;
  }
  return s;
}

// Three-octave variant for secondary detail fields (warp/streak/lane/dust):
// visually equivalent at disk scale, ~60% cheaper per sample.
float fbm3(vec3 p) {
  float a = 0.5;
  float s = 0.0;
  for (int i = 0; i < 3; i++) {
    s += a * vnoise(p);
    p = p * 2.03 + 11.3;
    a *= 0.5;
  }
  return s * 1.143; // renormalize to fbm() amplitude range
}

/* ---------- pseudo-blackbody palette ---------- */

vec3 blackbody(float t) {
  vec3 c = mix(vec3(0.55, 0.06, 0.01), vec3(1.0, 0.42, 0.10), smoothstep(0.0, 0.55, t));
  c = mix(c, vec3(1.0, 0.86, 0.55), smoothstep(0.50, 1.05, t));
  c = mix(c, vec3(0.85, 0.92, 1.25), smoothstep(1.05, 1.90, t));
  return c;
}

/* ---------- lensed background: milky way + 4 star layers ---------- */

vec3 starLayer(vec3 d, float sc, float thr, float seed) {
  vec3 q = d * sc + seed;
  vec3 id = floor(q);
  vec3 f = fract(q) - 0.5;
  float h = hash13(id + seed * 0.719);
  if (h < thr) return vec3(0.0);
  vec3 h3 = hash33(id);
  vec3 off = (h3 - 0.5) * 0.72;
  float dist = length(f - off);
  float amp = (h - thr) / max(1.0 - thr, 1e-4);
  float star = exp(-dist * dist * 60.0) * (0.5 + 1.6 * amp);
  vec3 tint = mix(vec3(1.0), mix(vec3(1.0, 0.80, 0.60), vec3(0.62, 0.76, 1.0), h3.x), 0.6);
  vec3 col = star * tint;
  // rare hero stars with soft warm/blue glow
  if (h > 0.9975) {
    vec3 heroTint = mix(vec3(1.0, 0.74, 0.48), vec3(0.55, 0.70, 1.0), step(0.5, h3.y));
    col += exp(-dist * dist * 9.0) * 1.1 * heroTint;
  }
  return col;
}

vec3 milkyWay(vec3 d) {
  vec3 n = normalize(vec3(0.25, 1.0, 0.15));
  float w = dot(d, n);
  float band = exp(-w * w * 7.0);
  float clouds = uLite == 1 ? fbm3(d * 3.1 + 2.7) : fbm(d * 3.1 + 2.7);
  float wisps  = fbm3(d * 7.4 + 9.1);
  float dust   = fbm3(d * 5.6 + 4.3);
  vec3 col = mix(vec3(0.04, 0.07, 0.20), vec3(0.42, 0.24, 0.52), clamp(clouds * 1.5 - 0.18, 0.0, 1.0));
  col += vec3(0.30, 0.20, 0.42) * wisps * wisps * 0.85;
  float obscure = 1.0 - 0.78 * smoothstep(0.42, 0.72, dust);
  return col * band * obscure * 1.15;
}

vec3 background(vec3 d) {
  vec3 col = uSkyFloor * vec3(0.10, 0.13, 0.28);
  col += milkyWay(d);
  col += starLayer(d,                          55.0,  0.952, 13.0);
  col += starLayer(d.yzx * vec3(1., -1., 1.),  95.0,  0.952, 57.0);
  if (uLite == 0) {
    col += starLayer(d.zxy * vec3(-1., 1., 1.), 160.0,  0.952, 91.0);
    col += starLayer(d.yxz * vec3(1., 1., -1.), 265.0,  0.968, 23.0);
  }
  return col * uStarBright;
}

/* ---------- disk shading at an analytic plane crossing ---------- */

vec3 diskShade(vec3 q, float qr, vec3 rayDir, out float alpha, out float turbDbg) {
  // physical flux, ISCO pinned at r = 3
  float x = max(qr, 3.001);
  float flux = pow(x / 3.0, -3.0) * (1.0 - sqrt(3.0 / x));
  float temp = pow(max(flux * 10.0, 1e-6), 0.25);

  // differential rotation: rotate the normalized in-plane direction (no atan seam)
  float ang = atan(q.z, q.x);
  vec2 dirp = q.xz / max(qr, 1e-4);
  float omega = uRotSign * 1.1 * uRotSpeed * pow(3.0 / max(qr, 0.5), 1.5);
  float rot = omega * uTime;
  float cs = cos(rot), sn = sin(rot);
  vec2 rp = mat2(cs, -sn, sn, cs) * dirp;
  vec2 sp = rp * qr;

  // turbulence: domain warp x1.5, inner detail, azimuthal streaks x22, dark lanes
  // (base keeps the full five-octave fbm; secondary fields use the cheap variant)
  float warp = fbm3(vec3(sp * 0.30, uTime * 0.035)) * 1.5;
  float base = uLite == 1 ? fbm3(vec3(sp * 0.55 + warp, qr * 0.22))
                          : fbm(vec3(sp * 0.55 + warp, qr * 0.22));
  float innerMask = smoothstep(18.0, 4.0, qr);
  float fine = fbm3(vec3(sp * 2.3, 3.7 + warp * 0.6));
  float turb = mix(0.72, 1.55, base) * mix(1.0, 0.62 + 0.9 * fine, innerMask);
  float streak = 0.58 + 0.42 * fbm3(vec3(rp * 3.0, log(max(qr, 1.0)) * 22.0));
  float lane = 0.55 + 0.45 * smoothstep(0.30, 0.72, fbm3(vec3(rp * 1.6, qr * 0.55) + 5.0));
  turbDbg = clamp(turb * streak * lane * 0.55, 0.0, 1.0);

  float I = flux * 11.0 * turb * streak * lane;
  I += exp(-pow((qr - 3.1) * 3.0, 2.0)) * 2.8;
  float outerFade = smoothstep(uDout, uDout - 14.0, qr);
  I *= outerFade;

  // special relativity: Doppler beaming + gravitational redshift
  float beta = sqrt(0.5 / max(qr, 0.51));
  float gamma = 1.0 / sqrt(max(1.0 - beta * beta, 1e-4));
  vec3 tdir = normalize(vec3(-sin(ang), 0.0, cos(ang))) * uRotSign;
  float D = 1.0 / max(gamma * (1.0 - dot(tdir * beta, rayDir)), 1e-3);
  D = clamp(D, 0.50, uDopMax);
  float g = sqrt(max(1.0 - RS / max(qr, RS + 1e-3), 0.0));

  alpha = mix(uOpFar, uOpNear, smoothstep(13.0, 4.0, qr)) * outerFade;
  return blackbody(temp * D * g) * I * (D * D * D) * g;
}

/* ---------- main: null-geodesic march ---------- */

void main() {
  vec2 p = (gl_FragCoord.xy - 0.5 * uRes) / uRes.y;

  vec3 ro = uCamPos;
  vec3 ww = normalize(uCamTarget - ro);
  vec3 worldUp = abs(ww.y) > 0.999 ? vec3(1.0, 0.0, 0.0) : vec3(0.0, 1.0, 0.0);
  vec3 uu = normalize(cross(ww, worldUp));
  vec3 vv = cross(uu, ww);
  vec3 rd = normalize(p.x * uu + p.y * vv + uFov * ww);

  vec3 pos = ro;
  vec3 vel = rd;
  vec3 col = vec3(0.0);
  vec3 diskAcc = vec3(0.0);
  float trans = 1.0;
  float minR = 1e5;
  float lastR = length(ro);
  int stepsUsed = 0;
  bool escaped = false;

  int crossCount = 0;
  int validCross = 0;
  float firstAng = -10.0;
  float crossRadius = 0.0;
  float turbDbg = 0.0;

  for (int i = 0; i < 600; i++) {
    if (i >= uSteps) break;

    float r = length(pos);
    lastR = r;
    minR = min(minR, r);

    if (r < 1.03 * RS) { trans = 0.0; break; }          // captured: pure black horizon
    if (r > 45.0 && dot(pos, vel) > 0.0) { escaped = true; break; }

    // exact Schwarzschild photon acceleration
    vec3 h = cross(pos, vel);
    float h2 = dot(h, h);
    float r2 = r * r;
    vec3 acc = -1.5 * RS * h2 / (r2 * r2 * r) * pos;

    // adaptive stepping: fine near the photon sphere where curvature matters,
    // coarser far out; outbound far rays sprint to the escape radius (plane
    // crossings still register — the y sign test is step-size independent)
    float dt = max(0.012, r * mix(0.02, 0.075, smoothstep(6.0, 24.0, r)));
    if (r > 26.0 && dot(pos, vel) > 0.0) dt *= 1.8;
    vel = normalize(vel + acc * dt);
    vec3 npos = pos + vel * dt;

    // analytic equatorial-plane crossing
    if (pos.y * npos.y <= 0.0) {
      float t = abs(pos.y) / (abs(pos.y) + abs(npos.y) + 1e-5);
      vec3 q = mix(pos, npos, t);
      float qr = length(q.xz);
      crossCount++;
      if (qr > uDin && qr < uDout) {
        validCross++;
        if (firstAng < -9.0) {
          firstAng = atan(q.z, q.x);
          crossRadius = qr;
        }
        float alpha; float tdb;
        vec3 dcol = diskShade(q, qr, vel, alpha, tdb);
        if (turbDbg <= 0.0) turbDbg = tdb;
        vec3 add = trans * alpha * dcol * uDiskBright;
        col += add;
        diskAcc += add;
        trans *= (1.0 - alpha);
      }
    }

    // thin volumetric halo hugging the disk
    float absY = abs(npos.y);
    float rr = length(npos.xz);
    if (absY < 0.45 && rr > uDin && rr < uDout) {
      float density = exp(-absY * 30.0) * 0.03 * smoothstep(uDout - 1.0, 10.0, rr);
      float gx = max(rr, 3.001);
      float gflux = pow(gx / 3.0, -3.0) * (1.0 - sqrt(3.0 / gx));
      vec3 diskGlow = blackbody(pow(max(gflux * 10.0, 1e-6), 0.25)) * (gflux * 8.0 + 0.12);
      vec3 add = trans * diskGlow * density * dt * uDiskBright;
      col += add;
      diskAcc += add;
    }

    pos = npos;
    stepsUsed++;
    if (trans < 0.02) break;
  }

  // lensed background sampled along the final escape direction; rays that
  // exhaust the step budget deep in the field fade to black instead of
  // painting an unlensed fake sky over the shadow (visible at low budgets)
  vec3 bgc = vec3(0.0);
  if (trans > 0.0) {
    float budget = escaped ? 1.0 : smoothstep(2.5, 8.0, lastR);
    bgc = background(normalize(vel));
    col += trans * bgc * budget * clamp((lastR - 1.03) * 0.45, 0.45, 1.0);
  }

  // photon ring at the critical impact parameter
  float ring = exp(-pow((minR - 1.55) * 4.0, 2.0));
  col += ring * vec3(1.0, 0.92, 0.80) * 0.05;

  vec3 outCol = col;
  if (uDebug == 1) {
    outCol = diskAcc;
  } else if (uDebug == 2) {
    outCol = trans * bgc;
  } else if (uDebug == 3) {
    outCol = vec3(float(stepsUsed) / max(float(uSteps), 1.0));
  } else if (uDebug == 4) {
    outCol = validCross > 0 ? vec3(crossRadius / uDout) : vec3(0.0);
  } else if (uDebug == 5) {
    outCol = vec3(turbDbg);
  } else if (uDebug == 6) {
    outCol = vec3(minR / 12.0, float(crossCount) / 4.0, 0.0);
  } else if (uDebug == 7) {
    if (validCross == 0) outCol = vec3(0.0);
    else if (validCross == 1) outCol = vec3(0.1, 0.25, 1.0);
    else if (validCross == 2) outCol = vec3(0.1, 1.0, 0.25);
    else outCol = vec3(1.0, 0.12, 0.10);
  } else if (uDebug == 8) {
    outCol = validCross > 0 ? 0.5 + 0.5 * sin(firstAng + vec3(0.0, 2.0944, 4.1888)) : vec3(0.0);
  } else if (uDebug == 9) {
    outCol = validCross > 0
      ? mix(vec3(0.08, 0.30, 0.85), vec3(1.0, 0.75, 0.20), step(0.5, fract(crossRadius * 0.5)))
      : vec3(0.0);
  }

  gl_FragColor = vec4(outCol, 1.0);
}
`;

/* ---------- final composite: CA -> ACES -> vignette -> grain ---------- */

export const COMPOSITE_VERT = /* glsl */`
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

export const COMPOSITE_FRAG = /* glsl */`
precision highp float;

varying vec2 vUv;

uniform sampler2D tDiffuse;
uniform vec2  uRes;
uniform float uTime;
uniform float uVignette;
uniform float uGrain;
uniform float uCA;

vec3 aces(vec3 x) {
  return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0);
}

void main() {
  vec2 uv = vUv;
  vec2 dir = uv - 0.5;

  float ca = uCA * dot(dir, dir);
  float r = texture2D(tDiffuse, uv + dir * ca).r;
  vec4 c = texture2D(tDiffuse, uv);
  float b = texture2D(tDiffuse, uv - dir * ca).b;
  vec3 col = vec3(r, c.g, b);

  col = aces(col * 0.95);

  float aspect = uRes.x / max(uRes.y, 1.0);
  float vig = smoothstep(1.30, 0.30, length(dir * vec2(aspect, 1.0)) * 1.15);
  col *= mix(1.0, vig, uVignette);

  float g = fract(sin(dot(gl_FragCoord.xy + fract(uTime * 13.7) * 97.0,
                          vec2(12.9898, 78.233))) * 43758.5453) - 0.5;
  col += g * uGrain * (1.0 - 0.5 * col);

  gl_FragColor = vec4(col, 1.0);
}
`;
