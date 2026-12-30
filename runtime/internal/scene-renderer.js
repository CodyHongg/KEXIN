import * as THREE from "three";
import { RENDER_TIER, TIER } from "../render-tier.js";

// Scene renderer with unified Linear HDR pipeline (PC tier):
//   1. Single-pass Linear HDR render (HalfFloat, depth+stencil, 4x MSAA by default for crisp
//      geometry and hardware Alpha-to-Coverage foliage edges)
//   2. Half-res HBAO + directional/spot contact shadows + temporal accumulation + bilateral blur
//   2.5 Optional quarter-res volumetric fog & shadow-map light shafts (opt-in via atmosphere.volumetric or options.volumetric, lazy-allocated)
//   3. Stencil-split AO multiply + optional volumetric light-shaft composite into Linear HDR
//   4. 3-level Dual-Kawase selective HDR bloom (default profile, NaN/firefly safe)
//   5. Tone-mapping-matched composite (exact Three.js r170 AgX / ACES / Linear — 1:1 PC/mobile color parity)
//   6. Optional FXAA 3.11 edge anti-aliasing (off by default when MSAA is active)
//
// On mobile (or when ao = false), draws directly to the canvas with zero offscreen passes unless
// bounded OKLab colorGrade or opt-in volumetric fog is active (mobile volumetric runs at <=240px,
// <=8 steps and composites directly inside finalPass with zero extra full-res pass).

const FULLSCREEN_VERT = `
varying vec2 vUv;
void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`;

// Lightweight depth-only alpha-cutout fragment shader for Cutout Foliage Z-Prepass.
// Shares exact vertexShader, wind uniforms, map, uCut, and uA2C with FoliageMaterial so
// EqualDepth color pass matches sub-pixel identically and enables hardware Early-Z.
const CUTOUT_ZPREPASS_FRAG = `
uniform sampler2D map;
uniform bool hasMap;
uniform float uCut;
uniform float uA2C;
varying vec2 vUv;
void main() {
  if (hasMap) {
    float hmRawA = texture2D(map, vUv).a;
    if (uA2C > 0.5 && uCut > 0.001) {
      float a = clamp((hmRawA - uCut) / max(fwidth(hmRawA), 0.0001) + 0.5, 0.0, 1.0);
      if (a <= 0.001) discard;
      gl_FragColor = vec4(0.0, 0.0, 0.0, a);
    } else {
      if (hmRawA < uCut) discard;
      gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0);
    }
  } else {
    gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0);
  }
}`;

const zpreCanvasMsaaCache = new WeakMap();
function hasZPrepassCanvasMsaa(ren) {
  const glCtx = ren?.getContext?.();
  if (!glCtx) return false;
  if (!zpreCanvasMsaaCache.has(glCtx)) {
    const attrs = glCtx.getContextAttributes?.();
    let samples = 0;
    if (attrs?.antialias && !attrs?.alpha) {
      try {
        const prev = glCtx.getParameter(glCtx.FRAMEBUFFER_BINDING);
        samples = prev === null ? glCtx.getParameter(glCtx.SAMPLES) || 0 : 4;
      } catch {
        samples = 4;
      }
    }
    zpreCanvasMsaaCache.set(glCtx, samples >= 2);
  }
  return zpreCanvasMsaaCache.get(glCtx);
}

// Hardware depth -> positive view distance, at AO resolution.
const LINEARIZE_FRAG = `
varying vec2 vUv;
uniform sampler2D tDepth;
uniform vec2 fullTexel;
uniform float cameraNear, cameraFar, orthographic;
void main() {
  vec2 h = fullTexel * 0.5;
  float d = min(min(texture2D(tDepth, vUv + vec2(-h.x, -h.y)).x, texture2D(tDepth, vUv + vec2(h.x, -h.y)).x),
                min(texture2D(tDepth, vUv + vec2(-h.x, h.y)).x, texture2D(tDepth, vUv + vec2(h.x, h.y)).x));
  float z;
  if (d >= 1.0) z = 1e7;
  else if (orthographic > 0.5) z = cameraNear + d * (cameraFar - cameraNear);
  else z = (cameraNear * cameraFar) / (cameraFar - d * (cameraFar - cameraNear));
  gl_FragColor = vec4(z, 0.0, 0.0, 1.0);
}`;

// Full-resolution linear depth for depth-aware upsample and sky detection.
const FULL_LINEAR_FRAG = `
varying vec2 vUv;
uniform sampler2D tDepth;
uniform float cameraNear, cameraFar, orthographic;
void main() {
  float d = texture2D(tDepth, vUv).x;
  float z;
  if (d >= 1.0) z = 60000.0;
  else if (orthographic > 0.5) z = cameraNear + d * (cameraFar - cameraNear);
  else z = (cameraNear * cameraFar) / (cameraFar - d * (cameraFar - cameraNear));
  gl_FragColor = vec4(min(z, 60000.0), 0.0, 0.0, 1.0);
}`;

// View-space reconstruction from linear distance. Handles off-axis and ortho.
const VIEW_GLSL = `
uniform sampler2D tLinear;
uniform vec4 projInfo;
uniform float orthographic;
float linearAt(vec2 uv) { return texture2D(tLinear, uv).x; }
vec3 viewAt(vec2 uv, float z) {
  vec2 ndc = uv * 2.0 - 1.0;
  vec2 xy = orthographic > 0.5 ? (ndc - projInfo.zw) * projInfo.xy : (ndc + projInfo.zw) * projInfo.xy * z;
  return vec3(xy, -z);
}
vec2 uvOf(vec3 q) {
  vec2 ndc = orthographic > 0.5 ? q.xy / projInfo.xy + projInfo.zw : q.xy / (projInfo.xy * -q.z) - projInfo.zw;
  return ndc * 0.5 + 0.5;
}`;

// Horizon-based AO + 12-step screen-space contact shadow toward the main shadow light.
const AO_FRAG = `
varying vec2 vUv;
${VIEW_GLSL}
uniform vec2 resolution;
uniform float radius, thickness, bias, frame, maxPixels, projScale;
uniform float contactLength, contactOn;
uniform vec4 lightView;
uniform vec4 lightCone;
float contactShadow(vec3 p, vec3 n, float jitter) {
  if (contactOn < 0.5 || lightView.w < -0.5) return 1.0;
  vec3 L = lightView.w > 0.5 ? normalize(lightView.xyz - p) : lightView.xyz;
  if (lightCone.w > -1.0 && dot(-L, lightCone.xyz) < lightCone.w) return 1.0;
  float ndl = dot(n, L);
  if (ndl <= 0.02) return 1.0;
  float z0 = -p.z;
  vec3 o = p + n * (0.01 + 0.002 * z0);
  float thick = 0.25 + 0.01 * z0;
  for (int i = 0; i < 12; i++) {
    float t = (float(i) + jitter) / 12.0 * contactLength;
    vec3 q = o + L * t;
    if (q.z > -0.01) break;
    vec2 uv = uvOf(q);
    if (uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0) break;
    float diff = -q.z - linearAt(uv);
    if (diff > 0.003 * z0 && diff < thick) return 1.0 - (1.0 - t / contactLength) * smoothstep(0.02, 0.2, ndl);
  }
  return 1.0;
}
const int DIRS = 6;
const int STEPS = 4;
float ign(vec2 p) { return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))); }
void main() {
  float z = linearAt(vUv);
  if (z > 1e6) { gl_FragColor = vec4(1.0); return; }
  vec3 p = viewAt(vUv, z);
  vec2 texel = 1.0 / resolution;
  vec2 ux = vec2(texel.x, 0.0), uy = vec2(0.0, texel.y);
  vec3 px1 = viewAt(vUv + ux, linearAt(vUv + ux)) - p;
  vec3 px0 = p - viewAt(vUv - ux, linearAt(vUv - ux));
  vec3 py1 = viewAt(vUv + uy, linearAt(vUv + uy)) - p;
  vec3 py0 = p - viewAt(vUv - uy, linearAt(vUv - uy));
  vec3 n = normalize(cross(abs(px1.z) < abs(px0.z) ? px1 : px0, abs(py1.z) < abs(py0.z) ? py1 : py0));
  if (dot(n, p) > 0.0) n = -n;
  float pixels = clamp(radius * projScale / (orthographic > 0.5 ? 1.0 : z), 0.0, maxPixels);
  float noise = fract(ign(gl_FragCoord.xy) + frame * 0.618034);
  float jitter = fract(ign(gl_FragCoord.yx + 17.0) + frame * 0.754878);
  float contact = contactShadow(p, n, jitter);
  if (pixels < 1.5) { gl_FragColor = vec4(1.0, contact, 1.0, 1.0); return; }
  float occlusion = 0.0;
  for (int i = 0; i < DIRS; i++) {
    float angle = (float(i) + noise) * 6.2831853 / float(DIRS);
    vec2 dir = vec2(cos(angle), sin(angle)) * texel * pixels;
    float best = 0.0;
    for (int s = 0; s < STEPS; s++) {
      float t = (float(s) + jitter) / float(STEPS);
      vec2 uv = vUv + dir * (t * t * 0.9 + 0.1);
      float sz = linearAt(uv);
      if (sz > 1e6) continue;
      vec3 delta = viewAt(uv, sz) - p;
      float dist = length(delta);
      if (dist < 0.02 * z) continue;
      float horizon = dot(delta, n) / max(dist, 1e-4) - bias;
      float falloff = clamp(1.0 - dist * dist / (radius * radius), 0.0, 1.0);
      float front = clamp(2.0 - delta.z / thickness, 0.0, 1.0);
      best = max(best, horizon * falloff * front);
    }
    occlusion += clamp(best, 0.0, 1.0);
  }
  gl_FragColor = vec4(1.0 - occlusion / float(DIRS), contact, 1.0, 1.0);
}`;

// Temporal accumulation with depth disocclusion rejection and neighborhood clamp.
const TEMPORAL_FRAG = `
varying vec2 vUv;
${VIEW_GLSL}
uniform sampler2D tAO;
uniform sampler2D tHistory;
uniform mat4 cameraWorld, prevView, prevViewProj;
uniform float blend, historyValid;
uniform vec2 resolution;
void main() {
  float z = linearAt(vUv);
  vec2 current = texture2D(tAO, vUv).rg;
  if (z > 1e6 || historyValid < 0.5) { gl_FragColor = vec4(current, z, 1.0); return; }
  vec4 world = cameraWorld * vec4(viewAt(vUv, z), 1.0);
  vec4 clip = prevViewProj * world;
  vec2 prevUv = clip.xy / clip.w * 0.5 + 0.5;
  if (clip.w <= 0.0 || prevUv.x < 0.0 || prevUv.y < 0.0 || prevUv.x > 1.0 || prevUv.y > 1.0) {
    gl_FragColor = vec4(current, z, 1.0); return;
  }
  vec3 history = texture2D(tHistory, prevUv).rgb;
  float expected = -(prevView * world).z;
  if (abs(history.b - expected) > 0.02 * expected + 0.05) { gl_FragColor = vec4(current, z, 1.0); return; }
  vec2 texel = 1.0 / resolution;
  vec2 lo = current, hi = current;
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    vec2 v = texture2D(tAO, vUv + vec2(float(x), float(y)) * texel).rg;
    lo = min(lo, v); hi = max(hi, v);
  }
  vec2 spread = hi - lo;
  vec2 clamped = clamp(history.rg, lo - spread * 0.5 - 0.05, hi + spread * 0.5 + 0.05);
  gl_FragColor = vec4(mix(clamped, current, blend), z, 1.0);
}`;

// Depth-aware separable bilateral blur at AO resolution.
const BLUR_FRAG = `
varying vec2 vUv;
uniform sampler2D tLinear;
uniform sampler2D tAO;
uniform vec2 direction;
void main() {
  float cz = texture2D(tLinear, vUv).x;
  if (cz > 1e6) { gl_FragColor = vec4(1.0); return; }
  vec2 total = vec2(0.0); float weight = 0.0;
  for (int i = -4; i <= 4; i++) {
    vec2 uv = vUv + direction * float(i) * 1.5;
    float z = texture2D(tLinear, uv).x;
    float w = exp(-float(i * i) * 0.12) * max(0.0, 1.0 - abs(z - cz) / (0.04 * cz + 0.02));
    total += texture2D(tAO, uv).rg * w;
    weight += w;
  }
  gl_FragColor = vec4(weight > 0.0 ? total / weight : vec2(1.0), 1.0, 1.0);
}`;

// Multiply AO + contact shadows into linear HDR colour with depth-aware upsample and fog fade.
const COMPOSITE_FRAG = `
varying vec2 vUv;
uniform sampler2D tFullLinear;
uniform sampler2D tLinear;
uniform sampler2D tAO;
uniform vec2 lowResolution;
uniform float intensity, power, fadeStart, fadeEnd, debug, contactIntensity;
uniform float fogEnabled, fogMaxOpacity;
uniform vec4 fogDistance, fogHeight, projInfo;
uniform mat4 cameraWorld;
uniform vec3 cameraPos;
float fogTransmission(vec2 uv, float z) {
  if (fogEnabled < 0.5) return 1.0;
  vec3 view = vec3((uv * 2.0 - 1.0 + projInfo.zw) * projInfo.xy * z, -z);
  vec3 world = (cameraWorld * vec4(view, 1.0)).xyz;
  float dist = length(world - cameraPos);
  float t = 1.0;
  if (fogDistance.x > 0.5) { float d = fogDistance.w * dist; t = exp(-d * d); }
  else if (fogDistance.x > -0.5) t = 1.0 - smoothstep(fogDistance.y, fogDistance.z, dist);
  t = mix(1.0, t, fogMaxOpacity);
  if (fogHeight.x > 0.0) {
    float lower = min(world.y, cameraPos.y);
    float a = fogHeight.z * abs(world.y - cameraPos.y);
    float integral = a < 0.001 ? 1.0 - 0.5 * a : (1.0 - exp(-a)) / a;
    float density = fogHeight.x * exp(clamp(-fogHeight.z * (lower - fogHeight.y), -20.0, 20.0));
    t *= exp(-min(20.0, density * dist * integral));
  }
  return clamp(t, 0.0, 1.0);
}
void main() {
  float z = texture2D(tFullLinear, vUv).x;
  if (z > 50000.0) { if (debug > 0.5) gl_FragColor = vec4(1.0); else discard; return; }
  vec2 pos = vUv * lowResolution - 0.5;
  vec2 base = floor(pos), f = pos - base;
  vec2 total = vec2(0.0); float weight = 0.0;
  for (int y = 0; y <= 1; y++) for (int x = 0; x <= 1; x++) {
    vec2 uv = (base + vec2(float(x), float(y)) + 0.5) / lowResolution;
    float bilinear = (x == 0 ? 1.0 - f.x : f.x) * (y == 0 ? 1.0 - f.y : f.y);
    float lz = texture2D(tLinear, uv).x;
    float w = (bilinear + 1e-3) / (1e-3 + abs(lz - z) / (0.02 * z + 0.01));
    total += texture2D(tAO, uv).rg * w;
    weight += w;
  }
  vec2 v = weight > 0.0 ? total / weight : vec2(1.0);
  float ao = pow(clamp(v.x, 0.0, 1.0), power);
  float keep = (1.0 - smoothstep(fadeStart, fadeEnd, z)) * fogTransmission(vUv, z);
  float shade = (1.0 - intensity * keep * (1.0 - ao)) * (1.0 - contactIntensity * keep * (1.0 - v.y));
  gl_FragColor = vec4(vec3(shade), 1.0);
}`;

// HDR Selective Bloom: Karis-average firefly-safe & NaN-safe soft-knee prefilter.
const BLOOM_PREFILTER_FRAG = `
varying vec2 vUv;
uniform sampler2D tColor;
uniform vec2 texelSize;
uniform float threshold, knee;
vec3 softThreshold(vec3 c) {
  if (!(c.r >= 0.0 && c.g >= 0.0 && c.b >= 0.0)) return vec3(0.0);
  c = min(c, vec3(10.0));
  float br = max(c.r, max(c.g, c.b));
  float rq = clamp(br - threshold + knee, 0.0, 2.0 * knee);
  rq = (rq * rq) / max(4.0 * knee, 1e-5);
  return c * (max(rq, br - threshold) / max(br, 1e-4));
}
void main() {
  vec2 d = texelSize * 0.5;
  vec3 c0 = softThreshold(texture2D(tColor, vUv + vec2(-d.x, -d.y)).rgb);
  vec3 c1 = softThreshold(texture2D(tColor, vUv + vec2( d.x, -d.y)).rgb);
  vec3 c2 = softThreshold(texture2D(tColor, vUv + vec2(-d.x,  d.y)).rgb);
  vec3 c3 = softThreshold(texture2D(tColor, vUv + vec2( d.x,  d.y)).rgb);
  float w0 = 1.0 / (1.0 + max(c0.r, max(c0.g, c0.b)));
  float w1 = 1.0 / (1.0 + max(c1.r, max(c1.g, c1.b)));
  float w2 = 1.0 / (1.0 + max(c2.r, max(c2.g, c2.b)));
  float w3 = 1.0 / (1.0 + max(c3.r, max(c3.g, c3.b)));
  vec3 col = (c0 * w0 + c1 * w1 + c2 * w2 + c3 * w3) / max(w0 + w1 + w2 + w3, 1e-4);
  gl_FragColor = vec4(col, 1.0);
}`;

// Dual-Kawase 5-tap downsample.
const KAWASE_DOWN_FRAG = `
varying vec2 vUv;
uniform sampler2D tInput;
uniform vec2 texelSize;
void main() {
  vec2 hp = texelSize;
  vec3 sum = texture2D(tInput, vUv).rgb * 4.0;
  sum += texture2D(tInput, vUv - hp).rgb;
  sum += texture2D(tInput, vUv + hp).rgb;
  sum += texture2D(tInput, vUv + vec2(hp.x, -hp.y)).rgb;
  sum += texture2D(tInput, vUv - vec2(hp.x, -hp.y)).rgb;
  gl_FragColor = vec4(sum / 8.0, 1.0);
}`;

// Dual-Kawase 9-tap tent upsample + accumulate into higher mip.
const KAWASE_UP_FRAG = `
varying vec2 vUv;
uniform sampler2D tLow;
uniform sampler2D tHigh;
uniform vec2 texelSize;
uniform float scatter;
void main() {
  vec2 o = texelSize * 1.15;
  vec3 s = texture2D(tLow, vUv).rgb * 4.0;
  s += (texture2D(tLow, vUv + vec2(-o.x, 0.0)).rgb + texture2D(tLow, vUv + vec2(o.x, 0.0)).rgb
      + texture2D(tLow, vUv + vec2(0.0, -o.y)).rgb + texture2D(tLow, vUv + vec2(0.0, o.y)).rgb) * 2.0;
  s += texture2D(tLow, vUv + vec2(-o.x, -o.y)).rgb + texture2D(tLow, vUv + vec2(o.x, -o.y)).rgb
     + texture2D(tLow, vUv + vec2(-o.x,  o.y)).rgb + texture2D(tLow, vUv + vec2(o.x,  o.y)).rgb;
  vec3 low = s / 16.0;
  vec3 high = texture2D(tHigh, vUv).rgb;
  gl_FragColor = vec4(mix(high, high + low, scatter), 1.0);
}`;

// Separable 5-tap blur for planar reflection roughness (NaN/Inf safe, linear HDR).
const PLANAR_BLUR_FRAG = `
varying vec2 vUv;
uniform sampler2D tInput;
uniform vec2 direction;
vec3 safeHdr(vec3 c) {
  return (c.r >= 0.0 && c.g >= 0.0 && c.b >= 0.0) ? min(c, vec3(32.0)) : vec3(0.0);
}
void main() {
  vec3 sum = safeHdr(texture2D(tInput, vUv).rgb) * 0.227027;
  sum += (safeHdr(texture2D(tInput, vUv + direction * 1.384615).rgb) + safeHdr(texture2D(tInput, vUv - direction * 1.384615).rgb)) * 0.316216;
  sum += (safeHdr(texture2D(tInput, vUv + direction * 3.230769).rgb) + safeHdr(texture2D(tInput, vUv - direction * 3.230769).rgb)) * 0.070270;
  gl_FragColor = vec4(sum, 1.0);
}`;

// Final Linear HDR -> Display Composite: additive HDR bloom + renderer-matched tone mapping
// (exact Three.js r170 ACESFilmic / AgX / Linear for strict PC/mobile color parity) + bounded OKLab color grading + sRGB.
const FINAL_FRAG = `
varying vec2 vUv;
uniform sampler2D tColor;
uniform sampler2D tFullLinear;
uniform sampler2D tBloom;
uniform sampler2D tVol;
uniform float bloomStrength;
uniform float volEnabled;
uniform float exposure;
uniform float toneMappingMode;
uniform float toneMapSky;
uniform float encodeSrgb;
uniform float clearBgDepthThreshold;
uniform float gradeEnabled;
uniform float gradeLShift;
uniform float gradeContrast;
uniform float gradeSaturation;
uniform float gradeShadowLift;
uniform vec2 gradeTintWarmth;
uniform float nprDepthIsRaw;
uniform float nprCamNear;
uniform float nprCamFar;
uniform float nprOrtho;
uniform vec4 nprProjInfo;
uniform vec2 nprTexel;
uniform float nprOutlineEnabled;
uniform vec3 nprOutlineColor;
uniform float nprOutlineThickness;
uniform float nprDepthThreshold;
uniform float nprNormalThreshold;
uniform float nprOutlineOpacity;
uniform vec2 nprOutlineFade;
uniform float nprPaperEnabled;
uniform float nprPaperStrength;
uniform float nprPaperScale;
uniform float nprPaperWarmTint;
uniform float nprVigEnabled;
uniform float nprVigStrength;
uniform float nprVigSoftness;
uniform vec3 nprVigColor;

vec3 rrtAndOdtFit(vec3 v) {
  vec3 a = v * (v + 0.0245786) - 0.000090537;
  vec3 b = v * (0.983729 * v + 0.4329510) + 0.238081;
  return a / b;
}
vec3 acesFilmicToneMapping(vec3 color) {
  const mat3 ACESInputMat = mat3(
    vec3(0.59719, 0.07600, 0.02840),
    vec3(0.35458, 0.90834, 0.13383),
    vec3(0.04823, 0.01566, 0.83777)
  );
  const mat3 ACESOutputMat = mat3(
    vec3( 1.60475, -0.10208, -0.00327),
    vec3(-0.53108,  1.10813, -0.07276),
    vec3(-0.07367, -0.00605,  1.07602)
  );
  color *= exposure / 0.6;
  color = ACESInputMat * color;
  color = rrtAndOdtFit(color);
  color = ACESOutputMat * color;
  return clamp(color, 0.0, 1.0);
}

const mat3 LINEAR_SRGB_TO_LINEAR_REC2020 = mat3(
  vec3(0.6274, 0.0691, 0.0164),
  vec3(0.3293, 0.9195, 0.0880),
  vec3(0.0433, 0.0113, 0.8956)
);
const mat3 LINEAR_REC2020_TO_LINEAR_SRGB = mat3(
  vec3( 1.6605, -0.1246, -0.0182),
  vec3(-0.5876,  1.1329, -0.1006),
  vec3(-0.0728, -0.0083,  1.1187)
);
vec3 agxDefaultContrastApprox(vec3 x) {
  vec3 x2 = x * x;
  vec3 x4 = x2 * x2;
  return + 15.5 * x4 * x2 - 40.14 * x4 * x + 31.96 * x4 - 6.868 * x2 * x + 0.4298 * x2 + 0.1191 * x - 0.00232;
}
vec3 agxToneMapping(vec3 color) {
  const mat3 AgXInsetMatrix = mat3(
    vec3(0.856627153315983,  0.137318972929847,  0.11189821299995),
    vec3(0.0951212405381588, 0.761241990602591,  0.0767994186031903),
    vec3(0.0482516061458583, 0.101439036467562,  0.811302368396859)
  );
  const mat3 AgXOutsetMatrix = mat3(
    vec3( 1.1271005818144368,  -0.1413297634984383,  -0.14132976349843826),
    vec3(-0.11060664309660323,  1.157823702216272,   -0.11060664309660294),
    vec3(-0.016493938717834573, -0.016493938717834257, 1.2519364065950405)
  );
  const float AgxMinEv = -12.47393;
  const float AgxMaxEv = 4.026069;
  color *= exposure;
  color = LINEAR_SRGB_TO_LINEAR_REC2020 * color;
  color = AgXInsetMatrix * color;
  color = max(color, vec3(1e-10));
  color = log2(color);
  color = clamp((color - AgxMinEv) / (AgxMaxEv - AgxMinEv), 0.0, 1.0);
  color = agxDefaultContrastApprox(color);
  color = AgXOutsetMatrix * color;
  color = pow(max(vec3(0.0), color), vec3(2.2));
  color = LINEAR_REC2020_TO_LINEAR_SRGB * color;
  return clamp(color, 0.0, 1.0);
}

vec3 linearSrgbToOklab(vec3 c) {
  float l = 0.4122214708 * c.r + 0.5363325363 * c.g + 0.0514459929 * c.b;
  float m = 0.2119034982 * c.r + 0.6806995451 * c.g + 0.1073969566 * c.b;
  float s = 0.0883024619 * c.r + 0.2817188376 * c.g + 0.6299787005 * c.b;
  float l_ = pow(max(l, 0.0), 1.0 / 3.0);
  float m_ = pow(max(m, 0.0), 1.0 / 3.0);
  float s_ = pow(max(s, 0.0), 1.0 / 3.0);
  return vec3(
    0.2104542553 * l_ + 0.7936177850 * m_ - 0.0040720468 * s_,
    1.9779984951 * l_ - 2.4285922050 * m_ + 0.4505937099 * s_,
    0.0259040371 * l_ + 0.7827717662 * m_ - 0.8086757660 * s_
  );
}
vec3 oklabToLinearSrgb(vec3 lab) {
  float l_ = lab.x + 0.3963377774 * lab.y + 0.2158037573 * lab.z;
  float m_ = lab.x - 0.1055613458 * lab.y - 0.0638541728 * lab.z;
  float s_ = lab.x - 0.0894841775 * lab.y - 1.2914855480 * lab.z;
  float l = l_ * l_ * l_;
  float m = m_ * m_ * m_;
  float s = s_ * s_ * s_;
  return vec3(
    +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s
  );
}
vec3 applyOklabColorGrade(vec3 linearMapped) {
  vec3 lab = linearSrgbToOklab(max(linearMapped, vec3(0.0)));
  float L = lab.x;
  float shadowW = 1.0 - smoothstep(0.05, 0.52, L);
  float L1 = clamp((L - 0.52) * gradeContrast + 0.52 + gradeLShift + gradeShadowLift * shadowW, 0.0, 1.0);
  float chromaMask = smoothstep(0.03, 0.16, L1) * (1.0 - smoothstep(0.84, 0.99, L1));
  float satGain = mix(1.0, gradeSaturation, chromaMask);
  float a1 = lab.y * satGain + gradeTintWarmth.x * chromaMask;
  float b1 = lab.z * satGain + gradeTintWarmth.y * chromaMask;
  return clamp(oklabToLinearSrgb(vec3(L1, a1, b1)), 0.0, 1.0);
}

vec3 linearToSrgb(vec3 c) {
  vec3 lo = c * 12.92;
  vec3 hi = pow(max(c, vec3(0.0)), vec3(1.0 / 2.4)) * 1.055 - 0.055;
  return mix(lo, hi, step(vec3(0.0031308), c));
}

float nprHash21(vec2 p) {
  p = fract(p * vec2(234.34, 435.345));
  p += dot(p, p + 34.23);
  return fract(p.x * p.y);
}
float nprVNoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(nprHash21(i), nprHash21(i + vec2(1.0, 0.0)), f.x),
    mix(nprHash21(i + vec2(0.0, 1.0)), nprHash21(i + vec2(1.0, 1.0)), f.x),
    f.y
  );
}
float sampleNprLinearZ(vec2 uv) {
  float raw = texture2D(tFullLinear, clamp(uv, vec2(0.001), vec2(0.999))).x;
  if (nprDepthIsRaw < 0.5) return raw;
  if (raw >= 0.99999) return 60000.0;
  if (nprOrtho > 0.5) return nprCamNear + raw * (nprCamFar - nprCamNear);
  return (nprCamNear * nprCamFar) / max(1e-4, nprCamFar - raw * (nprCamFar - nprCamNear));
}
vec3 nprViewPos(vec2 uv, float z) {
  vec2 ndc = uv * 2.0 - 1.0;
  vec2 xy = nprOrtho > 0.5
    ? (ndc - nprProjInfo.zw) * nprProjInfo.xy
    : (ndc + nprProjInfo.zw) * nprProjInfo.xy * z;
  return vec3(xy, -z);
}
vec3 applyNprFinish(vec3 col, vec2 uv) {
  if (nprOutlineEnabled > 0.5) {
    vec2 o = nprTexel * clamp(nprOutlineThickness, 0.5, 2.5);
    float zC = sampleNprLinearZ(uv);
    float zL = sampleNprLinearZ(uv + vec2(-o.x, 0.0));
    float zR = sampleNprLinearZ(uv + vec2( o.x, 0.0));
    float zD = sampleNprLinearZ(uv + vec2(0.0, -o.y));
    float zU = sampleNprLinearZ(uv + vec2(0.0,  o.y));
    float zMin = min(zC, min(min(zL, zR), min(zD, zU)));
    float skyFade = step(zMin, 49000.0);
    float distFade = 1.0 - smoothstep(nprOutlineFade.x, max(nprOutlineFade.x + 1.0, nprOutlineFade.y), zMin);
    float dEdge = (abs(zL - zR) + abs(zD - zU)) / max(zMin * 0.34, 0.34);
    float dLine = smoothstep(nprDepthThreshold * 0.75, nprDepthThreshold * 1.45, dEdge);
    float nLine = 0.0;
    if (skyFade > 0.5 && dEdge < nprDepthThreshold * 1.6) {
      vec3 pC = nprViewPos(uv, zC);
      vec3 pL = nprViewPos(uv + vec2(-o.x, 0.0), zL);
      vec3 pR = nprViewPos(uv + vec2( o.x, 0.0), zR);
      vec3 pD = nprViewPos(uv + vec2(0.0, -o.y), zD);
      vec3 pU = nprViewPos(uv + vec2(0.0,  o.y), zU);
      vec3 dxL = pC - pL;
      vec3 dxR = pR - pC;
      vec3 dyD = pC - pD;
      vec3 dyU = pU - pC;
      float bendX = length(normalize(dxR + vec3(1e-6)) - normalize(dxL + vec3(1e-6)));
      float bendY = length(normalize(dyU + vec3(1e-6)) - normalize(dyD + vec3(1e-6)));
      nLine = smoothstep(nprNormalThreshold * 0.85, nprNormalThreshold * 1.55, max(bendX, bendY)) * 0.85;
    }
    float wobble = 0.88 + 0.24 * nprVNoise(gl_FragCoord.xy * 0.085);
    float edge = clamp(max(dLine, nLine) * distFade * skyFade * wobble, 0.0, 1.0);
    vec3 inkCol = encodeSrgb > 0.5 ? linearToSrgb(nprOutlineColor) : nprOutlineColor;
    col = mix(col, inkCol, edge * clamp(nprOutlineOpacity, 0.0, 1.0));
  }
  if (nprPaperEnabled > 0.5) {
    vec2 px = gl_FragCoord.xy / max(0.35, nprPaperScale);
    float g1 = nprVNoise(px * 0.52);
    float g2 = nprVNoise(px * vec2(0.14, 0.42) + 17.3);
    float g3 = nprVNoise(px * vec2(0.38, 0.12) + 41.7);
    float tooth = (g1 * 0.52 + g2 * 0.24 + g3 * 0.24) - 0.5;
    float lum = dot(col, vec3(0.2126, 0.7152, 0.0722));
    float weight = 0.35 + 1.35 * lum * (1.0 - lum);
    vec3 grainRgb = vec3(tooth) + vec3(nprPaperWarmTint, nprPaperWarmTint * 0.35, -nprPaperWarmTint * 0.65) * (0.5 + tooth);
    col = clamp(col + grainRgb * nprPaperStrength * weight, 0.0, 1.0);
  }
  if (nprVigEnabled > 0.5) {
    vec2 p = (uv - 0.5) * vec2(1.15, 1.0);
    float r = length(p);
    float vig = smoothstep(0.88 - nprVigSoftness * 0.5, 0.95, r);
    vec3 vigCol = encodeSrgb > 0.5 ? linearToSrgb(nprVigColor) : nprVigColor;
    col = mix(col, vigCol, vig * clamp(nprVigStrength, 0.0, 0.65));
  }
  return col;
}

void main() {
  vec3 rawHdr = texture2D(tColor, vUv).rgb;
  vec3 hdr = (rawHdr.r >= 0.0 && rawHdr.g >= 0.0 && rawHdr.b >= 0.0) ? min(rawHdr, vec3(64.0)) : vec3(0.0);
  if (volEnabled > 0.5) {
    vec4 vol = texture2D(tVol, vUv);
    hdr = hdr * clamp(vol.a, 0.0, 1.0) + max(vol.rgb, vec3(0.0));
  }
  if (bloomStrength > 0.001) {
    hdr += texture2D(tBloom, vUv).rgb * bloomStrength;
  }
  float z = texture2D(tFullLinear, vUv).x;
  bool isClearBg = z >= clearBgDepthThreshold && toneMapSky < 0.5;
  vec3 mapped;
  if (isClearBg || toneMappingMode < 0.5) {
    mapped = clamp(hdr, 0.0, 1.0);
  } else if (toneMappingMode < 1.5) {
    mapped = acesFilmicToneMapping(hdr);
  } else if (toneMappingMode < 2.5) {
    mapped = agxToneMapping(hdr);
  } else {
    mapped = clamp(hdr * exposure, 0.0, 1.0);
  }
  if (gradeEnabled > 0.5) {
    mapped = applyOklabColorGrade(mapped);
  }
  vec3 outCol = encodeSrgb > 0.5 ? linearToSrgb(mapped) : mapped;
  outCol = applyNprFinish(outCol, vUv);
  gl_FragColor = vec4(clamp(outCol, 0.0, 1.0), 1.0);
}`;

// FXAA 3.11 Quality (PC High preset: crisp textures, smooth edges, ~0.25 ms at 720p).
const FXAA_FRAG = `
varying vec2 vUv;
uniform sampler2D tInput;
uniform vec2 texelSize;
float fxaaLuma(vec3 c) { return dot(c, vec3(0.299, 0.587, 0.114)); }
void main() {
  vec3 rgbM = texture2D(tInput, vUv).rgb;
  float lumaM = fxaaLuma(rgbM);
  float lumaN = fxaaLuma(texture2D(tInput, vUv + vec2(0.0, -texelSize.y)).rgb);
  float lumaS = fxaaLuma(texture2D(tInput, vUv + vec2(0.0,  texelSize.y)).rgb);
  float lumaW = fxaaLuma(texture2D(tInput, vUv + vec2(-texelSize.x, 0.0)).rgb);
  float lumaE = fxaaLuma(texture2D(tInput, vUv + vec2( texelSize.x, 0.0)).rgb);
  float lumaMin = min(lumaM, min(min(lumaN, lumaS), min(lumaW, lumaE)));
  float lumaMax = max(lumaM, max(max(lumaN, lumaS), max(lumaW, lumaE)));
  float lumaRange = lumaMax - lumaMin;
  if (lumaRange < max(0.0312, lumaMax * 0.125)) {
    gl_FragColor = vec4(rgbM, 1.0);
    return;
  }
  float lumaNW = fxaaLuma(texture2D(tInput, vUv + vec2(-texelSize.x, -texelSize.y)).rgb);
  float lumaNE = fxaaLuma(texture2D(tInput, vUv + vec2( texelSize.x, -texelSize.y)).rgb);
  float lumaSW = fxaaLuma(texture2D(tInput, vUv + vec2(-texelSize.x,  texelSize.y)).rgb);
  float lumaSE = fxaaLuma(texture2D(tInput, vUv + vec2( texelSize.x,  texelSize.y)).rgb);
  float lumaNS = lumaN + lumaS;
  float lumaWE = lumaW + lumaE;
  float subpixRcpRange = 1.0 / lumaRange;
  float subpixNSWE = lumaNS + lumaWE;
  float edgeHorz1 = (-2.0 * lumaM) + lumaNS;
  float edgeVert1 = (-2.0 * lumaM) + lumaWE;
  float lumaNESE = lumaNE + lumaSE;
  float lumaNWNE = lumaNW + lumaNE;
  float edgeHorz2 = (-2.0 * lumaE) + lumaNESE;
  float edgeVert2 = (-2.0 * lumaN) + lumaNWNE;
  float lumaNWSW = lumaNW + lumaSW;
  float lumaSWSE = lumaSW + lumaSE;
  float edgeHorz4 = (abs(edgeHorz1) * 2.0) + abs(edgeHorz2);
  float edgeVert4 = (abs(edgeVert1) * 2.0) + abs(edgeVert2);
  float edgeHorz3 = (-2.0 * lumaW) + lumaNWSW;
  float edgeVert3 = (-2.0 * lumaS) + lumaSWSE;
  float edgeHorz = abs(edgeHorz3) + edgeHorz4;
  float edgeVert = abs(edgeVert3) + edgeVert4;
  bool isHorz = edgeHorz >= edgeVert;
  float luma1 = isHorz ? lumaN : lumaW;
  float luma2 = isHorz ? lumaS : lumaE;
  float gradient1 = luma1 - lumaM;
  float gradient2 = luma2 - lumaM;
  bool is1Steepest = abs(gradient1) >= abs(gradient2);
  float gradientScaled = 0.25 * max(abs(gradient1), abs(gradient2));
  float stepLen = isHorz ? texelSize.y : texelSize.x;
  float lumaLocalAvg = is1Steepest ? 0.5 * (luma1 + lumaM) : 0.5 * (luma2 + lumaM);
  if (is1Steepest) stepLen = -stepLen;
  vec2 currentUv = vUv;
  if (isHorz) currentUv.y += stepLen * 0.5;
  else        currentUv.x += stepLen * 0.5;
  vec2 offset = isHorz ? vec2(texelSize.x, 0.0) : vec2(0.0, texelSize.y);
  vec2 uv1 = currentUv - offset;
  vec2 uv2 = currentUv + offset;
  float lumaEnd1 = fxaaLuma(texture2D(tInput, uv1).rgb) - lumaLocalAvg;
  float lumaEnd2 = fxaaLuma(texture2D(tInput, uv2).rgb) - lumaLocalAvg;
  bool reached1 = abs(lumaEnd1) >= gradientScaled;
  bool reached2 = abs(lumaEnd2) >= gradientScaled;
  bool reachedBoth = reached1 && reached2;
  if (!reached1) uv1 -= offset;
  if (!reached2) uv2 += offset;
  if (!reachedBoth) {
    for (int i = 0; i < 6; i++) {
      float mul = (i == 0) ? 1.5 : (i < 3 ? 2.0 : (i < 5 ? 4.0 : 8.0));
      if (!reached1) lumaEnd1 = fxaaLuma(texture2D(tInput, uv1).rgb) - lumaLocalAvg;
      if (!reached2) lumaEnd2 = fxaaLuma(texture2D(tInput, uv2).rgb) - lumaLocalAvg;
      reached1 = abs(lumaEnd1) >= gradientScaled;
      reached2 = abs(lumaEnd2) >= gradientScaled;
      reachedBoth = reached1 && reached2;
      if (!reached1) uv1 -= offset * mul;
      if (!reached2) uv2 += offset * mul;
      if (reachedBoth) break;
    }
  }
  float dist1 = isHorz ? (vUv.x - uv1.x) : (vUv.y - uv1.y);
  float dist2 = isHorz ? (uv2.x - vUv.x) : (uv2.y - vUv.y);
  bool isDir1 = dist1 < dist2;
  float distFinal = min(dist1, dist2);
  float edgeThickness = dist1 + dist2;
  float pixelOffset = -distFinal / max(edgeThickness, 1e-5) + 0.5;
  bool isLumaCenterSmaller = lumaM < lumaLocalAvg;
  bool correctVar = ((isDir1 ? lumaEnd1 : lumaEnd2) < 0.0) != isLumaCenterSmaller;
  float finalOffset = correctVar ? pixelOffset : 0.0;
  float lumaAvg = (1.0 / 12.0) * (2.0 * subpixNSWE + lumaNWSW + lumaNESE);
  float subpix1 = clamp(abs(lumaAvg - lumaM) * subpixRcpRange, 0.0, 1.0);
  float subpix2 = (-2.0 * subpix1 + 3.0) * subpix1 * subpix1;
  finalOffset = max(finalOffset, subpix2 * subpix2 * 0.75);
  vec2 finalUv = vUv;
  if (isHorz) finalUv.y += finalOffset * stepLen;
  else        finalUv.x += finalOffset * stepLen;
  gl_FragColor = vec4(texture2D(tInput, finalUv).rgb, 1.0);
}`;

// Quarter-res volumetric fog & shadow-map light shafts (DirectionalLight / SpotLight).
// Reuses the main shadow map + Henyey-Greenstein phase + drifting tileable mist wisps;
// emphasizes shadow-carved sunlight shafts while letting atmosphere.js own base distance extinction.
const VOL_FOG_FRAG = `
varying vec2 vUv;
${VIEW_GLSL}
uniform sampler2D tShadowMap;
uniform sampler2D tNoise;
uniform mat4 cameraWorld;
uniform mat4 shadowMatrix;
uniform float hasShadowMap;
uniform float shadowBias;
uniform vec3 cameraPos;
uniform vec3 lightDir;
uniform vec4 spotCone;
uniform vec3 sunColor;
uniform vec3 ambientColor;
uniform float strength;
uniform float density;
uniform float anisotropy;
uniform float maxDist;
uniform float heightBase;
uniform float heightFalloff;
uniform float noiseAmount;
uniform float time;
uniform float frame;
uniform int steps;

float volIgn(vec2 p) {
  return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715))));
}

float unpackRGBAToDepth(const in vec4 v) {
  const vec4 bitShift = vec4(1.0 / (256.0 * 256.0 * 256.0), 1.0 / (256.0 * 256.0), 1.0 / 256.0, 1.0);
  return dot(v, bitShift);
}

float hgPhase(float cosTheta, float g) {
  float g2 = g * g;
  float denom = max(1.0 + g2 - 2.0 * g * cosTheta, 0.02);
  return (1.0 - g2) / (4.0 * 3.14159265 * pow(denom, 1.5));
}

float sampleShadowVis(vec3 wp) {
  if (hasShadowMap < 0.5) return 1.0;
  vec4 sc = shadowMatrix * vec4(wp, 1.0);
  if (sc.w <= 1e-5) return 1.0;
  vec3 c = sc.xyz / sc.w;
  float edge = min(min(c.x, 1.0 - c.x), min(c.y, 1.0 - c.y));
  if (edge <= 0.0 || c.z < 0.0 || c.z > 1.0) return 0.72;
  float mapDepth = unpackRGBAToDepth(texture2D(tShadowMap, c.xy));
  float lit = step(c.z + shadowBias, mapDepth);
  return mix(0.72, lit, smoothstep(0.0, 0.04, edge));
}

void main() {
  float z = linearAt(vUv);
  vec3 rayOrigin;
  vec3 worldDir;
  float cosView = 1.0;
  if (orthographic > 0.5) {
    vec3 vo = viewAt(vUv, 0.0);
    rayOrigin = (cameraWorld * vec4(vo, 1.0)).xyz;
    worldDir = normalize((cameraWorld * vec4(0.0, 0.0, -1.0, 0.0)).xyz);
  } else {
    vec3 viewRay = normalize(viewAt(vUv, 1.0));
    cosView = max(0.05, -viewRay.z);
    rayOrigin = cameraPos;
    worldDir = normalize((cameraWorld * vec4(viewRay, 0.0)).xyz);
  }
  float sceneDist = z > 40000.0 ? maxDist : min(z / cosView, maxDist);
  if (sceneDist <= 0.25) {
    gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }

  float jitter = fract(volIgn(gl_FragCoord.xy) + frame * 0.61803399);
  float isSpot = spotCone.w > -1.0 ? 1.0 : 0.0;
  float cosSun = isSpot > 0.5 ? 0.5 : dot(worldDir, lightDir);
  float phase = mix(0.28, hgPhase(cosSun, clamp(anisotropy, -0.5, 0.90)) * 2.2, 0.78);

  vec3 accum = vec3(0.0);
  float trans = 1.0;
  float invSteps = 1.0 / float(steps);
  float prevT = 0.0;

  for (int i = 0; i < 32; i++) {
    if (i >= steps) break;
    float u1 = (float(i) + 1.0) * invSteps;
    float tEnd = mix(u1, u1 * u1, 0.35) * sceneDist;
    float dt = tEnd - prevT;
    float tSample = prevT + dt * jitter;
    prevT = tEnd;

    vec3 p = rayOrigin + worldDir * tSample;
    float h = max(0.0, p.y - heightBase);
    float hDens = heightFalloff > 1e-4 ? exp(-min(18.0, h * heightFalloff)) : 1.0;
    float d = density * hDens;
    if (noiseAmount > 0.01 && d > 1e-5) {
      vec2 nuv1 = p.xz * 0.016 + vec2(time * 0.012, time * 0.006);
      vec2 nuv2 = p.xz * 0.037 + vec2(-time * 0.008, p.y * 0.045);
      float n1 = texture2D(tNoise, nuv1).r;
      float n2 = texture2D(tNoise, nuv2).g;
      float wisp = mix(1.0, clamp(0.28 + 1.35 * n1 * (0.55 + 0.65 * n2), 0.0, 2.0), noiseAmount);
      d *= wisp;
    }

    float vis = sampleShadowVis(p);
    float spotGain = 1.0;
    float localPhase = phase;
    if (isSpot > 0.5) {
      vec3 toP = p - lightDir;
      float dist = length(toP);
      vec3 dirToP = toP / max(dist, 1e-4);
      spotGain = smoothstep(spotCone.w, min(0.999, spotCone.w + 0.12), dot(dirToP, spotCone.xyz));
      spotGain /= (1.0 + 0.02 * dist * dist);
      localPhase = mix(0.3, hgPhase(dot(worldDir, -dirToP), clamp(anisotropy, -0.5, 0.85)) * 2.0, 0.7);
    }

    float distFade = 1.0 - smoothstep(maxDist * 0.78, maxDist, tSample);
    float segTrans = exp(-min(4.0, d * dt * 0.85));
    vec3 sunScatter = sunColor * (vis * spotGain * localPhase * strength * 1.15);
    vec3 ambScatter = ambientColor * (0.045 * strength);
    accum += trans * (sunScatter + ambScatter) * distFade * (1.0 - segTrans);
    trans *= mix(1.0, segTrans, 0.25);
    if (trans < 0.04) break;
  }

  gl_FragColor = vec4(min(accum, vec3(6.0)), clamp(trans, 0.25, 1.0));
}`;

const VOL_TEMPORAL_FRAG = `
varying vec2 vUv;
${VIEW_GLSL}
uniform sampler2D tCurrent;
uniform sampler2D tHistory;
uniform mat4 cameraWorld;
uniform mat4 prevViewProj;
uniform vec2 resolution;
uniform float blend;
uniform float historyValid;
uniform float maxDist;

void main() {
  vec4 cur = texture2D(tCurrent, vUv);
  if (historyValid < 0.5 || blend >= 0.99) {
    gl_FragColor = cur;
    return;
  }
  float z = linearAt(vUv);
  float repZ = z > 40000.0 ? maxDist : min(z, maxDist);
  vec3 world = (cameraWorld * vec4(viewAt(vUv, repZ), 1.0)).xyz;
  vec4 clip = prevViewProj * vec4(world, 1.0);
  vec2 prevUv = clip.xy / max(clip.w, 1e-4) * 0.5 + 0.5;
  if (clip.w <= 0.0 || prevUv.x < 0.002 || prevUv.x > 0.998 || prevUv.y < 0.002 || prevUv.y > 0.998) {
    gl_FragColor = cur;
    return;
  }
  vec4 hist = texture2D(tHistory, prevUv);
  vec2 px = 1.0 / resolution;
  vec4 lo = cur, hi = cur;
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      vec4 s = texture2D(tCurrent, vUv + vec2(float(x), float(y)) * px);
      lo = min(lo, s);
      hi = max(hi, s);
    }
  }
  vec4 pad = (hi - lo) * 0.35 + vec4(0.015);
  gl_FragColor = mix(clamp(hist, lo - pad, hi + pad), cur, blend);
}`;

const VOL_BLUR_FRAG = `
varying vec2 vUv;
uniform sampler2D tInput;
uniform sampler2D tLinear;
uniform vec2 direction;
void main() {
  float cz = texture2D(tLinear, vUv).x;
  vec4 sum = vec4(0.0);
  float wsum = 0.0;
  for (int i = -2; i <= 2; i++) {
    vec2 uv = vUv + direction * float(i);
    float z = texture2D(tLinear, uv).x;
    float gw = exp(-float(i * i) * 0.32);
    float dz = (cz > 40000.0 && z > 40000.0) ? 0.0 : abs(z - cz) / (0.08 * min(cz, 500.0) + 0.25);
    float w = gw / (1.0 + dz * dz * 4.0);
    sum += texture2D(tInput, uv) * w;
    wsum += w;
  }
  gl_FragColor = wsum > 1e-5 ? sum / wsum : texture2D(tInput, vUv);
}`;

const VOL_COMPOSITE_FRAG = `
varying vec2 vUv;
uniform sampler2D tVol;
uniform sampler2D tLinear;
uniform sampler2D tFullLinear;
uniform vec2 lowResolution;
void main() {
  float z = texture2D(tFullLinear, vUv).x;
  vec2 pos = vUv * lowResolution - 0.5;
  vec2 base = floor(pos), f = pos - base;
  vec4 sum = vec4(0.0);
  float wsum = 0.0;
  for (int y = 0; y <= 1; y++) {
    for (int x = 0; x <= 1; x++) {
      vec2 uv = (base + vec2(float(x), float(y)) + 0.5) / lowResolution;
      float bi = (x == 0 ? 1.0 - f.x : f.x) * (y == 0 ? 1.0 - f.y : f.y);
      float lz = texture2D(tLinear, uv).x;
      float dz = (z > 40000.0 && lz > 40000.0) ? 0.0 : abs(lz - z) / (0.06 * min(z, 500.0) + 0.2);
      float w = (bi + 1e-3) / (1e-3 + dz);
      sum += texture2D(tVol, uv) * w;
      wsum += w;
    }
  }
  vec4 vol = wsum > 1e-5 ? sum / wsum : vec4(0.0, 0.0, 0.0, 1.0);
  gl_FragColor = vec4(max(vol.rgb, vec3(0.0)), clamp(vol.a, 0.0, 1.0));
}`;

const VOLUMETRIC_DEFAULTS = {
  enabled: false,
  strength: 0.75,
  density: 0.018,
  anisotropy: 0.7,
  maxDistance: 140,
  heightBase: null,
  heightFalloff: null,
  noise: 0.4,
  steps: 12,
  color: null,
};

function normalizeVolumetricOverride(patch, base = null) {
  if (patch === undefined) return base;
  if (patch === null) return null;
  if (typeof patch === "boolean") {
    return { ...(base ?? VOLUMETRIC_DEFAULTS), enabled: patch };
  }
  if (typeof patch !== "object") return base;
  const prev = base ?? VOLUMETRIC_DEFAULTS;
  const clampNum = (raw, fallback, lo, hi) =>
    typeof raw === "number" && Number.isFinite(raw)
      ? Math.max(lo, Math.min(hi, raw))
      : fallback;
  const heightBase =
    patch.heightBase === null
      ? null
      : typeof patch.heightBase === "number" &&
          Number.isFinite(patch.heightBase)
        ? patch.heightBase
        : prev.heightBase;
  const heightFalloff =
    patch.heightFalloff === null
      ? null
      : typeof patch.heightFalloff === "number" &&
          Number.isFinite(patch.heightFalloff)
        ? Math.max(0, patch.heightFalloff)
        : prev.heightFalloff;
  let color = prev.color;
  if (patch.color === null) color = null;
  else if (
    (typeof patch.color === "number" && Number.isFinite(patch.color)) ||
    typeof patch.color === "string" ||
    patch.color?.isColor
  ) {
    color = patch.color?.isColor
      ? "#" + patch.color.getHexString()
      : patch.color;
  }
  return {
    enabled: typeof patch.enabled === "boolean" ? patch.enabled : prev.enabled,
    strength: clampNum(patch.strength, prev.strength, 0, 4),
    density: clampNum(patch.density, prev.density, 0, 1),
    anisotropy: clampNum(patch.anisotropy, prev.anisotropy, -0.5, 0.95),
    maxDistance: clampNum(patch.maxDistance, prev.maxDistance, 1, 2000),
    heightBase,
    heightFalloff,
    noise: clampNum(patch.noise, prev.noise, 0, 1),
    steps: Math.round(clampNum(patch.steps, prev.steps, 4, 32)),
    color,
  };
}

// Seamless 128x128 tileable 2-layer mist noise (lazy-created on first volumetric use, ~1ms CPU).
function createVolumetricNoiseTexture() {
  const S = 128;
  const data = new Uint8Array(S * S * 4);
  const hash2 = (x, y, seed) => {
    let n =
      Math.imul(x, 374761393) +
      Math.imul(y, 668265263) +
      Math.imul(seed, 1442695041);
    n = (n ^ (n >>> 13)) >>> 0;
    n = Math.imul(n, 1274126177) >>> 0;
    return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
  };
  const valNoise = (u, v, period, seed) => {
    const x = u * period;
    const y = v * period;
    const ix = Math.floor(x);
    const iy = Math.floor(y);
    const fx = x - ix;
    const fy = y - iy;
    const sx = fx * fx * (3 - 2 * fx);
    const sy = fy * fy * (3 - 2 * fy);
    const x0 = ((ix % period) + period) % period;
    const y0 = ((iy % period) + period) % period;
    const x1 = (x0 + 1) % period;
    const y1 = (y0 + 1) % period;
    const a = hash2(x0, y0, seed);
    const b = hash2(x1, y0, seed);
    const c = hash2(x0, y1, seed);
    const d = hash2(x1, y1, seed);
    return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
  };
  for (let y = 0; y < S; y++) {
    const v = y / S;
    for (let x = 0; x < S; x++) {
      const u = x / S;
      const n1 =
        valNoise(u, v, 4, 11) * 0.52 +
        valNoise(u, v, 8, 23) * 0.28 +
        valNoise(u, v, 16, 37) * 0.14 +
        valNoise(u, v, 32, 53) * 0.06;
      const n2 =
        valNoise(u, v, 8, 71) * 0.55 +
        valNoise(u, v, 16, 89) * 0.3 +
        valNoise(u, v, 32, 107) * 0.15;
      const idx = (y * S + x) * 4;
      data[idx] = Math.round(Math.min(1, Math.max(0, n1)) * 255);
      data[idx + 1] = Math.round(Math.min(1, Math.max(0, n2)) * 255);
      data[idx + 2] = 255;
      data[idx + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, S, S, THREE.RGBAFormat);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return tex;
}

const FOLIAGE_STENCIL = 1;
const BLOOM_LEVELS = 3;

const AO_LEVELS = {
  high: { intensity: 0.72, power: 1.45, radius: 1.15, foliageIntensity: 0.54 },
  medium: { intensity: 0.55, power: 1.2, radius: 1.4, foliageIntensity: 0.42 },
  low: { intensity: 0.28, power: 1.05, radius: 1.2, foliageIntensity: 0.08 },
};
const PROFILE_LEVEL = { default: "high", toon: "medium", flat: "low" };

function pass(fragmentShader, uniforms, extra = {}) {
  return new THREE.ShaderMaterial({
    vertexShader: FULLSCREEN_VERT,
    fragmentShader,
    uniforms,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
    ...extra,
  });
}

const COLOR_GRADE_BOUNDS = {
  lShift: [-0.08, 0.1],
  contrast: [0.88, 1.28],
  saturation: [0.85, 1.32],
  shadowLift: [-0.045, 0.06],
  warmth: [-0.02, 0.02],
  tint: [-0.015, 0.015],
};
const COLOR_GRADE_DEFAULTS = {
  lShift: 0,
  contrast: 1,
  saturation: 1,
  shadowLift: 0,
  warmth: 0,
  tint: 0,
};

function normalizeColorGrade(patch, base = COLOR_GRADE_DEFAULTS) {
  if (patch === null) return { ...COLOR_GRADE_DEFAULTS };
  const input = patch && typeof patch === "object" ? patch : {};
  const next = {};
  for (const key of Object.keys(COLOR_GRADE_BOUNDS)) {
    const [lo, hi] = COLOR_GRADE_BOUNDS[key];
    const fallback =
      typeof base[key] === "number" && Number.isFinite(base[key])
        ? base[key]
        : COLOR_GRADE_DEFAULTS[key];
    const raw = input[key];
    const value =
      typeof raw === "number" && Number.isFinite(raw) ? raw : fallback;
    next[key] = Math.max(lo, Math.min(hi, value));
  }
  return next;
}

function isColorGradeActive(grade) {
  return (
    Math.abs(grade.lShift) > 1e-4 ||
    Math.abs(grade.contrast - 1) > 1e-4 ||
    Math.abs(grade.saturation - 1) > 1e-4 ||
    Math.abs(grade.shadowLift) > 1e-4 ||
    Math.abs(grade.warmth) > 1e-4 ||
    Math.abs(grade.tint) > 1e-4
  );
}

const NPR_DEFAULTS = {
  outline: {
    enabled: false,
    color: 0x221d1a,
    thickness: 1.0,
    depthThreshold: 0.25,
    normalThreshold: 0.65,
    opacity: 0.85,
    distanceFade: [18, 52],
  },
  paperGrain: {
    enabled: false,
    strength: 0.1,
    scale: 1.4,
    warmTint: 0,
  },
  vignette: {
    enabled: false,
    strength: 0.2,
    softness: 0.55,
    color: 0x0a0d14,
  },
};

function clampFinite(value, lo, hi, fallback) {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(lo, Math.min(hi, value))
    : fallback;
}

function normalizeColorHex(value, fallback) {
  if (typeof value === "number" && Number.isFinite(value)) return value >>> 0;
  if (typeof value === "string" || value?.isColor) {
    try {
      return new THREE.Color(value).getHex();
    } catch {
      return fallback;
    }
  }
  return fallback;
}

function normalizeNpr(patch, base = NPR_DEFAULTS) {
  if (patch === null) {
    return {
      outline: {
        ...NPR_DEFAULTS.outline,
        distanceFade: [...NPR_DEFAULTS.outline.distanceFade],
      },
      paperGrain: { ...NPR_DEFAULTS.paperGrain },
      vignette: { ...NPR_DEFAULTS.vignette },
    };
  }
  const src = patch && typeof patch === "object" ? patch : {};
  const bOut = base?.outline ?? NPR_DEFAULTS.outline;
  const bPap = base?.paperGrain ?? NPR_DEFAULTS.paperGrain;
  const bVig = base?.vignette ?? NPR_DEFAULTS.vignette;
  const inOut =
    src.outline === null ? NPR_DEFAULTS.outline : (src.outline ?? {});
  const inPap =
    src.paperGrain === null ? NPR_DEFAULTS.paperGrain : (src.paperGrain ?? {});
  const inVig =
    src.vignette === null ? NPR_DEFAULTS.vignette : (src.vignette ?? {});
  const fadeRaw = Array.isArray(inOut.distanceFade)
    ? inOut.distanceFade
    : bOut.distanceFade;
  const fadeStart = clampFinite(fadeRaw?.[0], 2, 400, 18);
  const fadeEnd = Math.max(
    fadeStart + 2,
    clampFinite(fadeRaw?.[1], 4, 800, 52),
  );
  return {
    outline: {
      enabled:
        typeof inOut.enabled === "boolean" ? inOut.enabled : bOut.enabled,
      color: normalizeColorHex(inOut.color, bOut.color),
      thickness: clampFinite(inOut.thickness, 0.5, 2.5, bOut.thickness),
      depthThreshold: clampFinite(
        inOut.depthThreshold,
        0.08,
        1.2,
        bOut.depthThreshold,
      ),
      normalThreshold: clampFinite(
        inOut.normalThreshold,
        0.2,
        1.8,
        bOut.normalThreshold,
      ),
      opacity: clampFinite(inOut.opacity, 0, 1, bOut.opacity),
      distanceFade: [fadeStart, fadeEnd],
    },
    paperGrain: {
      enabled:
        typeof inPap.enabled === "boolean" ? inPap.enabled : bPap.enabled,
      strength: clampFinite(inPap.strength, 0, 0.35, bPap.strength),
      scale: clampFinite(inPap.scale, 0.5, 4.0, bPap.scale),
      warmTint: clampFinite(inPap.warmTint, -0.1, 0.15, bPap.warmTint),
    },
    vignette: {
      enabled:
        typeof inVig.enabled === "boolean" ? inVig.enabled : bVig.enabled,
      strength: clampFinite(inVig.strength, 0, 0.65, bVig.strength),
      softness: clampFinite(inVig.softness, 0.2, 0.95, bVig.softness),
      color: normalizeColorHex(inVig.color, bVig.color),
    },
  };
}

function isNprActive(npr) {
  return Boolean(
    (npr.outline.enabled && npr.outline.opacity > 1e-4) ||
      (npr.paperGrain.enabled && npr.paperGrain.strength > 1e-4) ||
      (npr.vignette.enabled && npr.vignette.strength > 1e-4),
  );
}

function resolveToneMappingMode(toneMapping) {
  if (toneMapping === THREE.NoToneMapping) return 0;
  if (toneMapping === THREE.ACESFilmicToneMapping) return 1;
  if (toneMapping === THREE.AgXToneMapping) return 2;
  return 3;
}

/**
 * @param {THREE.WebGLRenderer} renderer
 * @param {THREE.Scene} scene
 * @param {THREE.Camera} camera
 * @param {object} [options]
 */
export function createSceneRenderer(renderer, scene, camera, options = {}) {
  const profile = options.profile ?? "default";
  const level =
    options.level ?? PROFILE_LEVEL[profile] ?? PROFILE_LEVEL.default;
  if (!AO_LEVELS[level])
    throw new Error(
      `Unknown AO level "${level}"; use ${Object.keys(AO_LEVELS).join(", ")}`,
    );
  const preset = AO_LEVELS[level];
  const settings = {
    intensity: options.intensity ?? preset.intensity,
    power: options.power ?? preset.power,
    foliageIntensity: options.foliageIntensity ?? preset.foliageIntensity,
    radius: options.radius ?? preset.radius,
    thickness: options.thickness ?? 1.0,
    bias: options.bias ?? 0.1,
    resolutionScale: options.resolutionScale ?? 0.5,
    fadeStart: options.fadeStart ?? 60,
    fadeEnd: options.fadeEnd ?? 160,
    debug: Boolean(options.debug),
    level,
    contact: options.contact ?? TIER.contactShadows,
    contactLength: options.contactLength ?? 0.72,
    contactIntensity: options.contactIntensity ?? 0.56,
    bloom: options.bloom ?? profile === "default",
    bloomThreshold: options.bloomThreshold ?? 1.35,
    bloomStrength: options.bloomStrength ?? 0.28,
    fxaa: options.fxaa ?? false,
    foliageZPrepass:
      options.foliageZPrepass !== undefined
        ? Boolean(options.foliageZPrepass)
        : RENDER_TIER === "pc",
    shadowUpdateInterval: Math.max(
      1,
      Math.round(options.shadowUpdateInterval ?? 1),
    ),
  };
  let shadowFrame = 0;
  let colorGrade = normalizeColorGrade(options.colorGrade);
  let npr = normalizeNpr(options.npr);
  let volumetricOverride = normalizeVolumetricOverride(options.volumetric);
  const resolveAo = (value) =>
    value === undefined || value === "auto"
      ? RENDER_TIER === "pc"
      : Boolean(value);
  let aoEnabled = resolveAo(options.ao);

  // Mark explicit scene-renderer ownership so world.js's direct-render fallback stays idle,
  // and bind raw render so our internal draws never recurse through any wrapper.
  if (scene?.userData) {
    if (scene.userData.__hmAutoSceneRenderer) {
      scene.userData.__hmAutoSceneRenderer.dispose();
      scene.userData.__hmAutoSceneRenderer = null;
    }
    scene.userData.__hmUsingSceneRenderer = true;
  }
  const rawRender = renderer.__hmRawRender || renderer.render.bind(renderer);

  const HIGH_DPR_MSAA_THRESHOLD = 1.5;
  const MAX_POST_LONG_EDGE = 960;
  const MAX_VOL_LONG_EDGE = 480;
  const MAX_MOBILE_VOL_LONG_EDGE = 240;
  const MAX_MOBILE_VOL_STEPS = 8;
  const FULL_LINEAR_HALF_THRESHOLD = 1920;

  const depthTexture = new THREE.DepthTexture(1, 1);
  depthTexture.format = THREE.DepthStencilFormat;
  depthTexture.type = THREE.UnsignedInt248Type;
  const pixelRatio =
    typeof renderer.getPixelRatio === "function" ? renderer.getPixelRatio() : 1;
  // High-DPI displays (DPR >= 1.5, e.g. Retina / 150-200% scaling) already
  // supersample each CSS pixel; keep full native sceneTarget resolution while
  // skipping 4x HalfFloat MSAA unless explicitly requested by options.samples.
  const defaultSamples = pixelRatio >= HIGH_DPR_MSAA_THRESHOLD ? 0 : 4;
  const sceneTarget = new THREE.WebGLRenderTarget(1, 1, {
    type: THREE.HalfFloatType,
    depthTexture,
    stencilBuffer: true,
    resolveStencilBuffer: false,
    samples: options.samples ?? defaultSamples,
  });
  const fxaaTarget = new THREE.WebGLRenderTarget(1, 1, {
    type: THREE.UnsignedByteType,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    depthBuffer: false,
  });
  const nearest = {
    minFilter: THREE.NearestFilter,
    magFilter: THREE.NearestFilter,
    depthBuffer: false,
  };
  const linearTarget = new THREE.WebGLRenderTarget(1, 1, {
    ...nearest,
    type: THREE.FloatType,
    format: THREE.RedFormat,
  });
  const aoTarget = new THREE.WebGLRenderTarget(1, 1, {
    type: THREE.HalfFloatType,
    format: THREE.RGBAFormat,
    depthBuffer: false,
  });
  const blurTarget = aoTarget.clone();
  const fullLinearTarget = new THREE.WebGLRenderTarget(1, 1, {
    ...nearest,
    type: THREE.HalfFloatType,
    format: THREE.RedFormat,
  });
  const historyTargets = [0, 1].map(
    () =>
      new THREE.WebGLRenderTarget(1, 1, {
        ...nearest,
        type: THREE.FloatType,
        format: THREE.RGBAFormat,
      }),
  );
  const bloomOpts = {
    type: THREE.HalfFloatType,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    depthBuffer: false,
  };
  const bloomDown = Array.from(
    { length: BLOOM_LEVELS },
    () => new THREE.WebGLRenderTarget(1, 1, bloomOpts),
  );
  const bloomUp = Array.from(
    { length: BLOOM_LEVELS - 1 },
    () => new THREE.WebGLRenderTarget(1, 1, bloomOpts),
  );

  const linearize = pass(LINEARIZE_FRAG, {
    tDepth: { value: depthTexture },
    fullTexel: { value: new THREE.Vector2() },
    cameraNear: { value: 0.1 },
    cameraFar: { value: 1000 },
    orthographic: { value: 0 },
  });
  const fullLinearize = pass(FULL_LINEAR_FRAG, {
    tDepth: { value: depthTexture },
    cameraNear: linearize.uniforms.cameraNear,
    cameraFar: linearize.uniforms.cameraFar,
    orthographic: linearize.uniforms.orthographic,
  });
  const aoPass = pass(AO_FRAG, {
    tLinear: { value: linearTarget.texture },
    projInfo: { value: new THREE.Vector4() },
    orthographic: { value: 0 },
    resolution: { value: new THREE.Vector2() },
    radius: { value: settings.radius },
    thickness: { value: settings.thickness },
    bias: { value: settings.bias },
    frame: { value: 0 },
    maxPixels: { value: 44 },
    projScale: { value: 1 },
    contactLength: { value: settings.contactLength },
    contactOn: { value: 0 },
    lightView: { value: new THREE.Vector4(0, 1, 0, -1) },
    lightCone: { value: new THREE.Vector4(0, 0, -1, -2) },
  });
  const temporalPass = pass(TEMPORAL_FRAG, {
    tLinear: { value: linearTarget.texture },
    projInfo: aoPass.uniforms.projInfo,
    orthographic: aoPass.uniforms.orthographic,
    tAO: { value: aoTarget.texture },
    tHistory: { value: null },
    cameraWorld: { value: new THREE.Matrix4() },
    prevView: { value: new THREE.Matrix4() },
    prevViewProj: { value: new THREE.Matrix4() },
    blend: { value: options.temporalBlend ?? 0.1 },
    historyValid: { value: 0 },
    resolution: aoPass.uniforms.resolution,
  });
  const blurPass = pass(BLUR_FRAG, {
    tLinear: { value: linearTarget.texture },
    tAO: { value: null },
    direction: { value: new THREE.Vector2() },
  });
  const multiply = {
    transparent: true,
    blending: THREE.CustomBlending,
    blendEquation: THREE.AddEquation,
    blendSrc: THREE.DstColorFactor,
    blendDst: THREE.ZeroFactor,
    stencilWrite: true,
    stencilFunc: THREE.EqualStencilFunc,
    stencilFuncMask: FOLIAGE_STENCIL,
    stencilWriteMask: 0,
  };
  const fogUniforms = {
    fogEnabled: { value: 0 },
    fogMaxOpacity: { value: 1 },
    fogDistance: { value: new THREE.Vector4(-1, 0, 1, 0) },
    fogHeight: { value: new THREE.Vector4() },
    cameraWorld: { value: new THREE.Matrix4() },
    cameraPos: { value: new THREE.Vector3() },
  };
  function updateFog() {
    const atmosphere = scene.userData.hmAtmosphere;
    const u = fogUniforms;
    u.cameraWorld.value.copy(camera.matrixWorld);
    u.cameraPos.value.setFromMatrixPosition(camera.matrixWorld);
    if (atmosphere?.enabled) {
      u.fogEnabled.value = 1;
      u.fogMaxOpacity.value = atmosphere.maxOpacity ?? 1;
      u.fogDistance.value.copy(atmosphere.distance);
      u.fogHeight.value.copy(atmosphere.height);
    } else if (scene.fog?.isFogExp2) {
      u.fogEnabled.value = 1;
      u.fogMaxOpacity.value = 1;
      u.fogDistance.value.set(1, 0, 1, scene.fog.density);
      u.fogHeight.value.set(0, 0, 0, 0);
    } else if (scene.fog?.isFog) {
      u.fogEnabled.value = 1;
      u.fogMaxOpacity.value = 1;
      u.fogDistance.value.set(0, scene.fog.near, scene.fog.far, 0);
      u.fogHeight.value.set(0, 0, 0, 0);
    } else u.fogEnabled.value = 0;
  }
  const compositeUniforms = () => ({
    tFullLinear: { value: fullLinearTarget.texture },
    lowResolution: aoPass.uniforms.resolution,
    fogEnabled: fogUniforms.fogEnabled,
    fogMaxOpacity: fogUniforms.fogMaxOpacity,
    fogDistance: fogUniforms.fogDistance,
    fogHeight: fogUniforms.fogHeight,
    projInfo: aoPass.uniforms.projInfo,
    cameraWorld: fogUniforms.cameraWorld,
    cameraPos: fogUniforms.cameraPos,
    tLinear: { value: linearTarget.texture },
    tAO: { value: aoTarget.texture },
    intensity: { value: settings.intensity },
    power: { value: settings.power },
    fadeStart: { value: settings.fadeStart },
    fadeEnd: { value: settings.fadeEnd },
    debug: { value: 0 },
    contactIntensity: { value: 0 },
  });
  const compositeOther = pass(COMPOSITE_FRAG, compositeUniforms(), {
    ...multiply,
    stencilRef: 0,
  });
  const compositeFoliage = pass(COMPOSITE_FRAG, compositeUniforms(), {
    ...multiply,
    stencilRef: FOLIAGE_STENCIL,
  });
  compositeFoliage.uniforms.intensity.value = settings.foliageIntensity;
  const debugPass = pass(COMPOSITE_FRAG, compositeUniforms());
  debugPass.uniforms.debug.value = 1;
  const composites = [compositeOther, compositeFoliage, debugPass];

  const prefilterPass = pass(BLOOM_PREFILTER_FRAG, {
    tColor: { value: sceneTarget.texture },
    texelSize: { value: new THREE.Vector2() },
    threshold: { value: settings.bloomThreshold },
    knee: { value: 0.08 },
  });
  const downPass = pass(KAWASE_DOWN_FRAG, {
    tInput: { value: null },
    texelSize: { value: new THREE.Vector2() },
  });
  const upPass = pass(KAWASE_UP_FRAG, {
    tLow: { value: null },
    tHigh: { value: null },
    texelSize: { value: new THREE.Vector2() },
    scatter: { value: 0.72 },
  });
  const finalPass = pass(FINAL_FRAG, {
    tColor: { value: sceneTarget.texture },
    tFullLinear: { value: fullLinearTarget.texture },
    tBloom: { value: bloomUp[0].texture },
    tVol: { value: null },
    bloomStrength: { value: 0 },
    volEnabled: { value: 0 },
    exposure: { value: 1 },
    toneMappingMode: { value: 2 },
    toneMapSky: { value: 0 },
    encodeSrgb: { value: 1 },
    clearBgDepthThreshold: { value: 50000 },
    gradeEnabled: { value: 0 },
    gradeLShift: { value: 0 },
    gradeContrast: { value: 1 },
    gradeSaturation: { value: 1 },
    gradeShadowLift: { value: 0 },
    gradeTintWarmth: { value: new THREE.Vector2(0, 0) },
    nprDepthIsRaw: { value: 0 },
    nprCamNear: { value: 0.1 },
    nprCamFar: { value: 200 },
    nprOrtho: { value: 0 },
    nprProjInfo: { value: new THREE.Vector4(1, 1, 0, 0) },
    nprTexel: { value: new THREE.Vector2(1 / 960, 1 / 640) },
    nprOutlineEnabled: { value: 0 },
    nprOutlineColor: { value: new THREE.Color(0x221d1a) },
    nprOutlineThickness: { value: 1.0 },
    nprDepthThreshold: { value: 0.25 },
    nprNormalThreshold: { value: 0.65 },
    nprOutlineOpacity: { value: 0.85 },
    nprOutlineFade: { value: new THREE.Vector2(18, 52) },
    nprPaperEnabled: { value: 0 },
    nprPaperStrength: { value: 0.1 },
    nprPaperScale: { value: 1.4 },
    nprPaperWarmTint: { value: 0 },
    nprVigEnabled: { value: 0 },
    nprVigStrength: { value: 0.2 },
    nprVigSoftness: { value: 0.55 },
    nprVigColor: { value: new THREE.Color(0x0a0d14) },
  });
  let mobileDepthTexture = null;
  let mobileTarget = null;
  function ensureMobileTarget(w, h) {
    if (!mobileTarget) {
      const gl = renderer.getContext?.();
      const halfFloatOk = Boolean(
        gl &&
          (gl.getExtension("EXT_color_buffer_float") ||
            gl.getExtension("EXT_color_buffer_half_float")),
      );
      mobileDepthTexture = new THREE.DepthTexture(w, h);
      mobileDepthTexture.format = THREE.DepthFormat;
      mobileDepthTexture.type = THREE.UnsignedIntType;
      mobileTarget = new THREE.WebGLRenderTarget(w, h, {
        type: halfFloatOk ? THREE.HalfFloatType : THREE.UnsignedByteType,
        depthTexture: mobileDepthTexture,
        stencilBuffer: false,
        samples: 0,
      });
    } else if (mobileTarget.width !== w || mobileTarget.height !== h) {
      mobileTarget.setSize(w, h);
    }
    return mobileTarget;
  }
  function syncColorGradeUniforms() {
    const active = isColorGradeActive(colorGrade);
    finalPass.uniforms.gradeEnabled.value = active ? 1 : 0;
    finalPass.uniforms.gradeLShift.value = colorGrade.lShift;
    finalPass.uniforms.gradeContrast.value = colorGrade.contrast;
    finalPass.uniforms.gradeSaturation.value = colorGrade.saturation;
    finalPass.uniforms.gradeShadowLift.value = colorGrade.shadowLift;
    finalPass.uniforms.gradeTintWarmth.value.set(
      colorGrade.tint,
      colorGrade.warmth,
    );
  }
  function syncNprUniforms(bufW = 960, bufH = 640, rawDepth = false) {
    const u = finalPass.uniforms;
    u.nprDepthIsRaw.value = rawDepth ? 1 : 0;
    u.nprTexel.value.set(1 / Math.max(1, bufW), 1 / Math.max(1, bufH));
    u.nprOutlineEnabled.value =
      npr.outline.enabled && npr.outline.opacity > 1e-4 ? 1 : 0;
    u.nprOutlineColor.value.setHex(npr.outline.color);
    u.nprOutlineThickness.value = npr.outline.thickness;
    u.nprDepthThreshold.value = npr.outline.depthThreshold;
    u.nprNormalThreshold.value = npr.outline.normalThreshold;
    u.nprOutlineOpacity.value = npr.outline.opacity;
    u.nprOutlineFade.value.set(
      npr.outline.distanceFade[0],
      npr.outline.distanceFade[1],
    );
    u.nprPaperEnabled.value =
      npr.paperGrain.enabled && npr.paperGrain.strength > 1e-4 ? 1 : 0;
    u.nprPaperStrength.value = npr.paperGrain.strength;
    u.nprPaperScale.value = npr.paperGrain.scale;
    u.nprPaperWarmTint.value = npr.paperGrain.warmTint;
    u.nprVigEnabled.value =
      npr.vignette.enabled && npr.vignette.strength > 1e-4 ? 1 : 0;
    u.nprVigStrength.value = npr.vignette.strength;
    u.nprVigSoftness.value = npr.vignette.softness;
    u.nprVigColor.value.setHex(npr.vignette.color);
    if (u.nprOutlineEnabled.value > 0.5 && camera?.projectionMatrix) {
      const p = camera.projectionMatrix.elements;
      const ortho = camera.isOrthographicCamera ? 1 : 0;
      u.nprCamNear.value = camera.near ?? 0.1;
      u.nprCamFar.value = camera.far ?? 200;
      u.nprOrtho.value = ortho;
      if (ortho) u.nprProjInfo.value.set(1 / p[0], 1 / p[5], p[12], p[13]);
      else u.nprProjInfo.value.set(1 / p[0], 1 / p[5], p[8], p[9]);
    }
  }
  syncColorGradeUniforms();
  syncNprUniforms();
  const fxaaPass = pass(FXAA_FRAG, {
    tInput: { value: fxaaTarget.texture },
    texelSize: { value: new THREE.Vector2() },
  });

  const geometry = new THREE.PlaneGeometry(2, 2);
  const quad = new THREE.Mesh(geometry);
  const quadOther = new THREE.Mesh(geometry, compositeOther);
  const quadFoliage = new THREE.Mesh(geometry, compositeFoliage);
  quadFoliage.renderOrder = 1;
  for (const mesh of [quad, quadOther, quadFoliage]) mesh.frustumCulled = false;
  const quadScene = new THREE.Scene();
  quadScene.add(quad);
  const compositeScene = new THREE.Scene();
  compositeScene.add(quadOther, quadFoliage);
  const quadCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

  const size = new THREE.Vector2();
  let frame = 0;
  let historyIndex = 0;
  let historyValid = false;
  const prevView = new THREE.Matrix4();
  const prevViewProj = new THREE.Matrix4();
  let sceneScan = 0;
  let hasToneMappedSky = false;
  const tagged = new WeakSet();

  function draw(material, target) {
    quad.material = material;
    renderer.setRenderTarget(target);
    rawRender(quadScene, quadCamera);
  }

  function resize() {
    renderer.getDrawingBufferSize(size);
    const w = Math.max(1, size.x),
      h = Math.max(1, size.y);
    if (sceneTarget.width !== w || sceneTarget.height !== h) {
      sceneTarget.setSize(w, h);
      if (settings.fxaa) {
        fxaaTarget.setSize(w, h);
        fxaaPass.uniforms.texelSize.value.set(1 / w, 1 / h);
      }
      // Keep fullLinearTarget at full resolution up to 1080p; halve on >1920px
      // high-DPI buffers so AO upsample and sky detection stay bounded.
      const fullLinearScale =
        Math.max(w, h) > FULL_LINEAR_HALF_THRESHOLD ? 0.5 : 1;
      fullLinearTarget.setSize(
        Math.max(1, Math.round(w * fullLinearScale)),
        Math.max(1, Math.round(h * fullLinearScale)),
      );
      let bw = Math.max(1, Math.round(w * 0.5));
      let bh = Math.max(1, Math.round(h * 0.5));
      const bloomLong = Math.max(bw, bh);
      if (bloomLong > MAX_POST_LONG_EDGE) {
        const k = MAX_POST_LONG_EDGE / bloomLong;
        bw = Math.max(1, Math.round(bw * k));
        bh = Math.max(1, Math.round(bh * k));
      }
      for (let i = 0; i < BLOOM_LEVELS; i++) {
        bloomDown[i].setSize(bw, bh);
        if (i < BLOOM_LEVELS - 1) bloomUp[i].setSize(bw, bh);
        bw = Math.max(1, Math.floor(bw * 0.5));
        bh = Math.max(1, Math.floor(bh * 0.5));
      }
    }
    let aw = Math.max(1, Math.round(w * settings.resolutionScale));
    let ah = Math.max(1, Math.round(h * settings.resolutionScale));
    const aoLong = Math.max(aw, ah);
    if (aoLong > MAX_POST_LONG_EDGE) {
      const k = MAX_POST_LONG_EDGE / aoLong;
      aw = Math.max(1, Math.round(aw * k));
      ah = Math.max(1, Math.round(ah * k));
    }
    if (aoTarget.width !== aw || aoTarget.height !== ah) {
      for (const t of [linearTarget, aoTarget, blurTarget, ...historyTargets])
        t.setSize(aw, ah);
      historyValid = false;
    }
  }

  // Track lights, sky meshes, foliage stencil tags, and Cutout Foliage Z-Prepass proxies
  // incrementally via childadded/childremoved instead of traversing the entire scene every 30 frames.
  let disposed = false;
  const trackedLights = new Set();
  const trackedSkyMeshes = new Set();
  const watchedNodes = new WeakMap();
  const watchedSet = new Set();
  let sceneWatcherInstalled = false;

  const zPrepassEnabled = Boolean(settings.foliageZPrepass);
  const zpreEntries = new Map();
  const zpreMatStates = new Map();
  const zpreDisqualifiedMats = new WeakSet();
  const zprePendingDispose = [];
  const zpreRoot = new THREE.Group();
  zpreRoot.name = "__hmZPrepassRoot";
  zpreRoot.userData.__hmZPrepassProxy = true;
  zpreRoot.matrixAutoUpdate = false;
  zpreRoot.castShadow = false;
  zpreRoot.receiveShadow = false;
  zpreRoot.raycast = () => {};
  let zpreHookInstalled = false;
  let prevSceneOnBeforeRender = null;
  let zpreOnBeforeRender = null;

  function isCutoutFoliageMaterial(mat) {
    if (
      !mat ||
      !mat.isShaderMaterial ||
      mat.transparent === true ||
      mat.depthTest === false ||
      !mat.userData?.foliage ||
      !mat.uniforms?.uCut ||
      typeof mat.fragmentShader !== "string"
    ) {
      return false;
    }
    return (
      mat.fragmentShader.includes("HM_ZPREPASS_COLOR") &&
      mat.fragmentShader.includes("HMP_FOLIAGE_CUTOUT")
    );
  }

  function createCutoutDepthMaterial(srcMat) {
    const srcUniforms = srcMat.uniforms || {};
    const uniforms = {
      map: srcUniforms.map ?? { value: null },
      hasMap: srcUniforms.hasMap ?? { value: Boolean(srcUniforms.map?.value) },
      mapTransform: srcUniforms.mapTransform ?? { value: new THREE.Matrix3() },
      uCut: srcUniforms.uCut ?? { value: srcMat.alphaTest || 0.5 },
      uA2C: srcUniforms.uA2C ?? { value: 0 },
    };
    for (const [k, v] of Object.entries(srcUniforms)) {
      if (k === "uTime" || k.toLowerCase().includes("wind")) {
        uniforms[k] = v;
      }
    }
    const defines = {};
    if (srcMat.defines) {
      for (const [k, v] of Object.entries(srcMat.defines)) {
        if (k === "HM_ZPREPASS_COLOR") continue;
        defines[k] = v;
      }
    }
    const supportsA2C = Boolean(srcUniforms.uA2C);
    const alreadyColorPass = Boolean(srcMat.defines?.HM_ZPREPASS_COLOR);
    const dm = new THREE.ShaderMaterial({
      vertexShader: srcMat.vertexShader,
      fragmentShader: CUTOUT_ZPREPASS_FRAG,
      uniforms,
      defines,
      side: srcMat.side,
      alphaToCoverage:
        supportsA2C && (alreadyColorPass || Boolean(srcMat.alphaToCoverage)),
      colorWrite: false,
      depthWrite: true,
      depthTest: true,
      lights: false,
      fog: false,
      toneMapped: false,
    });
    const hasWind =
      typeof srcMat.vertexShader === "string" &&
      srcMat.vertexShader.includes("HMP_FOLIAGE_WIND");
    dm.customProgramCacheKey = () =>
      hasWind ? "hm-foliage-zprepass-v1-wind" : "hm-foliage-zprepass-v1";
    if (supportsA2C) {
      dm.onBeforeRender = function (ren) {
        if (!this.uniforms?.uA2C) return;
        const rt = ren?.getRenderTarget?.();
        const msaa = rt ? (rt.samples || 0) >= 2 : hasZPrepassCanvasMsaa(ren);
        this.uniforms.uA2C.value = msaa ? 1 : 0;
      };
    }
    dm.userData.__hmZPrepassMat = true;
    return dm;
  }

  function acquireZPrepassMaterial(mat) {
    let state = zpreMatStates.get(mat);
    if (state) {
      state.refCount += 1;
      return state.depthMat;
    }
    const alreadyColorPass = Boolean(mat.defines?.HM_ZPREPASS_COLOR);
    const depthMat = createCutoutDepthMaterial(mat);
    state = {
      refCount: 1,
      depthMat,
      origDepthWrite: alreadyColorPass ? true : mat.depthWrite,
      origDepthFunc: alreadyColorPass ? THREE.LessEqualDepth : mat.depthFunc,
      origAlphaToCoverage: alreadyColorPass ? true : mat.alphaToCoverage,
    };
    zpreMatStates.set(mat, state);
    if (!mat.defines) mat.defines = {};
    mat.defines.HM_ZPREPASS_COLOR = 1;
    mat.depthWrite = false;
    mat.depthFunc = THREE.EqualDepth;
    mat.alphaToCoverage = false;
    mat.needsUpdate = true;
    return depthMat;
  }

  function releaseZPrepassMaterial(mat) {
    const state = zpreMatStates.get(mat);
    if (!state) return;
    state.refCount -= 1;
    if (state.refCount > 0) return;
    zpreMatStates.delete(mat);
    mat.depthWrite = state.origDepthWrite;
    mat.depthFunc = state.origDepthFunc;
    mat.alphaToCoverage = state.origAlphaToCoverage;
    if (mat.defines && Object.hasOwn(mat.defines, "HM_ZPREPASS_COLOR")) {
      delete mat.defines.HM_ZPREPASS_COLOR;
    }
    mat.needsUpdate = true;
    // Defer GPU program release until after the next render so a live material swap
    // (e.g. tintFoliage / ownFoliageMaterial) can claim the warm WebGLProgram first with 0 links.
    zprePendingDispose.push(state.depthMat);
  }

  function detachZPrepassMesh(src) {
    const entry = zpreEntries.get(src);
    if (!entry) return;
    zpreEntries.delete(src);
    entry.depth.removeFromParent();
    if (src.renderOrder === 2) src.renderOrder = entry.origRenderOrder;
    releaseZPrepassMaterial(entry.srcMat);
    if (zpreEntries.size === 0 && zpreRoot.parent) {
      zpreRoot.removeFromParent();
    }
  }

  function disqualifyZPrepassMaterial(mat) {
    zpreDisqualifiedMats.add(mat);
    if (!zpreMatStates.has(mat)) return;
    for (const entry of [...zpreEntries.values()]) {
      if (entry.srcMat === mat) detachZPrepassMesh(entry.src);
    }
  }

  function tryAttachZPrepassMesh(obj) {
    if (
      !zPrepassEnabled ||
      disposed ||
      !obj?.isMesh ||
      obj.userData?.__hmZPrepassProxy ||
      obj.userData?.hmSkipZPrepass ||
      zpreEntries.has(obj) ||
      Array.isArray(obj.material)
    ) {
      return;
    }
    const mat = obj.material;
    if (!isCutoutFoliageMaterial(mat)) return;
    if (obj.renderOrder !== 0) {
      disqualifyZPrepassMaterial(mat);
      return;
    }
    if (zpreDisqualifiedMats.has(mat)) return;
    const depthMat = acquireZPrepassMaterial(mat);
    const depth = obj.isInstancedMesh
      ? new THREE.InstancedMesh(obj.geometry, depthMat, 0)
      : new THREE.Mesh(obj.geometry, depthMat);
    depth.userData.__hmZPrepassProxy = true;
    if (obj.isInstancedMesh) {
      depth.instanceMatrix = obj.instanceMatrix;
      depth.count = obj.count;
      depth.boundingSphere = obj.boundingSphere;
    }
    depth.matrixAutoUpdate = false;
    depth.matrix.copy(obj.matrixWorld);
    depth.matrixWorld.copy(obj.matrixWorld);
    depth.frustumCulled = obj.frustumCulled;
    depth.layers.mask = obj.layers.mask;
    depth.castShadow = false;
    depth.receiveShadow = false;
    depth.raycast = () => {};
    depth.renderOrder = 1;
    const origRenderOrder = obj.renderOrder;
    obj.renderOrder = 2;
    zpreRoot.add(depth);
    if (!zpreRoot.parent) scene.add(zpreRoot);
    zpreEntries.set(obj, { src: obj, depth, srcMat: mat, origRenderOrder });
  }

  function flushPendingZPrepassDisposals() {
    while (zprePendingDispose.length > 0) {
      zprePendingDispose.pop().dispose();
    }
  }

  function syncCutoutZPrepassProxies() {
    if (!zPrepassEnabled || disposed) return;
    flushPendingZPrepassDisposals();
    if (zpreEntries.size === 0) return;
    const overrideActive = Boolean(scene.overrideMaterial);
    for (const entry of [...zpreEntries.values()]) {
      const src = entry.src;
      if (!src.parent) {
        detachZPrepassMesh(src);
        continue;
      }
      if (src.material !== entry.srcMat) {
        if (
          Array.isArray(src.material) ||
          !isCutoutFoliageMaterial(src.material) ||
          zpreDisqualifiedMats.has(src.material)
        ) {
          detachZPrepassMesh(src);
          continue;
        }
        const oldMat = entry.srcMat;
        const newMat = src.material;
        const newDepthMat = acquireZPrepassMaterial(newMat);
        entry.srcMat = newMat;
        entry.depth.material = newDepthMat;
        releaseZPrepassMaterial(oldMat);
      }
      const depth = entry.depth;
      if (depth.geometry !== src.geometry) depth.geometry = src.geometry;
      if (depth.material.side !== entry.srcMat.side) {
        depth.material.side = entry.srcMat.side;
      }
      depth.visible = !overrideActive && isObjectHierarchyVisible(src);
      depth.frustumCulled = src.frustumCulled;
      depth.layers.mask = src.layers.mask;
      if (src.isInstancedMesh) {
        depth.count = src.count;
        if (depth.instanceMatrix !== src.instanceMatrix) {
          depth.instanceMatrix = src.instanceMatrix;
        }
        depth.boundingSphere = src.boundingSphere;
      }
      depth.matrix.copy(src.matrixWorld);
      depth.matrixWorld.copy(src.matrixWorld);
    }
  }

  function isObjectHierarchyVisible(object) {
    for (let node = object; node; node = node.parent) {
      if (!node.visible) return false;
    }
    return true;
  }

  function inspectSceneNode(object) {
    if (object.userData?.__hmZPrepassProxy) return;
    if (object.isLight) {
      trackedLights.add(object);
      lightScan = 0;
    }
    const list = Array.isArray(object.material)
      ? object.material
      : object.material
        ? [object.material]
        : [];
    for (const material of list) {
      if (
        material.userData?.atmosphere === "sky" &&
        material.toneMapped !== false
      ) {
        trackedSkyMeshes.add(object);
      }
      if (!material.userData?.foliage || tagged.has(material)) continue;
      tagged.add(material);
      material.stencilWrite = true;
      material.stencilRef = FOLIAGE_STENCIL;
      material.stencilFunc = THREE.AlwaysStencilFunc;
      material.stencilZPass = THREE.ReplaceStencilOp;
      material.stencilWriteMask = FOLIAGE_STENCIL;
    }
    tryAttachZPrepassMesh(object);
  }

  function watchSceneNode(object) {
    if (
      !object ||
      object.userData?.__hmZPrepassProxy ||
      watchedNodes.has(object)
    )
      return;
    const added = (ev) => watchSceneNode(ev.child);
    const removed = (ev) => unwatchSceneNode(ev.child);
    watchedNodes.set(object, { added, removed });
    watchedSet.add(object);
    object.addEventListener("childadded", added);
    object.addEventListener("childremoved", removed);
    inspectSceneNode(object);
    for (const child of object.children) watchSceneNode(child);
  }

  function unwatchSceneNode(object) {
    if (!object || object.userData?.__hmZPrepassProxy) return;
    const record = watchedNodes.get(object);
    if (!record) return;
    object.removeEventListener("childadded", record.added);
    object.removeEventListener("childremoved", record.removed);
    watchedNodes.delete(object);
    watchedSet.delete(object);
    detachZPrepassMesh(object);
    if (trackedLights.delete(object)) lightScan = 0;
    trackedSkyMeshes.delete(object);
    for (const child of object.children) unwatchSceneNode(child);
  }

  function ensureSceneWatch() {
    if (sceneWatcherInstalled) return;
    sceneWatcherInstalled = true;
    watchSceneNode(scene);
    if (zPrepassEnabled && !zpreHookInstalled) {
      zpreHookInstalled = true;
      prevSceneOnBeforeRender = scene.onBeforeRender;
      zpreOnBeforeRender = function (...args) {
        if (typeof prevSceneOnBeforeRender === "function") {
          prevSceneOnBeforeRender.apply(this, args);
        }
        if (!disposed) syncCutoutZPrepassProxies();
      };
      scene.onBeforeRender = zpreOnBeforeRender;
    }
  }

  // Tag foliage materials for stencil separation and detect tone-mapped sky domes.
  function scanScene() {
    ensureSceneWatch();
    if (sceneScan-- > 0) return;
    sceneScan = 30;
    let skyMapped = Boolean(scene.background?.isTexture);
    if (!skyMapped) {
      for (const object of trackedSkyMeshes) {
        if (object.visible) {
          skyMapped = true;
          break;
        }
      }
    }
    hasToneMappedSky = skyMapped;
  }

  let contactLight = null;
  let fallbackVolLight = null;
  let contactShare = 0;
  let lightScan = 0;
  let hasAmbientLightColor = false;
  const ambientLightColor = new THREE.Color(0.45, 0.56, 0.72);
  function scanContactLight() {
    ensureSceneWatch();
    if (lightScan-- > 0) return;
    lightScan = 30;
    let best = null;
    let bestScore = -1;
    let bestAny = null;
    let bestAnyScore = -1;
    let bestAmbient = null;
    let bestAmbientScore = -1;
    let ambientSum = 0;
    for (const o of trackedLights) {
      if (!isObjectHierarchyVisible(o)) continue;
      if (o.isAmbientLight || o.isHemisphereLight) {
        const w = o.intensity || 0;
        ambientSum += w;
        const aScore = w * (o.isHemisphereLight ? 2 : 1);
        if (aScore > bestAmbientScore) {
          bestAmbientScore = aScore;
          bestAmbient = o;
        }
        continue;
      }
      if (!(o.isDirectionalLight || o.isSpotLight)) continue;
      const score = (o.intensity || 0) * (o.isDirectionalLight ? 1e6 : 1);
      if (score > bestAnyScore) {
        bestAnyScore = score;
        bestAny = o;
      }
      if (!o.castShadow) continue;
      if (score > bestScore) {
        bestScore = score;
        best = o;
      }
    }
    contactLight = best;
    fallbackVolLight = bestAny;
    if (bestAmbient?.color?.isColor) {
      ambientLightColor.copy(bestAmbient.color);
      hasAmbientLightColor = true;
    } else {
      hasAmbientLightColor = false;
    }
    const main = best
      ? best.isSpotLight
        ? Math.min(best.intensity / 10, 3)
        : best.intensity
      : 0;
    contactShare = main > 0 ? main / (main + ambientSum) : 0;
  }
  const lightPos = new THREE.Vector3();
  const lightAim = new THREE.Vector3();
  function updateContactLight(needVolumetric = false) {
    const u = aoPass.uniforms;
    u.contactOn.value = settings.contact ? 1 : 0;
    if (settings.contact || needVolumetric) scanContactLight();
    const strength = settings.contact
      ? settings.contactIntensity * contactShare
      : 0;
    compositeOther.uniforms.contactIntensity.value = strength;
    debugPass.uniforms.contactIntensity.value = strength;
    // Keep foliage contact shadows softer than opaque meshes to avoid thin-blade noise while preserving crown/bush grounding.
    compositeFoliage.uniforms.contactIntensity.value = strength * 0.35;
    if (!settings.contact) return;
    const light = contactLight;
    if (!light) {
      u.lightView.value.w = -1;
      return;
    }
    const view = camera.matrixWorldInverse;
    lightPos.setFromMatrixPosition(light.matrixWorld);
    if (light.isDirectionalLight) {
      light.target.updateMatrixWorld();
      lightAim.setFromMatrixPosition(light.target.matrixWorld);
      lightPos.sub(lightAim).normalize().transformDirection(view);
      u.lightView.value.set(lightPos.x, lightPos.y, lightPos.z, 0);
      u.lightCone.value.w = -2;
    } else {
      light.target.updateMatrixWorld();
      lightAim
        .setFromMatrixPosition(light.target.matrixWorld)
        .sub(lightPos)
        .normalize()
        .transformDirection(view);
      lightPos.applyMatrix4(view);
      u.lightView.value.set(lightPos.x, lightPos.y, lightPos.z, 1);
      u.lightCone.value.set(
        lightAim.x,
        lightAim.y,
        lightAim.z,
        Math.cos(light.angle),
      );
    }
  }

  // Lazy-allocated quarter-res volumetric fog & shadow-map light shafts (0 VRAM / 0 compiles when disabled).
  let volState = null;
  let volWasActive = false;
  const volLightPos = new THREE.Vector3();
  const volLightAim = new THREE.Vector3();
  const volSunColor = new THREE.Color();
  const volAmbientColor = new THREE.Color();

  function resolveActiveVolumetric() {
    if (volumetricOverride !== null) {
      return volumetricOverride.enabled ? volumetricOverride : null;
    }
    const atm = scene.userData?.hmAtmosphere;
    if (atm?.enabled && atm?.volumetric?.enabled) return atm.volumetric;
    return null;
  }

  function ensureVolumetric(vw, vh, needMobileLinear = false) {
    if (!volState) {
      const gl = renderer.getContext?.();
      const halfFloatOk = Boolean(
        gl &&
          (gl.getExtension("EXT_color_buffer_float") ||
            gl.getExtension("EXT_color_buffer_half_float")),
      );
      if (needMobileLinear && !halfFloatOk) return null;
      const volOpts = {
        type: halfFloatOk ? THREE.HalfFloatType : THREE.UnsignedByteType,
        format: THREE.RGBAFormat,
        minFilter: THREE.LinearFilter,
        magFilter: THREE.LinearFilter,
        depthBuffer: false,
      };
      const target = new THREE.WebGLRenderTarget(vw, vh, volOpts);
      const blurT = target.clone();
      const history = [target.clone(), target.clone()];
      const mobileLinearTarget = needMobileLinear
        ? new THREE.WebGLRenderTarget(vw, vh, {
            ...nearest,
            type: THREE.HalfFloatType,
            format: THREE.RGBAFormat,
          })
        : null;
      const noiseTex = createVolumetricNoiseTexture();
      const fogPass = pass(VOL_FOG_FRAG, {
        tLinear: { value: linearTarget.texture },
        projInfo: aoPass.uniforms.projInfo,
        orthographic: aoPass.uniforms.orthographic,
        tShadowMap: { value: null },
        tNoise: { value: noiseTex },
        cameraWorld: { value: new THREE.Matrix4() },
        shadowMatrix: { value: new THREE.Matrix4() },
        hasShadowMap: { value: 0 },
        shadowBias: { value: -0.002 },
        cameraPos: { value: new THREE.Vector3() },
        lightDir: { value: new THREE.Vector3(0.4, 0.7, 0.5).normalize() },
        spotCone: { value: new THREE.Vector4(0, -1, 0, -2) },
        sunColor: { value: new THREE.Color(1, 0.94, 0.85) },
        ambientColor: { value: new THREE.Color(0.45, 0.56, 0.72) },
        strength: { value: VOLUMETRIC_DEFAULTS.strength },
        density: { value: VOLUMETRIC_DEFAULTS.density },
        anisotropy: { value: VOLUMETRIC_DEFAULTS.anisotropy },
        maxDist: { value: VOLUMETRIC_DEFAULTS.maxDistance },
        heightBase: { value: 0 },
        heightFalloff: { value: 0.035 },
        noiseAmount: { value: VOLUMETRIC_DEFAULTS.noise },
        time: { value: 0 },
        frame: { value: 0 },
        steps: { value: VOLUMETRIC_DEFAULTS.steps },
      });
      const volTempPass = pass(VOL_TEMPORAL_FRAG, {
        tLinear: { value: linearTarget.texture },
        projInfo: aoPass.uniforms.projInfo,
        orthographic: aoPass.uniforms.orthographic,
        tCurrent: { value: target.texture },
        tHistory: { value: history[0].texture },
        cameraWorld: fogPass.uniforms.cameraWorld,
        prevViewProj: { value: new THREE.Matrix4() },
        resolution: { value: new THREE.Vector2(vw, vh) },
        blend: { value: 0.18 },
        historyValid: { value: 0 },
        maxDist: { value: VOLUMETRIC_DEFAULTS.maxDistance },
      });
      const volBlurPass = pass(VOL_BLUR_FRAG, {
        tInput: { value: null },
        tLinear: { value: linearTarget.texture },
        direction: { value: new THREE.Vector2() },
      });
      const volCompPass = pass(
        VOL_COMPOSITE_FRAG,
        {
          tVol: { value: target.texture },
          tLinear: { value: linearTarget.texture },
          tFullLinear: { value: fullLinearTarget.texture },
          lowResolution: { value: new THREE.Vector2(vw, vh) },
        },
        {
          transparent: true,
          blending: THREE.CustomBlending,
          blendEquation: THREE.AddEquation,
          blendSrc: THREE.OneFactor,
          blendDst: THREE.SrcAlphaFactor,
          blendEquationAlpha: THREE.AddEquation,
          blendSrcAlpha: THREE.ZeroFactor,
          blendDstAlpha: THREE.OneFactor,
        },
      );
      volState = {
        target,
        blurTarget: blurT,
        history,
        mobileLinearTarget,
        noiseTex,
        fogPass,
        temporalPass: volTempPass,
        blurPass: volBlurPass,
        compositePass: volCompPass,
        prevViewProj: new THREE.Matrix4(),
        historyIndex: 0,
        historyValid: false,
        time: 0,
        lastMs: null,
      };
    } else {
      if (needMobileLinear && !volState.mobileLinearTarget) {
        const gl = renderer.getContext?.();
        const halfFloatOk = Boolean(
          gl &&
            (gl.getExtension("EXT_color_buffer_float") ||
              gl.getExtension("EXT_color_buffer_half_float")),
        );
        if (!halfFloatOk) return null;
        volState.mobileLinearTarget = new THREE.WebGLRenderTarget(vw, vh, {
          ...nearest,
          type: THREE.HalfFloatType,
          format: THREE.RGBAFormat,
        });
      }
      if (volState.target.width !== vw || volState.target.height !== vh) {
        for (const t of [
          volState.target,
          volState.blurTarget,
          ...volState.history,
        ]) {
          t.setSize(vw, vh);
        }
        volState.mobileLinearTarget?.setSize(vw, vh);
        volState.temporalPass.uniforms.resolution.value.set(vw, vh);
        volState.compositePass.uniforms.lowResolution.value.set(vw, vh);
        volState.historyValid = false;
      } else if (
        needMobileLinear &&
        volState.mobileLinearTarget &&
        (volState.mobileLinearTarget.width !== vw ||
          volState.mobileLinearTarget.height !== vh)
      ) {
        volState.mobileLinearTarget.setSize(vw, vh);
      }
    }
    return volState;
  }

  function renderVolumetricPass(volCfg, bufW, bufH, isMobilePath = false) {
    let vw = Math.max(1, Math.round(bufW * 0.25));
    let vh = Math.max(1, Math.round(bufH * 0.25));
    const maxLong = isMobilePath ? MAX_MOBILE_VOL_LONG_EDGE : MAX_VOL_LONG_EDGE;
    const volLong = Math.max(vw, vh);
    if (volLong > maxLong) {
      const k = maxLong / volLong;
      vw = Math.max(1, Math.round(vw * k));
      vh = Math.max(1, Math.round(vh * k));
    }
    const vol = ensureVolumetric(vw, vh, isMobilePath);
    if (!vol) return null;
    if (isMobilePath) {
      fullLinearize.uniforms.tDepth.value = mobileDepthTexture;
      draw(fullLinearize, vol.mobileLinearTarget);
    }
    const activeLinearTex = isMobilePath
      ? vol.mobileLinearTarget.texture
      : linearTarget.texture;
    vol.fogPass.uniforms.tLinear.value = activeLinearTex;
    vol.temporalPass.uniforms.tLinear.value = activeLinearTex;
    vol.blurPass.uniforms.tLinear.value = activeLinearTex;

    const now =
      typeof performance !== "undefined" &&
      typeof performance.now === "function"
        ? performance.now()
        : null;
    if (now !== null) {
      if (vol.lastMs !== null) {
        vol.time += Math.min(0.05, Math.max(0, (now - vol.lastMs) * 0.001));
      }
      vol.lastMs = now;
    } else {
      vol.time += 1 / 60;
    }

    const u = vol.fogPass.uniforms;
    u.cameraWorld.value.copy(camera.matrixWorld);
    u.cameraPos.value.setFromMatrixPosition(camera.matrixWorld);
    u.frame.value = frame;
    u.time.value = vol.time;
    u.strength.value = volCfg.strength;
    u.density.value = volCfg.density;
    u.anisotropy.value = volCfg.anisotropy;
    u.maxDist.value = volCfg.maxDistance;
    u.noiseAmount.value = volCfg.noise;
    const maxSteps = isMobilePath ? MAX_MOBILE_VOL_STEPS : 32;
    u.steps.value = Math.max(
      4,
      Math.min(maxSteps, Math.round(volCfg.steps || 12)),
    );

    const atm = scene.userData?.hmAtmosphere;
    const atmHasHeight = Boolean(
      atm?.enabled && atm?.height && atm.height.x > 0,
    );
    u.heightBase.value =
      volCfg.heightBase != null
        ? volCfg.heightBase
        : atmHasHeight
          ? atm.height.y
          : 0;
    u.heightFalloff.value =
      volCfg.heightFalloff != null
        ? volCfg.heightFalloff
        : atmHasHeight
          ? atm.height.z
          : 0.035;

    const light = contactLight || fallbackVolLight;
    if (light) {
      volLightPos.setFromMatrixPosition(light.matrixWorld);
      if (light.isDirectionalLight) {
        light.target?.updateMatrixWorld?.();
        volLightAim.setFromMatrixPosition(
          light.target ? light.target.matrixWorld : light.matrixWorld,
        );
        volLightPos.sub(volLightAim);
        if (volLightPos.lengthSq() > 1e-8) volLightPos.normalize();
        else volLightPos.set(0.4, 0.7, 0.5).normalize();
        u.lightDir.value.copy(volLightPos);
        u.spotCone.value.set(0, -1, 0, -2);
      } else {
        light.target?.updateMatrixWorld?.();
        volLightAim
          .setFromMatrixPosition(
            light.target ? light.target.matrixWorld : light.matrixWorld,
          )
          .sub(volLightPos);
        if (volLightAim.lengthSq() > 1e-8) volLightAim.normalize();
        else volLightAim.set(0, -1, 0);
        u.lightDir.value.copy(volLightPos);
        u.spotCone.value.set(
          volLightAim.x,
          volLightAim.y,
          volLightAim.z,
          Math.cos(light.angle ?? Math.PI / 4),
        );
      }
      const canShadow = Boolean(
        renderer.shadowMap?.enabled &&
          light.castShadow &&
          light.shadow?.map?.texture &&
          renderer.shadowMap.type !== THREE.VSMShadowMap,
      );
      u.hasShadowMap.value = canShadow ? 1 : 0;
      if (canShadow) {
        u.tShadowMap.value = light.shadow.map.texture;
        u.shadowMatrix.value.copy(light.shadow.matrix);
        const rawBias = Number.isFinite(light.shadow.bias)
          ? light.shadow.bias
          : -0.002;
        u.shadowBias.value = Math.min(-0.0015, rawBias);
      } else {
        u.tShadowMap.value = null;
      }
    } else {
      u.hasShadowMap.value = 0;
      u.tShadowMap.value = null;
      u.lightDir.value.set(0.4, 0.7, 0.5).normalize();
      u.spotCone.value.set(0, -1, 0, -2);
    }

    if (volCfg.color != null) {
      if (volCfg.color.isColor) volSunColor.copy(volCfg.color);
      else volSunColor.set(volCfg.color);
    } else if (light?.color?.isColor) {
      volSunColor.copy(light.color);
      const gain = Math.min(
        2.2,
        Math.max(
          0.35,
          (light.intensity || 1) * (light.isSpotLight ? 0.12 : 0.48),
        ),
      );
      volSunColor.multiplyScalar(gain);
    } else {
      volSunColor.setRGB(1.0, 0.94, 0.85);
    }
    u.sunColor.value.copy(volSunColor);

    if (atm?.enabled && atm?.color?.isColor) {
      volAmbientColor.copy(atm.color);
    } else if (scene.fog?.color?.isColor) {
      volAmbientColor.copy(scene.fog.color);
    } else if (hasAmbientLightColor) {
      volAmbientColor.copy(ambientLightColor);
    } else {
      volAmbientColor.setRGB(0.45, 0.56, 0.72);
    }
    u.ambientColor.value.copy(volAmbientColor);

    draw(vol.fogPass, vol.target);

    const read = vol.history[vol.historyIndex];
    const write = vol.history[1 - vol.historyIndex];
    vol.historyIndex = 1 - vol.historyIndex;
    vol.temporalPass.uniforms.tHistory.value = read.texture;
    vol.temporalPass.uniforms.prevViewProj.value.copy(vol.prevViewProj);
    vol.temporalPass.uniforms.historyValid.value = vol.historyValid ? 1 : 0;
    vol.temporalPass.uniforms.maxDist.value = volCfg.maxDistance;
    draw(vol.temporalPass, write);
    vol.prevViewProj.multiplyMatrices(
      camera.projectionMatrix,
      camera.matrixWorldInverse,
    );
    vol.historyValid = true;

    vol.blurPass.uniforms.tInput.value = write.texture;
    vol.blurPass.uniforms.direction.value.set(1 / vw, 0);
    draw(vol.blurPass, vol.blurTarget);
    vol.blurPass.uniforms.tInput.value = vol.blurTarget.texture;
    vol.blurPass.uniforms.direction.value.set(0, 1 / vh);
    draw(vol.blurPass, vol.target);
    return vol;
  }

  function updateCamera() {
    const p = camera.projectionMatrix.elements;
    const ortho = camera.isOrthographicCamera ? 1 : 0;
    linearize.uniforms.cameraNear.value = camera.near;
    linearize.uniforms.cameraFar.value = camera.far;
    linearize.uniforms.orthographic.value = ortho;
    if (ortho)
      aoPass.uniforms.projInfo.value.set(1 / p[0], 1 / p[5], p[12], p[13]);
    else aoPass.uniforms.projInfo.value.set(1 / p[0], 1 / p[5], p[8], p[9]);
    aoPass.uniforms.orthographic.value = ortho;
    aoPass.uniforms.projScale.value = 0.5 * aoTarget.height * p[5];
  }

  function isSceneToneMapped() {
    if (scene?.userData?.hmToneMapped !== undefined) {
      return Boolean(scene.userData.hmToneMapped);
    }
    const activeProfile =
      options.profile ?? scene?.userData?.hmShadingProfile ?? "default";
    return activeProfile !== "flat" && activeProfile !== "toon";
  }

  function renderSceneWithShadowCadence() {
    const interval = Math.max(
      1,
      Math.round(settings.shadowUpdateInterval || 1),
    );
    const skipShadow =
      interval > 1 &&
      renderer.shadowMap?.enabled &&
      renderer.shadowMap.autoUpdate &&
      !renderer.shadowMap.needsUpdate &&
      shadowFrame % interval !== 0;
    shadowFrame = (shadowFrame + 1) % 4096;
    if (skipShadow) {
      renderer.shadowMap.autoUpdate = false;
      try {
        rawRender(scene, camera);
      } finally {
        renderer.shadowMap.autoUpdate = true;
      }
      return;
    }
    rawRender(scene, camera);
  }

  const renderCamPosScratch = new THREE.Vector3();

  function renderCore() {
    if (scene?.userData && camera) {
      camera.getWorldPosition(renderCamPosScratch);
      let camMeta = scene.userData.__hmCameraPos;
      if (!camMeta) {
        camMeta = { x: 0, y: 0, z: 0, at: 0 };
        scene.userData.__hmCameraPos = camMeta;
      }
      camMeta.x = renderCamPosScratch.x;
      camMeta.y = renderCamPosScratch.y;
      camMeta.z = renderCamPosScratch.z;
      camMeta.at =
        typeof performance === "object" && performance.now
          ? performance.now()
          : Date.now();
    }
    // assets.captureEnvironmentOnce returns a raw cubemap for metallic/water envMap inputs;
    // assigning it to scene.environment globally washes out matte/rough shadows on both PC and mobile.
    if (scene.environment?.userData?.__hmCapturedEnvCube) {
      scene.environment = null;
    }
    ensureSceneWatch();
    if (!aoEnabled) {
      const volCfg = resolveActiveVolumetric();
      const useVolumetric = Boolean(
        volCfg && volCfg.strength > 0.001 && volCfg.density > 1e-5,
      );
      if (useVolumetric !== volWasActive) {
        volWasActive = useVolumetric;
        if (volState) volState.historyValid = false;
      }
      if (
        !isColorGradeActive(colorGrade) &&
        !useVolumetric &&
        !isNprActive(npr)
      ) {
        renderer.setRenderTarget(null);
        const bypassTm =
          !isSceneToneMapped() && renderer.toneMapping !== THREE.NoToneMapping;
        if (bypassTm) {
          const prevTm = renderer.toneMapping;
          renderer.toneMapping = THREE.NoToneMapping;
          try {
            renderSceneWithShadowCadence();
          } finally {
            renderer.toneMapping = prevTm;
          }
        } else {
          renderSceneWithShadowCadence();
        }
        return;
      }
      renderer.getDrawingBufferSize(size);
      const w = Math.max(1, size.x);
      const h = Math.max(1, size.y);
      const target = ensureMobileTarget(w, h);
      scanScene();
      if (useVolumetric) {
        camera.updateMatrixWorld();
        updateCamera();
        scanContactLight();
        frame = (frame + 1) % 4096;
      }
      renderer.setRenderTarget(target);
      renderSceneWithShadowCadence();
      const activeVol = useVolumetric
        ? renderVolumetricPass(volCfg, w, h, true)
        : null;
      const tmMode = isSceneToneMapped()
        ? resolveToneMappingMode(renderer.toneMapping)
        : 0;
      finalPass.uniforms.tColor.value = target.texture;
      finalPass.uniforms.tFullLinear.value = mobileDepthTexture;
      finalPass.uniforms.clearBgDepthThreshold.value = 0.99999;
      finalPass.uniforms.bloomStrength.value = 0;
      finalPass.uniforms.tVol.value = activeVol
        ? activeVol.target.texture
        : null;
      finalPass.uniforms.volEnabled.value = activeVol ? 1 : 0;
      finalPass.uniforms.exposure.value = renderer.toneMappingExposure || 1;
      finalPass.uniforms.toneMappingMode.value = tmMode;
      finalPass.uniforms.toneMapSky.value = hasToneMappedSky ? 1 : 0;
      finalPass.uniforms.encodeSrgb.value =
        renderer.outputColorSpace === THREE.SRGBColorSpace ? 1 : 0;
      syncColorGradeUniforms();
      syncNprUniforms(w, h, true);
      draw(finalPass, null);
      return;
    }
    resize();
    scanScene();
    camera.updateMatrixWorld();
    updateCamera();
    updateFog();
    frame = (frame + 1) % 4096;

    // 1. Whole scene once into Linear HDR HalfFloat target.
    renderer.setRenderTarget(sceneTarget);
    renderSceneWithShadowCadence();

    // 2. Linear depth, HBAO + contact shadows, temporal accumulation, bilateral blur.
    aoPass.uniforms.resolution.value.set(aoTarget.width, aoTarget.height);
    linearize.uniforms.fullTexel.value.set(
      1 / sceneTarget.width,
      1 / sceneTarget.height,
    );
    draw(linearize, linearTarget);
    fullLinearize.uniforms.tDepth.value = depthTexture;
    draw(fullLinearize, fullLinearTarget);
    aoPass.uniforms.frame.value = frame;
    aoPass.uniforms.contactLength.value = settings.contactLength;
    const volCfg = resolveActiveVolumetric();
    const useVolumetric = Boolean(
      volCfg && volCfg.strength > 0.001 && volCfg.density > 1e-5,
    );
    if (useVolumetric !== volWasActive) {
      volWasActive = useVolumetric;
      if (volState) volState.historyValid = false;
    }
    updateContactLight(useVolumetric);
    draw(aoPass, aoTarget);
    const read = historyTargets[historyIndex];
    const write = historyTargets[1 - historyIndex];
    historyIndex = 1 - historyIndex;
    temporalPass.uniforms.tHistory.value = read.texture;
    temporalPass.uniforms.cameraWorld.value.copy(camera.matrixWorld);
    temporalPass.uniforms.prevView.value.copy(prevView);
    temporalPass.uniforms.prevViewProj.value.copy(prevViewProj);
    temporalPass.uniforms.historyValid.value = historyValid ? 1 : 0;
    draw(temporalPass, write);
    prevView.copy(camera.matrixWorldInverse);
    prevViewProj.multiplyMatrices(
      camera.projectionMatrix,
      camera.matrixWorldInverse,
    );
    historyValid = true;
    blurPass.uniforms.tAO.value = write.texture;
    blurPass.uniforms.direction.value.set(1 / aoTarget.width, 0);
    draw(blurPass, blurTarget);
    blurPass.uniforms.tAO.value = blurTarget.texture;
    blurPass.uniforms.direction.value.set(0, 1 / aoTarget.height);
    draw(blurPass, aoTarget);

    if (settings.debug) {
      draw(debugPass, null);
      return;
    }

    // 2.5 Quarter-res volumetric fog & shadow-map light shafts (opt-in; PC <=480px, mobile <=240px).
    const activeVol = useVolumetric
      ? renderVolumetricPass(
          volCfg,
          sceneTarget.width,
          sceneTarget.height,
          false,
        )
      : null;

    // 3. Multiply AO + contact shadow (stencil splits foliage) and composite volumetric shafts into Linear HDR.
    const autoClear = renderer.autoClear;
    renderer.autoClear = false;
    sceneTarget.resolveDepthBuffer = false;
    renderer.setRenderTarget(sceneTarget);
    rawRender(compositeScene, quadCamera);
    if (activeVol) {
      quad.material = activeVol.compositePass;
      rawRender(quadScene, quadCamera);
    }
    sceneTarget.resolveDepthBuffer = true;
    renderer.autoClear = autoClear;

    // 4. 3-level Dual-Kawase selective HDR bloom (when enabled).
    const useBloom = settings.bloom && settings.bloomStrength > 0.001;
    if (useBloom) {
      prefilterPass.uniforms.texelSize.value.set(
        1 / sceneTarget.width,
        1 / sceneTarget.height,
      );
      prefilterPass.uniforms.threshold.value = settings.bloomThreshold;
      draw(prefilterPass, bloomDown[0]);
      for (let i = 1; i < BLOOM_LEVELS; i++) {
        downPass.uniforms.tInput.value = bloomDown[i - 1].texture;
        downPass.uniforms.texelSize.value.set(
          1 / bloomDown[i - 1].width,
          1 / bloomDown[i - 1].height,
        );
        draw(downPass, bloomDown[i]);
      }
      let lowTex = bloomDown[BLOOM_LEVELS - 1].texture;
      let lowW = bloomDown[BLOOM_LEVELS - 1].width;
      let lowH = bloomDown[BLOOM_LEVELS - 1].height;
      for (let i = BLOOM_LEVELS - 2; i >= 0; i--) {
        upPass.uniforms.tLow.value = lowTex;
        upPass.uniforms.tHigh.value = bloomDown[i].texture;
        upPass.uniforms.texelSize.value.set(1 / lowW, 1 / lowH);
        draw(upPass, bloomUp[i]);
        lowTex = bloomUp[i].texture;
        lowW = bloomUp[i].width;
        lowH = bloomUp[i].height;
      }
    }

    // 5. Tone mapping + bounded OKLab color grade + sRGB encoding (+ optional FXAA 3.11 pass).
    const tmMode = isSceneToneMapped()
      ? resolveToneMappingMode(renderer.toneMapping)
      : 0;
    finalPass.uniforms.tColor.value = sceneTarget.texture;
    finalPass.uniforms.tFullLinear.value = fullLinearTarget.texture;
    finalPass.uniforms.clearBgDepthThreshold.value = 50000;
    finalPass.uniforms.bloomStrength.value = useBloom
      ? settings.bloomStrength
      : 0;
    finalPass.uniforms.volEnabled.value = 0;
    finalPass.uniforms.exposure.value = renderer.toneMappingExposure || 1;
    finalPass.uniforms.toneMappingMode.value = tmMode;
    finalPass.uniforms.toneMapSky.value = hasToneMappedSky ? 1 : 0;
    finalPass.uniforms.encodeSrgb.value =
      renderer.outputColorSpace === THREE.SRGBColorSpace ? 1 : 0;
    syncColorGradeUniforms();
    syncNprUniforms(sceneTarget.width, sceneTarget.height, false);

    if (settings.fxaa) {
      if (
        fxaaTarget.width !== sceneTarget.width ||
        fxaaTarget.height !== sceneTarget.height
      ) {
        fxaaTarget.setSize(sceneTarget.width, sceneTarget.height);
        fxaaPass.uniforms.texelSize.value.set(
          1 / sceneTarget.width,
          1 / sceneTarget.height,
        );
      }
      draw(finalPass, fxaaTarget);
      draw(fxaaPass, null);
    } else {
      draw(finalPass, null);
    }
  }

  let warmedUp = false;
  let warmingUp = false;
  let warmupPromise = null;

  function render() {
    if (warmingUp || scene?.userData?.__hmWarmupActive === true) return;
    renderCore();
  }

  async function warmup(opts = {}) {
    if (disposed) return;
    const force = opts?.force === true;
    if (warmedUp && !force) return;
    if (warmupPromise) return warmupPromise;
    const timeoutMs =
      Number.isFinite(Number(opts?.timeoutMs)) && Number(opts.timeoutMs) > 0
        ? Number(opts.timeoutMs)
        : 2500;
    const run = (async () => {
      const gl =
        renderer && typeof renderer.getContext === "function"
          ? renderer.getContext()
          : null;
      if (!gl) {
        warmedUp = true;
        return;
      }

      warmingUp = true;
      const hadWarmupFlag =
        scene?.userData && Object.hasOwn(scene.userData, "__hmWarmupActive");
      const prevWarmupFlag = hadWarmupFlag
        ? scene.userData.__hmWarmupActive
        : undefined;
      if (scene?.userData) scene.userData.__hmWarmupActive = true;

      // 1. Pre-instantiate & temporarily mount pooled one-shot effects (src/effects.js).
      const releases = [];
      const effectHooks =
        typeof globalThis !== "undefined"
          ? globalThis.__HM_EFFECTS_WARMUP__
          : null;
      if (effectHooks && typeof effectHooks[Symbol.iterator] === "function") {
        for (const hook of [...effectHooks]) {
          if (typeof hook !== "function") continue;
          try {
            const rel = hook(scene);
            if (typeof rel === "function") releases.push(rel);
          } catch {}
        }
      }

      // 2. Temporarily reveal hidden renderables, disable frustum culling, and promote zero-count
      //    InstancedMesh LOD buckets to count=1 so hidden pools, off-screen shadow casters, and
      //    currently inactive LOD tiers all compile before gameplay.
      //    NEVER flip Light.visible from false -> true (would compile wrong NUM_*_LIGHTS defines).
      const savedVis = [];
      const savedCull = [];
      const savedInst = [];
      const savedGroups = [];
      const savedVisSet = new Set();
      const savedCullSet = new Set();
      const savedInstMap = new Map();
      const savedGroupsSet = new Set();
      const revealNodeChain = (node) => {
        let cur = node;
        while (cur && cur !== scene) {
          if (cur.isLight || cur.userData?.hmSkipWarmup) return false;
          cur = cur.parent;
        }
        cur = node;
        while (cur && cur !== scene) {
          if (!cur.visible) {
            if (!savedVisSet.has(cur)) {
              savedVisSet.add(cur);
              savedVis.push([cur, cur.visible]);
            }
            cur.visible = true;
          }
          cur = cur.parent;
        }
        return true;
      };
      const revealForWarmup = () => {
        ensureSceneWatch();
        scene.traverse((obj) => {
          if (
            obj === scene ||
            obj.isLight ||
            obj.userData?.hmSkipWarmup ||
            obj.userData?.__hmZPrepassProxy
          )
            return;
          if (obj.isMesh || obj.isPoints || obj.isLine || obj.isSprite) {
            inspectSceneNode(obj);
            if (!revealNodeChain(obj)) return;
            if (obj.frustumCulled !== false) {
              if (!savedCullSet.has(obj)) {
                savedCullSet.add(obj);
                savedCull.push([obj, obj.frustumCulled]);
              }
              obj.frustumCulled = false;
            }
            if (
              obj.isInstancedMesh &&
              obj.instanceMatrix &&
              obj.instanceMatrix.count > 0 &&
              obj.count === 0
            ) {
              let rec = savedInstMap.get(obj);
              if (!rec) {
                const arr = obj.instanceMatrix.array;
                let prevMat0 = null;
                let expectedVer = obj.instanceMatrix.version;
                if (
                  arr &&
                  arr.length >= 16 &&
                  arr[0] === 0 &&
                  arr[5] === 0 &&
                  arr[10] === 0 &&
                  arr[15] === 0
                ) {
                  prevMat0 = arr.slice(0, 16);
                  arr.fill(0, 0, 16);
                  arr[0] = 1;
                  arr[5] = 1;
                  arr[10] = 1;
                  arr[15] = 1;
                  obj.instanceMatrix.needsUpdate = true;
                  expectedVer = obj.instanceMatrix.version;
                }
                rec = [obj, obj.count, prevMat0, expectedVer, false];
                savedInstMap.set(obj, rec);
                savedInst.push(rec);
              } else {
                // Game loop reset count back to 0 during await compileAsync; mark for restore.
                rec[4] = true;
              }
              obj.count = 1;
            }
            // Dynamic trail/ribbon meshes using array materials (`new Mesh(geo, [mat])`) with
            // empty `geo.groups` are skipped entirely by Three.js projectObject() until the first
            // `geo.addGroup(...)` mid-gameplay. Push zero-count warmup stubs so every material slot
            // links its shader & PSO during warmup without drawing any uninitialized vertices.
            const geo = obj.geometry;
            if (
              geo &&
              Array.isArray(obj.material) &&
              obj.material.length > 0 &&
              Array.isArray(geo.groups) &&
              geo.groups.length === 0
            ) {
              let pushed = false;
              for (let mi = 0; mi < obj.material.length; mi++) {
                if (!obj.material[mi]) continue;
                geo.groups.push({
                  start: 0,
                  count: 0,
                  materialIndex: mi,
                  __hmWarmupGroup: true,
                });
                pushed = true;
              }
              if (pushed && !savedGroupsSet.has(geo)) {
                savedGroupsSet.add(geo);
                savedGroups.push(geo);
              }
            }
          }
        });
        // Run one-shot material upgrades (dark-metal clearcoat, envMap, transparent NaN guard)
        // BEFORE atmosphere.prepare() and compileAsync so upgraded materials compile once in parallel
        // instead of invalidating compileAsync shaders synchronously inside Step 4 renderCore().
        try {
          scene.userData?.hmLateEnhance?.run?.(renderer);
        } catch {}
        // Pre-attach atmosphere hooks BEFORE compileAsync so parallel compilation builds the
        // final fogged shader variants instead of un-fogged variants that recompile mid-gameplay.
        try {
          scene.userData?.hmAtmosphere?.prepare?.(scene);
        } catch {}
        scene.updateMatrixWorld(true);
        camera.updateMatrixWorld?.(true);
        syncCutoutZPrepassProxies();
      };

      const prevShadowAuto = renderer.shadowMap?.autoUpdate;
      const prevShadowNeeds = renderer.shadowMap?.needsUpdate;

      try {
        revealForWarmup();

        // 3. Bind the REAL render target & toneMapping that renderCore() will draw into BEFORE
        //    compileAsync so Three.js WebGLPrograms compiles the exact active variant (e.g.
        //    NoToneMapping + LinearSRGBColorSpace for sceneTarget/mobileTarget instead of wasting
        //    an unused AgX + sRGB canvas variant and recompiling everything synchronously in Step 4).
        const prevCompileTarget = renderer.getRenderTarget();
        const prevCompileTm = renderer.toneMapping;
        let compileTarget = null;
        let usedLinearTarget = false;
        if (aoEnabled) {
          resize();
          compileTarget = sceneTarget;
          usedLinearTarget = true;
        } else {
          const volCfg = resolveActiveVolumetric();
          const useVolumetric = Boolean(
            volCfg && volCfg.strength > 0.001 && volCfg.density > 1e-5,
          );
          if (
            isColorGradeActive(colorGrade) ||
            useVolumetric ||
            isNprActive(npr)
          ) {
            renderer.getDrawingBufferSize(size);
            compileTarget = ensureMobileTarget(
              Math.max(1, size.x),
              Math.max(1, size.y),
            );
            usedLinearTarget = true;
          } else if (
            !isSceneToneMapped() &&
            renderer.toneMapping !== THREE.NoToneMapping
          ) {
            renderer.toneMapping = THREE.NoToneMapping;
          }
        }
        renderer.setRenderTarget(compileTarget);
        try {
          // Prefer non-blocking parallel compile (KHR_parallel_shader_compile) bounded by timeoutMs.
          if (typeof renderer.compileAsync === "function") {
            let timer = null;
            try {
              await Promise.race([
                Promise.resolve(renderer.compileAsync(scene, camera)).catch(
                  () => {},
                ),
                new Promise((resolve) => {
                  timer = setTimeout(resolve, timeoutMs);
                }),
              ]);
            } finally {
              if (timer !== null) clearTimeout(timer);
            }
          } else if (typeof renderer.compile === "function") {
            try {
              renderer.compile(scene, camera);
            } catch {}
          }
        } finally {
          renderer.toneMapping = prevCompileTm;
          renderer.setRenderTarget(prevCompileTarget);
        }

        // Re-apply reveals synchronously right before warm-render in case an already-running
        // game loop ticked during await compileAsync and hid looping effect pools again.
        revealForWarmup();

        // 4. Warm-render once through the real scene-renderer pipeline so shadow depth/distance
        //    passes, HDR/MSAA targets, post-process passes, texture uploads, and driver PSOs
        //    all build under the loading overlay instead of during first shot or camera turn.
        shadowFrame = 0;
        if (renderer.shadowMap?.enabled) {
          renderer.shadowMap.needsUpdate = true;
        }
        try {
          renderCore();
          if (scene?.userData) {
            if (usedLinearTarget) scene.userData.__hmLinearWarmed = true;
            if (camera?.layers) {
              scene.userData.__hmWarmupCameraLayers = camera.layers.mask;
            }
          }
        } catch {}
      } finally {
        for (let i = savedInst.length - 1; i >= 0; i--) {
          const [im, prevCount, prevMat0, expectedVer, reRevealed] =
            savedInst[i];
          const matTouched =
            im.instanceMatrix && im.instanceMatrix.version !== expectedVer;
          // Skip restoring if an already-running game loop populated live instances during await compileAsync.
          if (im.count === 1 && (!matTouched || reRevealed)) {
            im.count = prevCount;
          }
          if (prevMat0 && !matTouched && im.instanceMatrix?.array) {
            im.instanceMatrix.array.set(prevMat0, 0);
            im.instanceMatrix.needsUpdate = true;
          }
        }
        for (let i = savedGroups.length - 1; i >= 0; i--) {
          const geo = savedGroups[i];
          if (!Array.isArray(geo.groups)) continue;
          for (let j = geo.groups.length - 1; j >= 0; j--) {
            if (geo.groups[j] && geo.groups[j].__hmWarmupGroup === true) {
              geo.groups.splice(j, 1);
            }
          }
        }
        for (let i = savedCull.length - 1; i >= 0; i--) {
          savedCull[i][0].frustumCulled = savedCull[i][1];
        }
        for (let i = savedVis.length - 1; i >= 0; i--) {
          savedVis[i][0].visible = savedVis[i][1];
        }
        for (const rel of releases) {
          try {
            rel();
          } catch {}
        }
        if (scene?.userData) {
          if (hadWarmupFlag) scene.userData.__hmWarmupActive = prevWarmupFlag;
          else delete scene.userData.__hmWarmupActive;
        }
        historyValid = false;
        if (volState) volState.historyValid = false;
        shadowFrame = 0;
        if (renderer.shadowMap) {
          renderer.shadowMap.autoUpdate = prevShadowAuto;
          renderer.shadowMap.needsUpdate =
            prevShadowAuto === false ? true : Boolean(prevShadowNeeds);
        }
        // Render one clean frame after restoring visibility & LOD state so the canvas & any
        // static shadow map contain zero ghosts from temporarily revealed pools or LOD buckets.
        if (
          !disposed &&
          (savedVis.length > 0 || savedInst.length > 0 || releases.length > 0)
        ) {
          try {
            renderCore();
          } catch {}
          historyValid = false;
          if (volState) volState.historyValid = false;
          shadowFrame = 0;
        }
        warmingUp = false;
        warmedUp = true;
        warmupPromise = null;
      }
    })();
    warmupPromise = run;
    return run;
  }

  const handle = {
    render,
    warmup,
    get ao() {
      return aoEnabled;
    },
    set ao(value) {
      aoEnabled = resolveAo(value);
      historyValid = false;
      if (volState) volState.historyValid = false;
    },
    set(patch = {}) {
      if (patch.level !== undefined) {
        if (!AO_LEVELS[patch.level])
          throw new Error(
            `Unknown AO level "${patch.level}"; use ${Object.keys(AO_LEVELS).join(", ")}`,
          );
        Object.assign(settings, AO_LEVELS[patch.level], { level: patch.level });
      }
      const {
        level: _level,
        foliageZPrepass: _foliageZPrepass,
        colorGrade: nextGrade,
        npr: nextNpr,
        volumetric: nextVolumetric,
        ...rest
      } = patch;
      Object.assign(settings, rest);
      if (patch.shadowUpdateInterval !== undefined) {
        settings.shadowUpdateInterval = Math.max(
          1,
          Math.round(Number(patch.shadowUpdateInterval) || 1),
        );
        shadowFrame = 0;
      }
      if (nextGrade !== undefined) {
        colorGrade = normalizeColorGrade(nextGrade, colorGrade);
        syncColorGradeUniforms();
      }
      if (nextNpr !== undefined) {
        npr = normalizeNpr(nextNpr, npr);
        syncNprUniforms();
      }
      if (nextVolumetric !== undefined) {
        volumetricOverride = normalizeVolumetricOverride(
          nextVolumetric,
          volumetricOverride,
        );
        if (volState) volState.historyValid = false;
      }
      aoPass.uniforms.radius.value = settings.radius;
      aoPass.uniforms.thickness.value = settings.thickness;
      aoPass.uniforms.bias.value = settings.bias;
      compositeOther.uniforms.intensity.value = settings.intensity;
      debugPass.uniforms.intensity.value = settings.intensity;
      compositeFoliage.uniforms.intensity.value = settings.foliageIntensity;
      for (const m of composites) {
        m.uniforms.power.value = settings.power;
        m.uniforms.fadeStart.value = settings.fadeStart;
        m.uniforms.fadeEnd.value = settings.fadeEnd;
      }
      if (patch.ao !== undefined) {
        aoEnabled = resolveAo(patch.ao);
        historyValid = false;
        if (volState) volState.historyValid = false;
      }
    },
    setColorGrade(patch) {
      colorGrade = normalizeColorGrade(
        patch === undefined ? null : patch,
        colorGrade,
      );
      syncColorGradeUniforms();
    },
    setNpr(patch) {
      npr = normalizeNpr(patch === undefined ? null : patch, npr);
      syncNprUniforms();
    },
    get settings() {
      return {
        ...settings,
        colorGrade: { ...colorGrade },
        npr: {
          outline: {
            ...npr.outline,
            distanceFade: [...npr.outline.distanceFade],
          },
          paperGrain: { ...npr.paperGrain },
          vignette: { ...npr.vignette },
        },
        volumetric: volumetricOverride ? { ...volumetricOverride } : null,
        ao: aoEnabled,
      };
    },
    dispose() {
      disposed = true;
      warmupRegistry?.delete(handle);
      if (
        typeof globalThis !== "undefined" &&
        globalThis.__HM_RENDERER__ === renderer
      ) {
        globalThis.__HM_RENDERER__ = null;
      }
      for (const src of [...zpreEntries.keys()]) detachZPrepassMesh(src);
      flushPendingZPrepassDisposals();
      if (zpreRoot.parent) zpreRoot.removeFromParent();
      if (zpreHookInstalled && scene.onBeforeRender === zpreOnBeforeRender) {
        scene.onBeforeRender = prevSceneOnBeforeRender;
      }
      zpreHookInstalled = false;
      for (const node of [...watchedSet]) unwatchSceneNode(node);
      sceneWatcherInstalled = false;
      for (const t of [
        sceneTarget,
        fxaaTarget,
        fullLinearTarget,
        linearTarget,
        aoTarget,
        blurTarget,
        ...historyTargets,
        ...bloomDown,
        ...bloomUp,
      ])
        t.dispose();
      mobileTarget?.dispose();
      mobileDepthTexture?.dispose();
      depthTexture.dispose();
      for (const m of [
        linearize,
        fullLinearize,
        aoPass,
        temporalPass,
        blurPass,
        prefilterPass,
        downPass,
        upPass,
        finalPass,
        fxaaPass,
        ...composites,
      ])
        m.dispose();
      if (volState) {
        volState.target.dispose();
        volState.blurTarget.dispose();
        volState.mobileLinearTarget?.dispose();
        for (const t of volState.history) t.dispose();
        volState.noiseTex.dispose();
        volState.fogPass.dispose();
        volState.temporalPass.dispose();
        volState.blurPass.dispose();
        volState.compositePass.dispose();
        volState = null;
      }
      geometry.dispose();
    },
  };
  Object.defineProperty(handle, "__hmWarmupOrder", {
    value: 0,
    enumerable: false,
  });

  let warmupRegistry = null;
  if (typeof globalThis !== "undefined") {
    if (!globalThis.__HM_WARMUP_RENDERERS__) {
      globalThis.__HM_WARMUP_RENDERERS__ = new Set();
    }
    warmupRegistry = globalThis.__HM_WARMUP_RENDERERS__;
    warmupRegistry.add(handle);
    if (renderer && typeof renderer.render === "function") {
      globalThis.__HM_RENDERER__ = renderer;
    }
  }

  return handle;
}

/**
 * Pure-texture linear HDR planar reflection producer for flat water, rain puddles,
 * and polished wood/stone floors. Handles mirrored camera, Lengyel oblique near-plane
 * clipping, shadow-map suppression, NoToneMapping HDR preservation, PC/mobile scaling,
 * and optional Kawase blur without touching caller shaders.
 *
 * @param {THREE.WebGLRenderer} renderer
 * @param {THREE.Scene} scene
 * @param {object} [options]
 */
export function createPlanarReflection(renderer, scene, options = {}) {
  const resolveEnabled = (value) =>
    value === undefined || value === "auto"
      ? RENDER_TIER === "pc"
      : Boolean(value);
  let enabled = resolveEnabled(options.enabled);
  const isPc = RENDER_TIER === "pc";
  const scale = Math.max(
    0.1,
    Math.min(1, options.resolutionScale ?? (isPc ? 0.4 : 0.25)),
  );
  const maxSize = Math.max(
    64,
    Math.round(options.maxSize ?? (isPc ? 1280 : 512)),
  );
  const clipBias = options.clipBias ?? 0.003;
  const samples = Math.max(0, Math.round(options.samples ?? 0));
  const blurPasses = Math.max(
    0,
    Math.min(3, Math.round(options.blurPasses ?? (isPc ? 2 : 1))),
  );
  const updateInterval = Math.max(1, Math.round(options.updateInterval ?? 2));
  let reflectionFrame = 0;
  let hasRendered = false;

  const gl = renderer.getContext?.();
  const halfFloatOk = Boolean(
    gl &&
      (gl.getExtension("EXT_color_buffer_float") ||
        gl.getExtension("EXT_color_buffer_half_float")),
  );
  const rtType = halfFloatOk ? THREE.HalfFloatType : THREE.UnsignedByteType;
  const rawRender = renderer.__hmRawRender || renderer.render.bind(renderer);
  const maxAniso = Math.min(
    4,
    Math.max(1, renderer.capabilities?.getMaxAnisotropy?.() || 1),
  );

  const renderTarget = new THREE.WebGLRenderTarget(1, 1, {
    type: rtType,
    minFilter: THREE.LinearMipmapLinearFilter,
    magFilter: THREE.LinearFilter,
    generateMipmaps: true,
    anisotropy: isPc ? maxAniso : 1,
    depthBuffer: true,
    stencilBuffer: false,
    resolveDepthBuffer: false,
    resolveStencilBuffer: false,
    samples,
  });

  let blurTargetA = null;
  let blurTargetB = null;
  let blurPass = null;
  let blurGeo = null;
  let blurScene = null;
  let blurCamera = null;
  if (blurPasses > 0) {
    const blurOpts = {
      type: rtType,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      depthBuffer: false,
    };
    blurTargetA = new THREE.WebGLRenderTarget(1, 1, blurOpts);
    blurTargetB = new THREE.WebGLRenderTarget(1, 1, blurOpts);
    blurPass = pass(PLANAR_BLUR_FRAG, {
      tInput: { value: null },
      direction: { value: new THREE.Vector2() },
    });
    blurGeo = new THREE.PlaneGeometry(2, 2);
    const blurQuad = new THREE.Mesh(blurGeo, blurPass);
    blurQuad.frustumCulled = false;
    blurScene = new THREE.Scene();
    blurScene.add(blurQuad);
    blurCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  }

  const planeNormal = new THREE.Vector3(0, 1, 0);
  const planePoint = new THREE.Vector3(0, 0, 0);
  function setPlane(y = 0, normal, point) {
    if (normal && normal.length === 3) {
      planeNormal.set(normal[0], normal[1], normal[2]);
      if (planeNormal.lengthSq() > 1e-8) planeNormal.normalize();
      else planeNormal.set(0, 1, 0);
    } else if (normal === undefined && point === undefined) {
      // Preserve current normal when only y is updated.
    }
    if (point && point.length === 3) {
      planePoint.set(point[0], point[1], point[2]);
    } else {
      planePoint.copy(planeNormal).multiplyScalar(Number.isFinite(y) ? y : 0);
    }
  }
  if (options.normal && options.normal.length === 3) {
    planeNormal.set(options.normal[0], options.normal[1], options.normal[2]);
    if (planeNormal.lengthSq() > 1e-8) planeNormal.normalize();
    else planeNormal.set(0, 1, 0);
  }
  setPlane(options.y ?? 0, undefined, options.point);

  let excluded = Array.isArray(options.exclude) ? [...options.exclude] : [];

  const virtualCamera = new THREE.PerspectiveCamera();
  virtualCamera.userData.hmInternalCamera = true;
  const textureMatrix = new THREE.Matrix4();
  const rotationMatrix = new THREE.Matrix4();
  const cameraWorldPos = new THREE.Vector3();
  const viewVec = new THREE.Vector3();
  const lookAtPos = new THREE.Vector3();
  const targetPos = new THREE.Vector3();
  const reflectorPlane = new THREE.Plane();
  const clipPlane = new THREE.Vector4();
  const qVec = new THREE.Vector4();
  const size = new THREE.Vector2();

  function resize() {
    renderer.getDrawingBufferSize(size);
    let w = Math.max(1, Math.round(size.x * scale));
    let h = Math.max(1, Math.round(size.y * scale));
    const longest = Math.max(w, h);
    if (longest > maxSize) {
      const k = maxSize / longest;
      w = Math.max(1, Math.round(w * k));
      h = Math.max(1, Math.round(h * k));
    }
    if (renderTarget.width !== w || renderTarget.height !== h) {
      renderTarget.setSize(w, h);
      if (blurTargetA && blurTargetB) {
        const bw = Math.max(1, Math.round(w * 0.5));
        const bh = Math.max(1, Math.round(h * 0.5));
        blurTargetA.setSize(bw, bh);
        blurTargetB.setSize(bw, bh);
      }
    }
  }

  function update(camera) {
    if (
      disposed ||
      !enabled ||
      !camera ||
      scene?.userData?.__hmWarmupActive === true
    ) {
      return false;
    }
    camera.updateMatrixWorld();
    cameraWorldPos.setFromMatrixPosition(camera.matrixWorld);
    viewVec.subVectors(planePoint, cameraWorldPos);
    // Camera is on or behind the reflective plane.
    if (viewVec.dot(planeNormal) >= 0) return false;
    if (
      hasRendered &&
      updateInterval > 1 &&
      ++reflectionFrame % updateInterval !== 0
    ) {
      return true;
    }

    resize();

    viewVec.reflect(planeNormal).negate().add(planePoint);
    rotationMatrix.extractRotation(camera.matrixWorld);
    lookAtPos.set(0, 0, -1).applyMatrix4(rotationMatrix).add(cameraWorldPos);
    targetPos
      .subVectors(planePoint, lookAtPos)
      .reflect(planeNormal)
      .negate()
      .add(planePoint);

    virtualCamera.position.copy(viewVec);
    virtualCamera.up
      .set(0, 1, 0)
      .applyMatrix4(rotationMatrix)
      .reflect(planeNormal);
    virtualCamera.lookAt(targetPos);
    virtualCamera.near = camera.near;
    virtualCamera.far = camera.far;
    virtualCamera.layers.mask = camera.layers.mask;
    virtualCamera.updateMatrixWorld();
    virtualCamera.projectionMatrix.copy(camera.projectionMatrix);

    // World-space UV projection matrix (before oblique clip modifies row 3).
    textureMatrix.set(
      0.5,
      0.0,
      0.0,
      0.5,
      0.0,
      0.5,
      0.0,
      0.5,
      0.0,
      0.0,
      0.5,
      0.5,
      0.0,
      0.0,
      0.0,
      1.0,
    );
    textureMatrix.multiply(virtualCamera.projectionMatrix);
    textureMatrix.multiply(virtualCamera.matrixWorldInverse);

    // Eric Lengyel oblique near-plane clipping (perspective cameras).
    if (!camera.isOrthographicCamera) {
      reflectorPlane.setFromNormalAndCoplanarPoint(planeNormal, planePoint);
      reflectorPlane.applyMatrix4(virtualCamera.matrixWorldInverse);
      clipPlane.set(
        reflectorPlane.normal.x,
        reflectorPlane.normal.y,
        reflectorPlane.normal.z,
        reflectorPlane.constant,
      );
      const pe = virtualCamera.projectionMatrix.elements;
      if (
        Math.abs(pe[0]) > 1e-6 &&
        Math.abs(pe[5]) > 1e-6 &&
        Math.abs(pe[14]) > 1e-6
      ) {
        qVec.x = (Math.sign(clipPlane.x) + pe[8]) / pe[0];
        qVec.y = (Math.sign(clipPlane.y) + pe[9]) / pe[5];
        qVec.z = -1.0;
        qVec.w = (1.0 + pe[10]) / pe[14];
        const denom = clipPlane.dot(qVec);
        if (Math.abs(denom) > 1e-6) {
          clipPlane.multiplyScalar(2.0 / denom);
          pe[2] = clipPlane.x;
          pe[6] = clipPlane.y;
          pe[10] = clipPlane.z + 1.0 - clipBias;
          pe[14] = clipPlane.w;
        }
      }
    }

    const hidden = [];
    for (let i = 0; i < excluded.length; i++) {
      const obj = excluded[i];
      if (obj && obj.visible) {
        obj.visible = false;
        hidden.push(obj);
      }
    }

    const prevTarget = renderer.getRenderTarget();
    const prevXr = renderer.xr.enabled;
    const prevShadowAuto = renderer.shadowMap.autoUpdate;
    const prevTm = renderer.toneMapping;
    const prevAutoClear = renderer.autoClear;
    try {
      renderer.xr.enabled = false;
      renderer.shadowMap.autoUpdate = false;
      renderer.toneMapping = THREE.NoToneMapping;
      renderer.autoClear = true;
      renderer.setRenderTarget(renderTarget);
      renderer.state.buffers.depth.setMask(true);
      rawRender(scene, virtualCamera);

      if (blurPasses > 0 && blurPass && blurTargetA && blurTargetB) {
        const bw = blurTargetA.width;
        const bh = blurTargetA.height;
        let src = renderTarget.texture;
        for (let i = 0; i < blurPasses; i++) {
          const r = 1.25 + i * 1.15;
          blurPass.uniforms.tInput.value = src;
          blurPass.uniforms.direction.value.set(r / bw, 0);
          renderer.setRenderTarget(blurTargetA);
          rawRender(blurScene, blurCamera);
          blurPass.uniforms.tInput.value = blurTargetA.texture;
          blurPass.uniforms.direction.value.set(0, r / bh);
          renderer.setRenderTarget(blurTargetB);
          rawRender(blurScene, blurCamera);
          src = blurTargetB.texture;
        }
      }
    } finally {
      renderer.xr.enabled = prevXr;
      renderer.shadowMap.autoUpdate = prevShadowAuto;
      renderer.toneMapping = prevTm;
      renderer.autoClear = prevAutoClear;
      renderer.setRenderTarget(prevTarget);
      if (camera.viewport !== undefined) {
        renderer.state.viewport(camera.viewport);
      }
      for (let i = 0; i < hidden.length; i++) hidden[i].visible = true;
    }
    hasRendered = true;
    return true;
  }

  let disposed = false;
  let warmedUp = false;

  async function warmup(opts = {}) {
    if (disposed || !enabled || warmedUp) return;
    if (!renderer?.getContext?.()) {
      warmedUp = true;
      return;
    }
    warmedUp = true;
    const timeoutMs =
      Number.isFinite(Number(opts?.timeoutMs)) && Number(opts.timeoutMs) > 0
        ? Number(opts.timeoutMs)
        : 2000;
    resize();
    const prevTarget = renderer.getRenderTarget();
    const prevXr = renderer.xr.enabled;
    const prevAutoClear = renderer.autoClear;
    const prevTm = renderer.toneMapping;
    try {
      renderer.xr.enabled = false;
      renderer.autoClear = true;
      renderer.setRenderTarget(renderTarget);
      renderer.clear();
      if (blurPasses > 0 && blurPass && blurTargetA && blurTargetB) {
        const bw = blurTargetA.width;
        const bh = blurTargetA.height;
        blurPass.uniforms.tInput.value = renderTarget.texture;
        blurPass.uniforms.direction.value.set(1.25 / bw, 0);
        renderer.setRenderTarget(blurTargetA);
        rawRender(blurScene, blurCamera);
        blurPass.uniforms.tInput.value = blurTargetA.texture;
        blurPass.uniforms.direction.value.set(0, 1.25 / bh);
        renderer.setRenderTarget(blurTargetB);
        rawRender(blurScene, blurCamera);
      }
      // If the main pass warmed only the direct canvas (AgX + sRGB) path (e.g. ao:false on PC),
      // precompile scene materials for this linear HDR NoToneMapping renderTarget so the first
      // refl.update(camera) near water/ice never triggers a whole-scene recompile.
      if (scene && !scene.userData?.__hmLinearWarmed) {
        const hadWarmupFlag =
          scene.userData && Object.hasOwn(scene.userData, "__hmWarmupActive");
        const prevWarmupFlag = hadWarmupFlag
          ? scene.userData.__hmWarmupActive
          : undefined;
        if (scene.userData) scene.userData.__hmWarmupActive = true;
        try {
          renderer.toneMapping = THREE.NoToneMapping;
          renderer.setRenderTarget(renderTarget);
          if (typeof scene.userData?.__hmWarmupCameraLayers === "number") {
            virtualCamera.layers.mask = scene.userData.__hmWarmupCameraLayers;
          }
          virtualCamera.updateMatrixWorld();
          if (typeof renderer.compileAsync === "function") {
            let timer = null;
            try {
              await Promise.race([
                Promise.resolve(
                  renderer.compileAsync(scene, virtualCamera),
                ).catch(() => {}),
                new Promise((resolve) => {
                  timer = setTimeout(resolve, timeoutMs);
                }),
              ]);
            } finally {
              if (timer !== null) clearTimeout(timer);
            }
          } else if (typeof renderer.compile === "function") {
            renderer.compile(scene, virtualCamera);
          }
          if (scene.userData) scene.userData.__hmLinearWarmed = true;
        } finally {
          if (scene.userData) {
            if (hadWarmupFlag) {
              scene.userData.__hmWarmupActive = prevWarmupFlag;
            } else {
              delete scene.userData.__hmWarmupActive;
            }
          }
        }
      }
    } catch {
      // Fail-open during warmup; first update() will retry if needed.
    } finally {
      renderer.xr.enabled = prevXr;
      renderer.autoClear = prevAutoClear;
      renderer.toneMapping = prevTm;
      renderer.setRenderTarget(prevTarget);
    }
  }

  let warmupRegistry = null;
  const reflHandle = {
    get enabled() {
      return enabled;
    },
    set enabled(value) {
      const next = resolveEnabled(value);
      if (next && !enabled) {
        hasRendered = false;
        reflectionFrame = 0;
      }
      enabled = next;
    },
    get texture() {
      return renderTarget.texture;
    },
    get blurTexture() {
      return blurTargetB ? blurTargetB.texture : renderTarget.texture;
    },
    matrix: textureMatrix,
    update,
    warmup,
    setPlane(y, normal) {
      setPlane(y, normal);
      hasRendered = false;
      reflectionFrame = 0;
    },
    setExclude(objects) {
      excluded = Array.isArray(objects) ? [...objects] : [];
      hasRendered = false;
      reflectionFrame = 0;
    },
    dispose() {
      disposed = true;
      warmupRegistry?.delete(reflHandle);
      renderTarget.dispose();
      blurTargetA?.dispose();
      blurTargetB?.dispose();
      blurPass?.dispose();
      blurGeo?.dispose();
    },
  };
  Object.defineProperty(reflHandle, "__hmWarmupOrder", {
    value: 1,
    enumerable: false,
  });

  if (typeof globalThis !== "undefined") {
    if (!globalThis.__HM_WARMUP_RENDERERS__) {
      globalThis.__HM_WARMUP_RENDERERS__ = new Set();
    }
    warmupRegistry = globalThis.__HM_WARMUP_RENDERERS__;
    warmupRegistry.add(reflHandle);
  }

  return reflHandle;
}

/**
 * Apply an executable LookDev recipe (delivered by render_style) as initial defaults
 * without taking ownership away from Author. Only supplied targets are updated;
 * Author retains full control to adjust sun direction, world-scale fog distances,
 * local lights, colorGrade and NPR settings afterwards.
 */
export function applyLookDev(lookDev, targets = {}) {
  if (!lookDev || typeof lookDev !== "object") return { applied: false };
  const {
    renderer,
    scene,
    view,
    atmosphere,
    sun,
    hemi,
    worldScale = 1,
    applySunPosition = false,
  } = targets;
  const distScale =
    typeof worldScale === "number" &&
    Number.isFinite(worldScale) &&
    worldScale > 0
      ? worldScale
      : 1;

  if (
    renderer &&
    lookDev.lights &&
    typeof lookDev.lights.exposure === "number"
  ) {
    renderer.toneMappingExposure = clampFinite(
      lookDev.lights.exposure,
      0.35,
      2.2,
      renderer.toneMappingExposure ?? 1.1,
    );
  }
  if (sun && lookDev.lights?.sun) {
    const s = lookDev.lights.sun;
    if (s.color !== undefined) sun.color.set(s.color);
    if (typeof s.intensity === "number") {
      sun.intensity = clampFinite(s.intensity, 0, 12, sun.intensity);
    }
    if (
      applySunPosition &&
      Array.isArray(s.position) &&
      s.position.length === 3 &&
      s.position.every(Number.isFinite)
    ) {
      sun.position.set(s.position[0], s.position[1], s.position[2]);
    }
  }
  if (hemi && lookDev.lights?.hemi) {
    const h = lookDev.lights.hemi;
    if (h.sky !== undefined) hemi.color.set(h.sky);
    if (h.ground !== undefined) hemi.groundColor.set(h.ground);
    if (typeof h.intensity === "number") {
      hemi.intensity = clampFinite(h.intensity, 0, 6, hemi.intensity);
    }
  }
  const bgHex =
    lookDev.sky?.horizonColor ?? lookDev.atmosphere?.color ?? undefined;
  if (scene && bgHex !== undefined && !scene.background?.isTexture) {
    scene.background = new THREE.Color(bgHex);
  }
  if (
    atmosphere &&
    typeof atmosphere.set === "function" &&
    lookDev.atmosphere
  ) {
    const a = lookDev.atmosphere;
    const sunDir = sun?.position
      ? sun.position.clone().normalize()
      : new THREE.Vector3(0.4, 0.7, 0.5).normalize();
    const near = clampFinite(a.distance?.near, 0, 2000, 16) * distScale;
    const far = Math.max(
      near + 4,
      clampFinite(a.distance?.far, 4, 4000, 90) * distScale,
    );
    atmosphere.set({
      enabled: a.enabled !== false,
      ...(a.color !== undefined ? { color: a.color } : {}),
      distance: {
        enabled: a.distance?.enabled !== false,
        mode: a.distance?.mode === "exp2" ? "exp2" : "linear",
        near,
        far,
        density: clampFinite(a.distance?.density, 0, 0.12, 0.012) / distScale,
        maxOpacity: clampFinite(a.distance?.maxOpacity, 0, 1, 0.92),
      },
      height: {
        enabled: Boolean(a.height?.enabled),
        base: clampFinite(a.height?.base, -200, 400, 0),
        falloff: clampFinite(a.height?.falloff, 0.005, 1.5, 0.12),
        density: clampFinite(a.height?.density, 0, 0.25, 0.015),
      },
      ...(a.sky?.horizonFade !== undefined
        ? { sky: { horizonFade: clampFinite(a.sky.horizonFade, 2, 85, 22) } }
        : {}),
      sun: {
        enabled: Boolean(a.sun?.enabled),
        direction: [sunDir.x, sunDir.y, sunDir.z],
        ...(a.sun?.color !== undefined ? { color: a.sun.color } : {}),
        strength: clampFinite(a.sun?.strength, 0, 1, 0.3),
        exponent: clampFinite(a.sun?.exponent, 1, 32, 6),
      },
      volumetric: {
        enabled: Boolean(a.volumetric?.enabled),
        strength: clampFinite(a.volumetric?.strength, 0, 3.5, 0.7),
        density: clampFinite(a.volumetric?.density, 0, 0.25, 0.018),
        anisotropy: clampFinite(a.volumetric?.anisotropy, -0.4, 0.92, 0.7),
        maxDistance:
          clampFinite(a.volumetric?.maxDistance, 15, 400, 100) * distScale,
        noise: clampFinite(a.volumetric?.noise, 0, 1, 0.4),
        ...(a.volumetric?.color !== undefined
          ? { color: a.volumetric.color }
          : {}),
      },
    });
  }
  if (view && typeof view.set === "function") {
    const patch = {};
    const r = lookDev.renderer;
    if (r?.ao) {
      if (typeof r.ao.enabled === "boolean")
        patch.ao = r.ao.enabled ? "auto" : false;
      if (["low", "medium", "high"].includes(r.ao.level))
        patch.level = r.ao.level;
      if (typeof r.ao.intensity === "number")
        patch.intensity = clampFinite(r.ao.intensity, 0, 1, 0.65);
      if (typeof r.ao.contact === "boolean") patch.contact = r.ao.contact;
      if (typeof r.ao.contactIntensity === "number")
        patch.contactIntensity = clampFinite(r.ao.contactIntensity, 0, 1, 0.5);
    }
    if (r?.bloom) {
      if (typeof r.bloom.enabled === "boolean") patch.bloom = r.bloom.enabled;
      if (typeof r.bloom.threshold === "number")
        patch.bloomThreshold = clampFinite(r.bloom.threshold, 1.15, 2.5, 1.35);
      if (typeof r.bloom.strength === "number")
        patch.bloomStrength = clampFinite(r.bloom.strength, 0, 1.2, 0.28);
    }
    if (r?.colorGrade) patch.colorGrade = r.colorGrade;
    if (lookDev.npr) patch.npr = lookDev.npr;
    if (Object.keys(patch).length > 0) view.set(patch);
  }
  return { applied: true };
}
