import * as THREE from "three";
// 平台那套 lit 材质。★ 叶片必须走它 ★ 场景里其它一切都套了同一套，叶片自己另用一份材质
// 就会在同一盏灯下亮度色调对不上，看起来不像一个场景——而这种偏差要逐处比对画面才发现。
// 与 asset-runtime.js 同一条 import（那边也是 ../src/visual.js），路径口径一致。
import { applyLitMaterial } from "../src/visual.js";


const WIND_GLSL = "\nattribute vec3 foliageAnchor;\nattribute vec3 foliageAxis;\nuniform float uWindTime;\nuniform float uWindStrength;\nuniform float uWindSpeed;\nuniform float uWindNoiseScale;\nuniform vec2 uWindDirection;\nuniform float uWindFlex;\n\n// Inverse transpose, including non-uniform instance scaling.\nmat3 foliageNormalMatrix(mat3 m) {\n  vec3 a = cross(m[1], m[2]);\n  vec3 b = cross(m[2], m[0]);\n  vec3 c = cross(m[0], m[1]);\n  float d = dot(m[0], a);\n  return abs(d) > 0.000001 ? mat3(a, b, c) / d : mat3(1.0);\n}\n\nfloat hmpWindHash(vec2 p) {\n  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);\n}\nfloat hmpWindNoise(vec2 p) {\n  vec2 cell = floor(p), f = fract(p);\n  vec2 u = f * f * (3.0 - 2.0 * f);\n  return mix(mix(hmpWindHash(cell), hmpWindHash(cell + vec2(1.0, 0.0)), u.x),\n             mix(hmpWindHash(cell + vec2(0.0, 1.0)), hmpWindHash(cell + vec2(1.0, 1.0)), u.x), u.y);\n}\n\nvoid foliageWind(inout vec3 p, inout vec3 n) {\n  mat4 placement = modelMatrix;\n  #ifdef USE_INSTANCING\n    placement = modelMatrix * instanceMatrix;\n  #endif\n  vec3 anchorWorld = (placement * vec4(foliageAnchor, 1.0)).xyz;\n  float t = uWindTime * uWindSpeed;\n  vec2 fieldPosition = anchorWorld.xz * uWindNoiseScale;\n  vec2 advected = (anchorWorld.xz - uWindDirection * t * 1.5) * uWindNoiseScale;\n  float gust = 0.7 * hmpWindNoise(advected) + 0.3 * hmpWindNoise(advected * 2.03 + vec2(11.7, 5.2));\n  float phase = 6.283185 * hmpWindNoise(fieldPosition + vec2(7.4, 19.1));\n  float localRate = mix(0.65, 1.4, hmpWindNoise(fieldPosition * 0.7 + vec2(21.3, 3.7)));\n  float sway = 0.65 * sin(t * localRate + phase) + 0.35 * sin(t * localRate * 1.83 + phase * 1.71);\n  float wave = (0.15 + 1.55 * gust) * sway;\n  vec3 direction = vec3(uWindDirection.x, 0.0, uWindDirection.y);\n  vec3 axis = length(foliageAxis) > 0.001 ? normalize(foliageAxis) : vec3(0.0, 1.0, 0.0);\n  vec3 worldSlope = direction * (uWindStrength * uWindFlex * wave * length(mat3(placement) * axis));\n  vec3 slope = transpose(foliageNormalMatrix(mat3(placement))) * worldSlope;\n  // Affine shear pins the anchor even inside a four-vertex card. Both passes use the same deformation.\n  p += slope * dot(p - foliageAnchor, axis);\n  float determinant = 1.0 + dot(axis, slope);\n  if (abs(determinant) > 0.000001) n -= axis * (dot(slope, n) / determinant);\n}\n";
const WIND_DEFAULTS = {"strength":1,"speed":3,"noiseScale":0.25,"direction":[1,0.3]};
const windUniforms = {
  uWindTime: { value: 0 },
  uWindStrength: { value: WIND_DEFAULTS.strength },
  uWindSpeed: { value: WIND_DEFAULTS.speed },
  uWindNoiseScale: { value: WIND_DEFAULTS.noiseScale },
  uWindDirection: { value: new THREE.Vector2(...WIND_DEFAULTS.direction).normalize() }
};
let manualWindTime = 0;
const windScenes = new WeakSet();
const windShadows = new WeakMap();
const CAST_SHADOW_INSTALLED = Symbol.for('hm.castShadow.installed');
const CAST_SHADOW_INIT = Symbol.for('hm.castShadow.init');
const CAST_SHADOW_VALUE = Symbol.for('hm.castShadow.value');
const CAST_SHADOW_EXPLICIT = Symbol.for('hm.castShadow.explicit');

function installCastShadowTracker() {
  const proto = typeof THREE !== 'undefined' ? THREE?.Object3D?.prototype : undefined;
  if (!proto || proto[CAST_SHADOW_INSTALLED]) return;
  if (Object.getOwnPropertyDescriptor(proto, 'castShadow')) return;
  Object.defineProperty(proto, 'castShadow', {
    configurable: true,
    enumerable: true,
    get() {
      return Boolean(this[CAST_SHADOW_VALUE]);
    },
    set(val) {
      const next = Boolean(val);
      if (!this[CAST_SHADOW_INIT]) {
        this[CAST_SHADOW_INIT] = true;
        this[CAST_SHADOW_VALUE] = next;
        if (next) this[CAST_SHADOW_EXPLICIT] = true;
        return;
      }
      this[CAST_SHADOW_VALUE] = next;
      this[CAST_SHADOW_EXPLICIT] = true;
    },
  });
  proto[CAST_SHADOW_INSTALLED] = true;
}

installCastShadowTracker();

function syncWindTime() {
  const elapsed = typeof window !== 'undefined' ? window.__HM_GAME_LOOP__?.elapsedSeconds : undefined;
  windUniforms.uWindTime.value = Number.isFinite(elapsed) ? elapsed : manualWindTime;
}

export function setWind(options = {}) {
  if (Number.isFinite(options.noiseScale)) windUniforms.uWindNoiseScale.value = Math.max(0, Math.min(20, options.noiseScale));
  if (Number.isFinite(options.strength)) windUniforms.uWindStrength.value = Math.max(0, Math.min(2, options.strength));
  if (Number.isFinite(options.speed)) windUniforms.uWindSpeed.value = Math.max(0, Math.min(5, options.speed));
  const d = options.direction;
  if (Array.isArray(d) && d.length === 2 && d.every(Number.isFinite) && Math.hypot(...d) > 0) {
    windUniforms.uWindDirection.value.set(d[0], d[1]).normalize();
  }
  return getWind();
}

export function getWind() {
  syncWindTime();
  return {
    time: windUniforms.uWindTime.value,
    strength: windUniforms.uWindStrength.value,
    speed: windUniforms.uWindSpeed.value,
    noiseScale: windUniforms.uWindNoiseScale.value,
    direction: windUniforms.uWindDirection.value.toArray()
  };
}

// Legacy/custom loops without elapsedSeconds may call this from update(dt).
export function updateWind(dt) {
  if (Number.isFinite(dt) && dt >= 0) manualWindTime += dt;
  syncWindTime();
}

function windVertex(source) {
  const original = source;
  if (foliageVertexPatches.has(source)) return foliageVertexPatches.get(source);
  if (!source.includes('// HMP_FOLIAGE_WIND')) {
    if (source.includes('HM_FOLIAGE_VERTEX_DECLARATIONS')) {
      source = foliageShaderMarker(source, 'HM_FOLIAGE_VERTEX_DECLARATIONS', WIND_GLSL);
      source = foliageShaderMarker(source, 'HM_FOLIAGE_VERTEX_DEFORM', 'foliageWind(tPos, tNor);');
    } else {
      source = WIND_GLSL + foliageShaderReplace(source, 'vec3 tNor = normal;', 'vec3 tNor = normal;\nfoliageWind(tPos, tNor);');
    }
    source = '// HMP_FOLIAGE_WIND\n' + source;
    source = foliageShaderReplace(source, 'tPos = (instanceMatrix * vec4(position, 1.0)).xyz;', 'tPos = (instanceMatrix * vec4(tPos, 1.0)).xyz;', false);
    source = foliageShaderReplace(source, 'tNor = mat3(instanceMatrix) * normal;', 'tNor = foliageNormalMatrix(mat3(instanceMatrix)) * tNor;', false);
    source = foliageShaderReplace(source, 'vNormal = normalize(mat3(modelMatrix) * tNor);', 'vNormal = normalize(foliageNormalMatrix(mat3(modelMatrix)) * tNor);', false);
  }
  if (foliageShaderMatches(source, 'foliageWind(tPos, tNor);').length !== 1)
    throw Error('foliage material integration: wind hook was not installed');
  return cacheFoliageShader(foliageVertexPatches, original, source);
}

function windShadowVertex(source) {
  return WIND_GLSL + source.replace('#include <begin_vertex>',
    '#include <begin_vertex>\nvec3 foliageShadowNormal = normal;\nfoliageWind(transformed, foliageShadowNormal);');
}

function shadowPair(material) {
  let pair = windShadows.get(material);
  if (pair) return pair;
  const depth = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
  const distance = new THREE.MeshDistanceMaterial();
  for (const shadow of [depth, distance]) {
    shadow.userData.foliageWindShadow = true;
    shadow.onBeforeCompile = function (shader) {
      Object.assign(shader.uniforms, windUniforms, { uWindFlex: material.uniforms.uWindFlex });
      shader.vertexShader = windShadowVertex(shader.vertexShader);
    };
    shadow.customProgramCacheKey = function () { return 'hmp-foliage-wind-v1'; };
  }
  pair = { depth, distance };
  windShadows.set(material, pair);
  material.addEventListener('dispose', function () {
    depth.dispose(); distance.dispose(); windShadows.delete(material);
  });
  return pair;
}

function bindFoliageWindNode(node) {
  if (!node?.isMesh) return false;
  const material = node.material;
  const hasAnchor = Boolean(node.geometry?.getAttribute('foliageAnchor'));
  if (material?.uniforms?.uWindFlex && hasAnchor) {
    const pair = shadowPair(material);
    node.customDepthMaterial = pair.depth;
    node.customDistanceMaterial = pair.distance;
    return true;
  }
  if (node.customDepthMaterial?.userData.foliageWindShadow) node.customDepthMaterial = undefined;
  if (node.customDistanceMaterial?.userData.foliageWindShadow) node.customDistanceMaterial = undefined;
  return hasAnchor;
}

// Runs before Three's shadow pass, also catches new InstancedMesh(geometry, material).
// Only binds materials; vertices and instance matrices remain entirely on the GPU.
export function prepareFoliageWind(scene) {
  syncWindTime();
  scene.traverse(bindFoliageWindNode);
}

export function installFoliageWind(scene) {
  if (!scene?.isScene || windScenes.has(scene)) return;
  windScenes.add(scene);
  // Track foliage-anchored meshes incrementally via childadded/childremoved so per-frame
  // shadow-material sync only touches foliage meshes instead of traversing the entire scene.
  const watched = new WeakMap();
  const trackedFoliage = new Set();
  function watchWind(obj) {
    if (!obj || obj.userData?.__hmZPrepassProxy || watched.has(obj)) return;
    const added = (ev) => watchWind(ev.child);
    const removed = (ev) => unwatchWind(ev.child);
    watched.set(obj, { added, removed });
    obj.addEventListener('childadded', added);
    obj.addEventListener('childremoved', removed);
    if (obj?.isMesh) {
      // 高大乔木/高灌木（>=1.25m）在实例化入场时：若 Author 未显式设置 castShadow（停留在
      // Three.js 构造默认 false），自动兜底开启投影防止树木悬空；若 Author 显式赋过 false
      // （如林冠开天窗、远景树带关阴影），则完全尊重不覆写。低矮地被（<=0.75m）不受影响。
      const fh = obj.geometry?.userData?.hmFoliageHeight;
      if (Number.isFinite(fh) && fh >= 1.25 && !obj.castShadow && !obj[CAST_SHADOW_EXPLICIT]) {
        if (Object.prototype.hasOwnProperty.call(obj, 'castShadow')) {
          obj.castShadow = true;
        } else {
          obj[CAST_SHADOW_VALUE] = true;
        }
      }
    }
    if (bindFoliageWindNode(obj)) trackedFoliage.add(obj);
    for (const child of obj.children) watchWind(child);
  }
  function unwatchWind(obj) {
    const rec = watched.get(obj);
    if (!rec) return;
    obj.removeEventListener('childadded', rec.added);
    obj.removeEventListener('childremoved', rec.removed);
    watched.delete(obj);
    trackedFoliage.delete(obj);
    for (const child of obj.children) unwatchWind(child);
  }
  const previous = scene.onBeforeRender;
  scene.onBeforeRender = function (...args) {
    previous.apply(this, args);
    syncWindTime();
    for (const node of trackedFoliage) {
      if (!bindFoliageWindNode(node)) trackedFoliage.delete(node);
    }
  };
  watchWind(scene);
  syncWindTime();
}



// Cache verified source transforms, never materials or per-plant uniforms.
const foliageFragmentPatches = new Map(), foliageVertexPatches = new Map();
function cacheFoliageShader(cache, source, patched) {
  if (cache.size >= 16) cache.delete(cache.keys().next().value);
  cache.set(source, patched);
  return patched;
}
// Only recognize supported GLSL token shapes; comments/whitespace are not syntax anchors.
function foliageShaderTokens(source) {
  const tokens = [];
  const pattern = /\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|\s+|[A-Za-z_]\w*|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|[^\s]/g;
  for (const match of source.matchAll(pattern)) {
    if (/^(?:\s|\/\/|\/\*)/.test(match[0])) continue;
    tokens.push({ text: match[0], start: match.index, end: match.index + match[0].length });
  }
  return tokens;
}
function foliageShaderMatches(source, needle) {
  const tokens = foliageShaderTokens(source), expected = foliageShaderTokens(needle);
  const matches = [];
  for (let i = 0; i <= tokens.length - expected.length; i++) {
    if (expected.every((token, j) => token.text === tokens[i + j].text))
      matches.push({ start: tokens[i].start, end: tokens[i + expected.length - 1].end });
  }
  return matches;
}
function foliageShaderReplace(source, needle, replacement, required = true) {
  const matches = foliageShaderMatches(source, needle);
  if (required && matches.length !== 1) throw Error('foliage material integration: unsupported or ambiguous shader hook');
  for (const match of matches.reverse()) source = source.slice(0, match.start) + replacement + source.slice(match.end);
  return source;
}
function foliageShaderMarker(source, marker, replacement) {
  const pattern = new RegExp('^[ \\t]*//[ \\t]*' + marker + '[ \\t]*\\r?$', 'gm');
  const matches = [...source.matchAll(pattern)];
  if (matches.length !== 1) throw Error('foliage material integration: missing or ambiguous ' + marker);
  return source.replace(pattern, () => replacement);
}
function foliageOutputParts(source) {
  const tokens = foliageShaderTokens(source);
  const starts = [];
  for (let i = 0; i < tokens.length - 4; i++)
    if (['gl_FragColor', '=', 'vec4', '('].every((value, j) => tokens[i + j].text === value)) starts.push(i);
  if (starts.length !== 1) throw Error('foliage material integration: unsupported fragment output');
  const start = starts[0];
  let depth = 0, comma = -1, end = -1;
  for (let i = start + 4; i < tokens.length; i++) {
    const value = tokens[i].text;
    if (value === '(' || value === '[') depth++;
    if (value === ')' && depth === 0) { end = i; break; }
    if (value === ')' || value === ']') depth--;
    if (value === ',' && depth === 0) {
      if (comma !== -1) throw Error('foliage material integration: fragment output must use vec3 and alpha');
      comma = i;
    }
  }
  if (comma < 0 || end < 0) throw Error('foliage material integration: incomplete fragment output');
  return { rgbStart: tokens[start + 4].start, commaStart: tokens[comma].start, commaEnd: tokens[comma].end, endStart: tokens[end].start };
}
function foliageLegacyOutput(source) {
  const p = foliageOutputParts(source);
  const rgb = source.slice(p.rgbStart, p.commaStart);
  return source.slice(0, p.rgbStart) + 'foliageLitColor(' + rgb + ')' + source.slice(p.commaStart);
}
function foliageAlphaOutput(source) {
  const p = foliageOutputParts(source);
  return source.slice(0, p.commaEnd) + ' hmFoliageAlpha' + source.slice(p.endStart);
}
function verifyFoliageFragment(source) {
  const has = needle => foliageShaderMatches(source, needle).length > 0;
  const color = has('color = foliageLitColor(color);') || has('gl_FragColor = vec4(foliageLitColor(');
  const texel = has('foliageTextureColor(texture2D(') ||
    (has('#define HM_FOLIAGE_TEXEL(value) foliageTextureColor(value)') && has('HM_FOLIAGE_TEXEL(texture2D('));
  const cutout = has('if (hasMap && texture2D(map, vUv).a < uCut) discard;') ||
    (has('hmRawA < uCut') && has('hmFoliageAlpha'));
  if (!has('uniform float uCut;') || !cutout || !color || !texel)
    throw Error('foliage material integration: cutout, colour or texture hook was not installed');
  if (has('vec3 foliageLeafSpecular(') && !has('color += foliageLeafSpecular(n, viewDir, shadow)'))
    throw Error('foliage material integration: leaf specular was declared but not applied');
  if (has('vec3 foliageLeafTranslucency(') && !has('color += foliageLeafTranslucency(albedo, n, viewDir, shadow)'))
    throw Error('foliage material integration: leaf translucency was declared but not applied');
  return source;
}
function patchFoliageFragment(source) {
  const original = source;
  if (foliageFragmentPatches.has(source)) return foliageFragmentPatches.get(source);
  const marker = '// HMP_FOLIAGE_CUTOUT';
  if (source.includes(marker)) return cacheFoliageShader(foliageFragmentPatches, original, verifyFoliageFragment(source));
  // Group normals describe the crown, not the two sides of a leaf card.
  source = foliageShaderReplace(source, 'if (!gl_FrontFacing) { n = -n; }', '', false);
  // Legacy path wraps texture2D directly; it must not redefine the template's HM_FOLIAGE_TEXEL default.
  const declarations = marker + '\n' + "uniform float uCut;\nuniform vec3 uTint;\nuniform float uTintAmount;\nuniform float uMask;\nuniform vec3 uColorA;\nuniform vec3 uColorB;\nuniform float uTextureContrast;\nvec3 foliageTextureColor(vec3 texel) {\n  vec3 c = texel;\n  if (uTextureContrast != 1.0) {\n    float lum = dot(c, vec3(0.2126, 0.7152, 0.0722));\n    float adjusted = max(0.0, 0.18 + (lum - 0.18) * uTextureContrast);\n    c = lum > 0.0001 ? c * (adjusted / lum) : vec3(adjusted);\n  }\n  // Recolor in albedo space BEFORE lighting so tinted/painted foliage receives\n  // true warm-sun vs cool-shadow hue shift, cast shadows, and crown AO (no +0.35 unlit floor).\n  float texLum = dot(c, vec3(0.299, 0.587, 0.114));\n  if (uTintAmount > 0.001) {\n    c = mix(c, uTint * texLum * 1.6, uTintAmount);\n  }\n  if (uMask > 0.001) {\n    vec3 grad = mix(uColorA, uColorB, clamp(vUv.y, 0.0, 1.0));\n    float detail = mix(0.72, 1.18, clamp(sqrt(max(texLum, 0.0)), 0.0, 1.0));\n    c = mix(c, grad * detail, uMask);\n  }\n  return c;\n}\nvec3 foliageLitColor(vec3 color) {\n  return color;\n}\n";
  if (source.includes('HM_FOLIAGE_DECLARATIONS')) {
    source = foliageShaderMarker(source, 'HM_FOLIAGE_DECLARATIONS', declarations + "uniform float uA2C;\nfloat hmFoliageAlpha = 1.0;\nuniform float uLeafSpec;\nuniform float uLeafGloss;\nuniform float uLeafBump;\nfloat foliageLuma(vec3 c) { return sqrt(max(dot(c, vec3(0.2126, 0.7152, 0.0722)), 0.0)); }\nvec3 foliageLeafSpecular(vec3 n, vec3 viewDir, float shadow) {\n  if (uLeafSpec <= 0.0 || !hasMap) return vec3(0.0);\n  float detail = 1.0 - smoothstep(0.03, 0.16, length(fwidth(vUv)));\n  if (detail <= 0.001) return vec3(0.0);\n  vec4 tap = texture2D(map, vUv);\n  float height = foliageLuma(tap.rgb);\n  float relief = foliageLuma(texture2D(map, vUv, 3.0).rgb);\n  float edge = smoothstep(uCut, uCut + max(uCut * 0.4, fwidth(tap.a)), tap.a);\n  vec3 dpdx = dFdx(vWorldPos), dpdy = dFdy(vWorldPos);\n  vec3 r1 = cross(dpdy, n), r2 = cross(n, dpdx);\n  float det = dot(dpdx, r1);\n  float stable = smoothstep(0.0, 0.2, abs(det) / (length(dpdx) * length(dpdy) + 1e-8));\n  vec2 dh = vec2(dFdx(relief), dFdy(relief));\n  dh *= min(1.0, 0.6 / max(length(dh), 1e-5));\n  vec3 grad = sign(det) * (dh.x * r1 + dh.y * r2) * uLeafBump * edge * detail * stable;\n  vec3 nbRaw = abs(det) * n - grad;\n  float nbLen = length(nbRaw);\n  vec3 nb = nbLen > 1e-6 ? nbRaw / nbLen : n;\n  if (dot(nb, viewDir) < 0.0) nb = -nb;\n  float a = max((1.0 - uLeafGloss) * (1.0 - uLeafGloss), 0.02);\n  float NdotV = max(dot(nb, viewDir), 1e-4);\n  vec3 spec = vec3(0.0);\n  mat3 v2w = transpose(mat3(viewMatrix));\n  #if NUM_DIR_LIGHTS > 0\n  for (int i = 0; i < NUM_DIR_LIGHTS; i++) {\n    vec3 l = v2w * directionalLights[i].direction;\n    float NdotL = max(dot(nb, l), 0.0);\n    vec3 hRaw = l + viewDir;\n    float hLen = length(hRaw);\n    vec3 h = hLen > 1e-5 ? hRaw / hLen : nb;\n    vec3 F = min(F_Schlick(vec3(0.06), max(dot(viewDir, h), 0.0)), vec3(0.5));\n    spec += D_GGX(max(dot(nb, h), 0.0), a) * V_SmithGGX(NdotL, NdotV, a) * F * NdotL * directionalLights[i].color / PI * (i == 0 ? mix(0.08, 1.0, shadow) : 1.0);\n  }\n  #endif\n  return min(spec * uLeafSpec, vec3(1.1)) * smoothstep(0.05, 0.3, height) * edge * detail * smoothstep(0.04, 0.32, NdotV);\n}\nuniform float uLeafTranslucency;\nvec3 foliageLeafTranslucency(vec3 albedo, vec3 n, vec3 viewDir, float shadow) {\n  if (uLeafTranslucency <= 0.0) return vec3(0.0);\n  vec3 trans = vec3(0.0);\n  mat3 v2w = transpose(mat3(viewMatrix));\n  #if NUM_DIR_LIGHTS > 0\n  for (int i = 0; i < NUM_DIR_LIGHTS; i++) {\n    vec3 l = v2w * directionalLights[i].direction;\n    float rawDot = dot(n, l);\n    // Gentle wrap across terminator only (rawDot in [-0.45, 0.4]) instead of washing out full shadow side.\n    float wrapFill = max(0.0, (rawDot + 0.45) / 1.45 - max(rawDot, 0.0)) * 0.24;\n    float canopyBounce = 0.045 * (1.0 - max(rawDot, 0.0));\n    vec3 backRaw = -l + n * 0.35;\n    float backLen = length(backRaw);\n    vec3 backL = backLen > 1e-5 ? backRaw / backLen : -l;\n    float backScatter = pow(clamp(dot(viewDir, backL), 0.0, 1.0), 2.6) * 0.42;\n    // Respect cast shadows strongly (0.15 floor instead of 0.55) so foliage visibly receives shadows.\n    float shGate = (i == 0) ? mix(0.15, 1.0, shadow) : 1.0;\n    vec3 leafFilter = albedo * (vec3(0.95, 1.08, 0.78) * 0.55 + vec3(0.45));\n    trans += leafFilter * (directionalLights[i].color / PI) * (wrapFill + canopyBounce + backScatter) * shGate;\n  }\n  #endif\n  return min(trans * uLeafTranslucency, albedo * 0.9 + vec3(0.08));\n}\n#define HM_FOLIAGE_TEXEL(value) foliageTextureColor(value)\n");
    source = foliageShaderMarker(source, 'HM_FOLIAGE_ALPHA',
      '#ifndef HM_ZPREPASS_COLOR\n' +
      '  if (hasMap) {\n' +
      '    float hmRawA = texture2D(map, vUv).a;\n' +
      '    if (uA2C > 0.5 && uCut > 0.001) {\n' +
      '      hmFoliageAlpha = clamp((hmRawA - uCut) / max(fwidth(hmRawA), 0.0001) + 0.5, 0.0, 1.0);\n' +
      '      if (hmFoliageAlpha <= 0.001) discard;\n' +
      '    } else if (hmRawA < uCut) discard;\n' +
      '  }\n' +
      '  #endif');
    // 透射在改色前加，随 tint/mask 一起染成对应季相叶色；高光在改色后加，避免被叶色染脏。
    // flat/toon 按 hmStyleLighting 缩放透射，叶面高光随 hmStyleSpecular 自动关闭。
    const lightingGate = source.includes('uniform float hmStyleLighting;') ? ' * hmStyleLighting' : '';
    const styleGate = source.includes('uniform float hmStyleSpecular;') ? ' * hmStyleSpecular' : '';
    source = foliageShaderMarker(source, 'HM_FOLIAGE_COLOR', 'color += foliageLeafTranslucency(albedo, n, viewDir, shadow)' + lightingGate + ';\n  color = foliageLitColor(color);\n  color += foliageLeafSpecular(n, viewDir, shadow)' + styleGate + ';');
    source = foliageAlphaOutput(source);
  } else {
    source = foliageShaderReplace(source, 'texture2D(map, vUv).rgb', 'foliageTextureColor(texture2D(map, vUv).rgb)');
    source = foliageLegacyOutput(source);
    source = foliageShaderReplace(source, 'void main() {', declarations + '\nvoid main() {\n#ifndef HM_ZPREPASS_COLOR\nif (hasMap && texture2D(map, vUv).a < uCut) discard;\n#endif');
  }
  return cacheFoliageShader(foliageFragmentPatches, original, verifyFoliageFragment(source));
}


/** 确定性伪随机：同一 seed 同一株，否则每次刷新植物都在变形。 */
function rng(seed) {
  let s = (Math.round(seed) || 1) >>> 0;
  return function () {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    return s / 4294967296;
  };
}

/** 合并竖向叶片与较小的陡倾顶片；用分散小片补俯视覆盖，避免出现连续硬顶面。 */
function weldCards(input) {
  const pos = [], nor = [], uv = [], idx = [], anchors = [], windAxes = [];
  const crownH = input.crownH;
  // 球面法线的簇心，略高于冠中心（上半更受光）。
  const cy = input.base + crownH * 0.55;
  // 法线竖向压扁的系数。1 = 纯球面法线（老行为）。
  //
  // ★ 为什么要能压 ★ 球面法线的簇心在冠的 55% 高处，于是**冠下半的卡片法线朝下**——主光在上
  // 时那一片叶子明显发黑，看起来像树里挂了一团阴影，而不是叶子。真实植被的做法是法线朝外、
  // 但竖向收窄，让所有叶片主要朝侧上方受光。
  const flat = input.normalFlatten === undefined ? 1 : input.normalFlatten;
  const push = function (x, y, z, u, v) {
    pos.push(x, y, z);
    uv.push(u, v);
    const dx = x, dy = (y - cy) * flat, dz = z;
    const l = Math.hypot(dx, dy, dz) || 1;
    nor.push(dx / l, dy / l, dz / l);
  };
  const quad = function (anchor, axis = [0, 1, 0]) {
    const b = pos.length / 3 - 4;
    idx.push(b, b + 1, b + 2, b, b + 2, b + 3);
    const root = anchor || [(pos[b * 3] + pos[(b + 1) * 3]) / 2, pos[b * 3 + 1], (pos[b * 3 + 2] + pos[(b + 1) * 3 + 2]) / 2];
    for (let i = 0; i < 4; i++) {
      anchors.push(root[0], root[1], root[2]);
      windAxes.push(axis[0], axis[1], axis[2]);
    }
  };
  const rand = input.rand;

  const addTier = function (t) {
    for (let i = 0; i < t.n; i++) {
      // 均分朝向 + 一点抖动：整齐排布在成片时会显出规律。
      const a = (t.yaw0 || 0) + (Math.PI * i) / t.n + (rand() - 0.5) * 0.25;
      const ca = Math.cos(a), sa = Math.sin(a);
      // 第一张固定轮廓，其余只向内抖动，防止突破声明边界。
      const first = t.exact !== false && i === 0;
      // 第一张不参与散布，保证至少一张卡片接地。
      let ox = 0, oz = 0, oy = 0;
      if (!first && ((t.scatterR || 0) > 0 || (t.scatterH || 0) > 0)) {
        const ang = rand() * Math.PI * 2;
        // sqrt 保证面上均匀；高度偏上一点（叶子集中在冠的上半）。
        const rr = Math.sqrt(rand()) * (t.scatterR || 0);
        ox = Math.cos(ang) * rr;
        oz = Math.sin(ang) * rr;
        oy = Math.pow(rand(), 0.7) * (t.scatterH || 0);
      }
      const hh = t.ch * (first ? 1 : 0.86 + rand() * 0.14);
      const hw = (t.cw / 2) * (first ? 1 : 0.86 + rand() * 0.14);
      // ★ 往外倾 ★ 顶边绕底边朝**片外**倾。顶点仍精确落在 base+hh，所以声明的盒子不被顶破
      // （只是片自身长一点、纹理略拉伸）。
      const p = first ? 0 : (i % 2 ? 1 : -1) * t.pitch;
      // 将外探量限制为叶冠半宽的 40%，避免大倾角撑破轮廓。
      const leanCap = (t.cw / 2) * 0.4;
      const lean = Math.max(-leanCap, Math.min(leanCap, hh * Math.tan(p)));
      const rot = function (x, z) { return [x * ca + z * sa, -x * sa + z * ca]; };
      const r0 = rot(-hw, 0), r1 = rot(hw, 0), rp = rot(0, lean);
      const by = t.base + oy;
      push(r0[0] + ox, by, r0[1] + oz, 0, 0);
      push(r1[0] + ox, by, r1[1] + oz, 1, 0);
      push(r1[0] + ox + rp[0], by + hh, r1[1] + oz + rp[1], 1, 1);
      push(r0[0] + ox + rp[0], by + hh, r0[1] + oz + rp[1], 0, 1);
      quad();
    }
  };

  const finish = function () {
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute("normal", new THREE.Float32BufferAttribute(nor, 3));
    g.setAttribute("uv", new THREE.Float32BufferAttribute(uv, 2));
    g.setAttribute("foliageAnchor", new THREE.Float32BufferAttribute(anchors, 3));
    g.setAttribute("foliageAxis", new THREE.Float32BufferAttribute(windAxes, 3));
    g.userData.foliageWindFlex = input.windFlex === undefined ? 0.16 : input.windFlex;
    g.setIndex(idx);
    return g;
  };

  // 部件图的纵轴是枝条的生长轴，不是世界 Y。根端接实枝，绕枝轴交叉，整冠片仍走原路径。
  if (input.layout === 'branches' && input.tips?.length) {
    const count = input.cards + (input.topCard ? input.topCards : 0);
    for (let i = 0; i < count; i++) {
      const tip = input.tips[i % input.tips.length];
      const root = new THREE.Vector3(...tip.from);
      const axis = new THREE.Vector3(...tip.pos).sub(root);
      const branchLength = axis.length();
      if (branchLength < 1e-5) axis.set(0, 1, 0); else axis.divideScalar(branchLength);
      const reference = Math.abs(axis.y) > 0.9 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 1, 0);
      const side = reference.clone().addScaledVector(axis, -reference.dot(axis)).normalize();
      // 后续卡片沿同一枝轴转动，形成有厚度的叶簇；不增加卡片额度。
      side.applyAxisAngle(axis, Math.floor(i / input.tips.length) * 1.5708 + Math.sin(i * 2.39996) * 0.2);
      const length = Math.min(input.ch, Math.max(0.1, branchLength * 1.45));
      const width = Math.min(input.cw, length * input.textureAspect);
      const offsets = [
        side.clone().multiplyScalar(-width / 2), side.clone().multiplyScalar(width / 2),
        side.clone().multiplyScalar(width / 2).addScaledVector(axis, length),
        side.clone().multiplyScalar(-width / 2).addScaledVector(axis, length)
      ];
      // 只缩当前卡片、保持根端连接；不能单独平移整冠，否则叶簇与树枝再次脱开。
      let fit = 1;
      const lo = [-input.boxW / 2, 0, -input.boxW / 2], hi = [input.boxW / 2, input.topY, input.boxW / 2];
      for (const offset of offsets) for (let j = 0; j < 3; j++) {
        const delta = offset.getComponent(j);
        if (Math.abs(delta) > 1e-8) fit = Math.min(fit, ((delta > 0 ? hi[j] : lo[j]) - root.getComponent(j)) / delta);
      }
      fit = Math.max(0, fit);
      for (let j = 0; j < 4; j++) {
        const p = offsets[j].multiplyScalar(fit).add(root);
        push(p.x, p.y, p.z, j === 1 || j === 2 ? 1 : 0, j >= 2 ? 1 : 0);
      }
      quad(root.toArray(), axis.toArray());
    }
    return finish();
  }

  /**
   * ★ 用满卡片额度的锚点摆法 ★ 与下面那条「一锚点一张」的差别是本质的：
   * 那一条把 input.cards / input.topCards **整组丢掉**，实际张数等于锚点数——额度里剩下的面数
   * 既没画成叶子、也没退回预算池，而规格里仍按额度记账。这里反过来：锚点决定叶子长在**哪**，
   * 额度决定摆**几张**，一个锚点上叠几张互相错开的片才成团（单张薄片在侧面看就是一块板）。
   */
  const addAnchorCards = function (t) {
    const anchors = t.anchors;
    const n = anchors.length;
    // 自下而上排一遍：顶片只发给高处的锚点（俯视挡洞是它存在的理由）。
    const order = [];
    for (let i = 0; i < n; i++) order.push(i);
    order.sort(function (a, b) { return anchors[a].pos[1] - anchors[b].pos[1]; });

    const place = function (idx, layer, count, sizeK, pitch) {
      const a = anchors[idx];
      const tp = a.pos;
      // scale 只做相对变化（粗枝顶大簇），绝对尺寸由 baseW/baseH 定。
      const k = Math.max(0.6, Math.min(1.35, (a.scale === undefined ? 0.5 : a.scale) / 0.5)) * sizeK;
      // 同一锚点上的第 layer 张：绕黄金角错开，不共面才成团。
      const yaw = idx * 2.39996 + layer * 1.1 + (rand() - 0.5) * 0.4;
      const ca = Math.cos(yaw), sa = Math.sin(yaw);
      const hw = (t.baseW * k) / 2;
      const topY = t.topY === undefined ? Infinity : t.topY;
      // 卡片中心对着锚点：底边下探 0.45、顶边上探 0.55。所以顶边 = tp.y + 0.55·hh，
      // ★ 按它反解出 hh 的上限 ★ 原式（topY - tp.y + baseH·k·0.5）算的是别的东西，
      // 顶上那一圈锚点的卡片会漏出声明盒子一截（实测 anchors-full 的松树顶端就在框外）。
      let hh = Math.min(t.baseH * k, Math.max(0, (topY - tp[1]) / 0.55));
      if (hh < 1e-4) return;
      const y0 = Math.max(0, tp[1] - hh * 0.45);
      // 同一锚点的后续几张略微收小并往里坐，避免边缘齐平（齐平的几张看着像一块板）。
      const inset = layer === 0 ? 0 : hw * 0.18 * (layer % 2 ? 1 : -1);
      const lean = Math.max(-hw * 0.4, Math.min(hw * 0.4, hh * Math.tan(pitch || 0)));
      const rot = function (x, z) { return [x * ca + z * sa, -x * sa + z * ca]; };
      const r0 = rot(-hw + inset, 0), r1 = rot(hw + inset, 0), rp = rot(0, lean);
      push(tp[0] + r0[0], y0, tp[2] + r0[1], 0, 0);
      push(tp[0] + r1[0], y0, tp[2] + r1[1], 1, 0);
      push(tp[0] + r1[0] + rp[0], y0 + hh, tp[2] + r1[1] + rp[1], 1, 1);
      push(tp[0] + r0[0] + rp[0], y0 + hh, tp[2] + r0[1] + rp[1], 0, 1);
      quad(tp);
    };

    // 竖片：额度轮流发给所有锚点，第二轮起在同一锚点上叠。
    for (let i = 0; i < t.cards; i++) {
      place(order[i % n], Math.floor(i / n), t.cards, 1, 0);
    }
    // 顶片：只发给上面那 40% 的锚点，小一号、陡倾。
    const hiFrom = Math.max(0, n - Math.max(1, Math.round(n * 0.4)));
    const hi = order.slice(hiFrom);
    for (let i = 0; i < t.topCards; i++) {
      place(hi[i % hi.length], Math.floor(i / hi.length) + 1, t.topCards, t.conical ? 0.45 : 0.6, t.topPitch);
    }
  };

  const fullAnchors = input.layout === "anchors-full" || input.layout === "anchors-lit"
    || input.layout === "anchors-dense" || input.layout === "anchors-crown";
  if (fullAnchors && Array.isArray(input.tips) && input.tips.length > 0) {
    addAnchorCards({
      anchors: input.tips,
      baseW: input.tipCard ? input.tipCard.w : input.cw,
      baseH: input.tipCard ? input.tipCard.h : input.ch,
      cards: input.cards, topCards: input.topCard ? input.topCards : 0,
      conical: input.conical, topPitch: ((input.conical ? -42 : 60) * Math.PI) / 180,
      topY: input.topY
    });
    return finish();
  }

  // ★ 有枝梢就长在枝梢上 ★ 树干递归分枝之后叶子必须跟枝对上，否则骨架再讲究，叶子还是浮在
  // 冠体积里的一坨，白写。每个枝梢摆一张卡片（大小按 tip.scale），顶不许超过声明总高。
  if (input.layout === "anchors" && Array.isArray(input.tips) && input.tips.length > 0) {
    const baseW = input.tipCard ? input.tipCard.w : input.cw;
    const baseH = input.tipCard ? input.tipCard.h : input.ch;
    for (let i = 0; i < input.tips.length; i++) {
      const t = input.tips[i];
      const tp = t.pos || [0, input.base, 0];
      // scale 只做**相对**变化（粗枝顶大簇），绝对尺寸由 tipCard 定。
      const k = Math.max(0.6, Math.min(1.35, (t.scale === undefined ? 0.5 : t.scale) / 0.5));
      const a = (Math.PI * i) / input.tips.length + (rand() - 0.5) * 0.5;
      const ca = Math.cos(a), sa = Math.sin(a);
      const hw = (baseW * k) / 2;
      // 卡片中心对着枝梢：底边下探、顶边上探。★ 底边不许探到地下 ★
      const topY = input.topY === undefined ? Infinity : input.topY;
      const hh = Math.min(baseH * k, topY - tp[1] + baseH * k * 0.5);
      const y0 = Math.max(0, tp[1] - hh * 0.45);
      const rot = function (x, z) { return [x * ca + z * sa, -x * sa + z * ca]; };
      const r0 = rot(-hw, 0), r1 = rot(hw, 0);
      push(tp[0] + r0[0], y0, tp[2] + r0[1], 0, 0);
      push(tp[0] + r1[0], y0, tp[2] + r1[1], 1, 0);
      push(tp[0] + r1[0], y0 + hh, tp[2] + r1[1], 1, 1);
      push(tp[0] + r0[0], y0 + hh, tp[2] + r0[1], 0, 1);
      quad(tp);
    }
    // 枝梢模式下不再做分层散布：枝梢本身就是分布。
    return finish();
  }

  addTier({
    n: input.cards, cw: input.cw, ch: input.ch, base: input.base, pitch: input.pitch,
    scatterR: input.scatterR, scatterH: input.scatterH
  });

  if (input.topCard) {
    // 第二层顶部夹在叶冠以内，避免超出声明高度。
    const at = Math.min(input.topAt, 0.6);
    // 锥形的顶片要更小更收（那个高度上剪影已经很窄了），阔叶/灌木的可以张开些。
    const k = input.conical ? 0.34 : 0.55;
    const tp = ((input.conical ? -42 : 60) * Math.PI) / 180;
    const tch = Math.min(input.ch * 0.5, crownH * (1 - at));
    addTier({
      n: input.topCards, cw: input.cw * k, ch: tch, base: input.base + crownH * at,
      pitch: tp, yaw0: 0.7, exact: false,
      scatterR: Math.max(0, (input.scatterR || 0) * 0.7),
      scatterH: Math.max(0, crownH * (1 - at) - tch)
    });
  }

  return finish();
}

// 透明轮廓属于材质本身，不能只挂 onBeforeCompile（Material.clone 不复制回调）。
const FOLIAGE_UNIFORMS = ['uCut', 'uTint', 'uTintAmount', 'uMask', 'uColorA', 'uColorB', 'uTextureContrast', 'uLeafSpec', 'uLeafGloss', 'uLeafBump', 'uLeafTranslucency']

function foliageUniformHandles(mat) {
  mat.userData.foliage = Object.fromEntries(FOLIAGE_UNIFORMS.map((key) => [key, mat.uniforms[key]]))
  return mat.userData.foliage
}

const contextMsaa = new WeakMap()
function hasCanvasMsaa(renderer) {
  const gl = renderer?.getContext?.()
  if (!gl) return false
  if (!contextMsaa.has(gl)) {
    const attrs = gl.getContextAttributes?.()
    let samples = 0
    if (attrs?.antialias && !attrs?.alpha) {
      try {
        const prev = gl.getParameter(gl.FRAMEBUFFER_BINDING)
        samples = prev === null ? (gl.getParameter(gl.SAMPLES) || 0) : 4
      } catch { samples = 4 }
    }
    contextMsaa.set(gl, samples >= 2)
  }
  return contextMsaa.get(gl)
}

// map/alphaTest 保留标准裁剪入口；风动的 depth/distance 材质在阴影 pass 前自动绑定。
class FoliageMaterial extends THREE.ShaderMaterial {
  get map() { return this.uniforms?.map?.value ?? null }
  set map(value) { this.uniforms.map = { value } }
  get alphaTest() { return this.uniforms?.uCut?.value ?? super.alphaTest }
  set alphaTest(value) {
    super.alphaTest = value
    if (this.uniforms?.uCut) this.uniforms.uCut.value = value
  }

  onBeforeRender(renderer) {
    if (!this.uniforms?.uA2C) return
    const rt = renderer?.getRenderTarget?.()
    const msaa = rt ? (rt.samples || 0) >= 2 : hasCanvasMsaa(renderer)
    this.uniforms.uA2C.value = msaa ? 1 : 0
  }

  copy(source) {
    super.copy(source)
    // 颜色/阈值独立，但贴图共享；每个配色桶不应重复创建 GPU 纹理。
    for (const [key, uniform] of Object.entries(source.uniforms)) {
      if (uniform.value?.isTexture) this.uniforms[key].value = uniform.value
      if (windUniforms[key]) this.uniforms[key] = windUniforms[key]
    }
    if (this.uniforms.uCut) foliageUniformHandles(this)
    return this
  }
}

// 顺序仍为：建几何 → applyLitMaterial → makeCutout。重复调用不重复注入 GLSL。
export function makeCutout(mesh, { cut = 0.5, tint = null, tintAmount = 0, mask = false, colorA = 0x2f6b2a, colorB = 0x7fb04a, textureContrast = 1 } = {}) {
  const original = mesh.material
  if (!original?.isShaderMaterial) throw new Error('makeCutout requires the lit ShaderMaterial; call applyLitMaterial first')
  const fragment = patchFoliageFragment(original.fragmentShader)
  const mat = original instanceof FoliageMaterial ? original : new FoliageMaterial().copy(original)
  mat.fragmentShader = fragment
  mat.side = THREE.DoubleSide
  // map 和阈值交给标准阴影流程；颜色 pass 在 MSAA 目标上自动启用硬件 Alpha-to-Coverage 抗闪烁。
  mat.transparent = false
  mat.alphaToCoverage = true
  Object.assign(mat.uniforms, {
    uCut: { value: cut },
    uA2C: { value: 0 },
    uTint: { value: new THREE.Color(tint ?? 0xffffff) },
    uTintAmount: { value: tint ? tintAmount : 0 },
    uMask: { value: mask ? 1 : 0 },
    uColorA: { value: new THREE.Color(colorA) },
    uColorB: { value: new THREE.Color(colorB) },
    uTextureContrast: { value: Number.isFinite(textureContrast) ? Math.max(0, Math.min(2, textureContrast)) : 1 },
    // 叶面蜡质高光：强度 2 是柔和光泽，拉到 6 以上叶尖开始出亮点。flat/toon 风格下自动关。
    uLeafSpec: { value: 2 },
    uLeafGloss: { value: 0.35 },
    uLeafBump: { value: 1.5 },
    // 叶冠内部包裹散射与背光透射：柔和过渡明暗交界并保留逆光边缘透亮，同时尊重投射阴影。
    uLeafTranslucency: { value: 0.52 },
  })
  // 叶片基础粗糙度兜底 >= 0.82（蜡质光泽由 foliageLeafSpecular 单独控制），
  // 避免低粗糙度叶片卡触发刺眼白斑 GGX / 环境反射。
  if (mat.uniforms?.matRoughness && mat.uniforms.matRoughness.value < 0.82) {
    mat.uniforms.matRoughness.value = 0.82
  }
  mat.alphaTest = cut
  if (mesh.geometry.getAttribute('foliageAnchor')) {
    mat.vertexShader = windVertex(original.vertexShader)
    Object.assign(mat.uniforms, windUniforms)
    mat.uniforms.uWindFlex ??= { value: mesh.geometry.userData.foliageWindFlex ?? 0.16 }
    // 留出最大风幅的裁剪余量，静态包围盒与声明尺寸不变。
    if (!mesh.geometry.userData.foliageWindBounds) {
      const p = mesh.geometry.getAttribute('position'), a = mesh.geometry.getAttribute('foliageAnchor')
      let reach = 0
      const axis = mesh.geometry.getAttribute('foliageAxis')
      for (let i = 0; i < p.count; i++) reach = Math.max(reach, Math.abs(axis
        ? (p.getX(i)-a.getX(i))*axis.getX(i)+(p.getY(i)-a.getY(i))*axis.getY(i)+(p.getZ(i)-a.getZ(i))*axis.getZ(i)
        : p.getY(i)-a.getY(i)))
      mesh.geometry.computeBoundingSphere()
      mesh.geometry.boundingSphere.radius += reach * mat.uniforms.uWindFlex.value * 3.4
      mesh.geometry.userData.foliageWindBounds = true
    }
  }
  foliageUniformHandles(mat)
  mat.needsUpdate = true
  mesh.material = mat
  prepareFoliageWind(mesh)
  return mesh
}

/**
 * 惰性隔离：让这一株**独占**自己的叶片材质。
 *
 * ★ 不隔离的话「一片林子从绿渐变到红」根本做不到 ★ cloneFoliage 按引用共享材质（一株只解码
 * 一次贴图、只建一份几何，第 N 个实例几乎免费——那份缓存就是这么来的），于是改一个
 * 实例的 uniform 会染到**同一 seed 的所有实例**。而逐株换色恰恰是这套 shader 存在的理由。
 *
 * 代价只在真的改色时才付：一份额外的材质对象 + 一次 uniform 上传。**编译结果仍然共享**
 * （customProgramCacheKey 相同），几何与贴图也照旧共享，所以这不是「退回每株重建」。
 * map/alphaTest 随材质保留，风动阴影同步绑定当前材质的参数。
 */
function ownFoliageMaterial(node) {
  // FoliageMaterial.clone() 独立克隆颜色 uniforms 并共享 Texture；fragmentShader 是字符串、
  // 已经带着注入过的那一段——所以这里**不能**再注入一次，只需把句柄重挂到克隆出的那组 uniform 上。
  const owned = node.material.clone();
  const uniforms = foliageUniformHandles(owned);
  owned.userData.foliageOwned = true;
  node.material = owned;
  return uniforms;
}

/**
 * 逐个叶片材质应用改色。
 *
 * ★ 只作用于叶片，不碰树干 ★ 判据是「材质上有没有 userData.foliage」——只有本模块挂它，
 * 而它只挂在叶片上。按 mesh 名字匹配是第二份真相（改一处几何命名就静默失效）。
 */
function eachFoliageUniforms(root, visit) {
  let count = 0;
  root.traverse(function (node) {
    if (!node.material || !node.material.userData || !node.material.userData.foliage) return;
    // 第一次改色时把材质从共享池里摘出来，之后直接改自己那份。
    const uniforms = node.material.userData.foliageOwned === true
      ? node.material.userData.foliage
      : ownFoliageMaterial(node);
    if (visit(uniforms) !== false) count += 1;
  });
  return count > 0;
}

/**
 * 染色：保住贴图的明暗层次，只把色相推向 color。
 *
 * 返回 false = 这个对象上没有叶片材质（不是植被，或还没换上真产物）。**必须检查**：
 * 静默失败会让「换季没生效」变成一个查不出原因的现象。
 */
export function tintFoliage(root, color, amount) {
  return eachFoliageUniforms(root, function (uniforms) {
    uniforms.uTint.value.set(color);
    uniforms.uTintAmount.value = amount === undefined ? 0.7 : amount;
    uniforms.uMask.value = 0;
  });
}

/**
 * 把贴图当**黑白遮罩**用：形状与明暗取自贴图，颜色完全由参数给（底 → 顶渐变）。
 *
 *   paintFoliage(tree, 0x3d2f18, 0x9c6b12)   根部深棕 → 梢部金黄
 *
 * ★ 这是「一张剪影服务多套配色」那条路 ★ 生图的色不对、或者要一片林子渐变，都走它，
 * 不必重新生成——那是**省付费次数**，不只是省时间。
 */
export function paintFoliage(root, colorBottom, colorTop) {
  return eachFoliageUniforms(root, function (uniforms) {
    uniforms.uColorA.value.set(colorBottom);
    uniforms.uColorB.value.set(colorTop === undefined ? colorBottom : colorTop);
    uniforms.uMask.value = 1;
  });
}

/** 回到贴图本来的颜色（两种改色都关掉）。 */
export function resetFoliageColor(root) {
  return eachFoliageUniforms(root, function (uniforms) {
    uniforms.uMask.value = 0;
    uniforms.uTintAmount.value = 0;
  });
}

/** Leaf texture contrast before lighting; 1 preserves the source, 0 flattens luminance. */
export function setFoliageAppearance(root, { textureContrast = 1 } = {}) {
  if (!Number.isFinite(textureContrast)) return false;
  return eachFoliageUniforms(root, function (uniforms) {
    if (!uniforms.uTextureContrast) return false;
    uniforms.uTextureContrast.value = Math.max(0, Math.min(2, textureContrast));
  });
}

/**
 * 克隆植物并共享几何与材质，改色时再隔离材质。
 * 新材质自带标准阴影入口；仍为旧对象保留 customDepthMaterial 的复制兼容。
 */
export function cloneFoliage(source) {
  const copy = source.clone();
  // 逐节点配对：clone() 保持子节点顺序，traverse 是确定的深度优先，两棵树因此一一对应。
  const originals = [];
  source.traverse(function (node) { originals.push(node); });
  let index = 0;
  copy.traverse(function (node) {
    const original = originals[index++];
    if (original && original.customDepthMaterial) node.customDepthMaterial = original.customDepthMaterial;
    if (original && original.customDistanceMaterial) node.customDistanceMaterial = original.customDistanceMaterial;
  });
  return copy;
}

/** 段列表 → 圆柱网格。规划器已经算好了一切，这里只是机械转换。 */
function buildTrunkMesh(trunk, material, barkMeters) {
  const group = new THREE.Group();
  // 每段树皮的 v 按**这一段自己的世界长度**归一。
  //
  // ★ 不能整棵树用同一个系数 ★ 圆柱几何的 v 是 0..1 跑完它自己的长度，所以一段 0.4 米的细枝
  // 和一段 3 米的主干拿到的是同一个 v 范围。合并成一个 mesh 之后再统一乘 h/barkMeters，
  // 等于让细枝上的树皮纹理放大七八倍——「树皮在主干和细枝上一样大，一眼就不对」。
  const meters = barkMeters > 0 ? barkMeters : 2.5;
  for (let i = 0; i < trunk.segments.length; i++) {
    const s = trunk.segments[i];
    const f = new THREE.Vector3(s.from[0], s.from[1], s.from[2]);
    const t = new THREE.Vector3(s.to[0], s.to[1], s.to[2]);
    const d = new THREE.Vector3().subVectors(t, f);
    const l = d.length();
    if (l < 1e-4) continue;
    d.normalize();
    const bent = s.bend > 0.01;
    const g = new THREE.CylinderGeometry(s.r1, s.r0, l, s.seg, bent ? 2 : 1, true);
    if (bent) {
      // 局部 +X 与规划器 perp() 一致，推移量需匹配以保持分叉接头连续。
      const off = s.bend * l * s.jitter;
      const p = g.attributes.position;
      for (let k = 0; k < p.count; k++) {
        const u = (p.getY(k) + l / 2) / l;
        p.setX(k, p.getX(k) + off * u * u);
      }
      p.needsUpdate = true;
      g.computeVertexNormals();
    }
    const uv = g.attributes.uv;
    if (uv) {
      const vScale = l / meters;
      for (let k = 0; k < uv.count; k++) uv.setY(k, uv.getY(k) * vScale);
      uv.needsUpdate = true;
    }
    const m = new THREE.Mesh(g, material);
    m.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), d);
    m.position.copy(f).addScaledVector(d, l / 2);
    group.add(m);
  }
  return group;
}

/** 合并树干段为一个 Mesh，减少每株植物的 draw call。 */
function flattenToOneMesh(group, material) {
  group.updateMatrixWorld(true);
  const positions = [], normals = [], uvs = [], indices = [];
  let offset = 0;
  group.traverse(function (node) {
    if (!node.isMesh || !node.geometry) return;
    const g = node.geometry.index ? node.geometry.toNonIndexed() : node.geometry;
    const p = g.attributes.position;
    const n = g.attributes.normal;
    const u = g.attributes.uv;
    const m = node.matrixWorld;
    const nm = new THREE.Matrix3().getNormalMatrix(m);
    const v = new THREE.Vector3();
    for (let i = 0; i < p.count; i++) {
      v.set(p.getX(i), p.getY(i), p.getZ(i)).applyMatrix4(m);
      positions.push(v.x, v.y, v.z);
      if (n) {
        v.set(n.getX(i), n.getY(i), n.getZ(i)).applyMatrix3(nm).normalize();
        normals.push(v.x, v.y, v.z);
      } else {
        normals.push(0, 1, 0);
      }
      uvs.push(u ? u.getX(i) : 0, u ? u.getY(i) : 0);
      indices.push(offset + i);
    }
    offset += p.count;
  });
  const merged = new THREE.BufferGeometry();
  merged.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  merged.setAttribute("normal", new THREE.Float32BufferAttribute(normals, 3));
  merged.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
  merged.setIndex(indices);
  return new THREE.Mesh(merged, material);
}

/** 加载一张贴图并等它真的解码完（尺寸要参与几何计算前必须已就绪）。 */
const loadedTextures = new Map();
function loadTexture(url, wrap) {
  const key = url + "#" + (wrap ? "repeat" : "clamp");
  if (!loadedTextures.has(key)) loadedTextures.set(key, new Promise(function (resolve, reject) {
    new THREE.TextureLoader().load(url, function (tex) {
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.anisotropy = 4;
      if (wrap) { tex.wrapS = THREE.RepeatWrapping; tex.wrapT = THREE.RepeatWrapping; }
      resolve(tex);
    }, undefined, function () {
      // ★ 必须自己造 Error 并带上 URL ★ TextureLoader 的失败回调交出来的是一个 Event 对象，
      // 直接 reject 它的话上层读 error.message 得到的是「[object Event]」——
      // 实测一次 run 里两棵树就是这样报的：56 个 404 摆在控制台上，却指不出是哪个路径错了。
      // （注意本文件是 TS 模板字符串，注释里不许出现反引号，否则会把模板提前截断。）
      reject(new Error("贴图加载失败：" + url));
    });
  }));
  return loadedTextures.get(key);
}

/**
 * 按规格建一株植物。返回 Object3D；**不自己 position.set / scale.set**——
 * 原点对齐与业务变换由 asset-runtime 统一负责（那是白盒线一直以来的约定）。
 */
async function loadFoliageInputs(input) {
  const spec = input.spec;
  const baseUrl = input.baseUrl;
  const solid = spec.representation === 'solid_geometry';
  if (solid && !spec.customModule) throw new Error('Solid foliage requires its validated custom module');
  if (!solid && !spec.texture) throw new Error('Cutout foliage requires a leaf texture');
  if (spec.customModule && !/^src[/]foliage[/][a-zA-Z0-9_-]+\.js$/.test(spec.customModule)) throw new Error('Invalid foliage module path');
  const [leafTex, barkTex, module] = await Promise.all([
    solid ? null : loadTexture(new URL(spec.texture, baseUrl).href, false),
    spec.bark ? loadTexture(new URL(spec.bark, baseUrl).href, true).catch(function () { return null; }) : null,
    spec.customModule ? import(new URL(spec.customModule, baseUrl).href) : null
  ]);
  return { leafTex, barkTex, module };
}

export async function preloadFoliage(input) {
  await loadFoliageInputs(input);
}

export async function buildFoliage(input) {
  const spec = input.spec;
  const solid = spec.representation === 'solid_geometry';
  const inputs = await loadFoliageInputs(input);
  // Each seed may customize its materials without mutating another plant's cached texture settings.
  const leafTex = inputs.leafTex ? inputs.leafTex.clone() : null;
  const barkTex = inputs.barkTex ? inputs.barkTex.clone() : null;

  // Artisan modules are editable project files. Legacy specs retain the parameter builder.
  if (spec.customModule) {
    const module = inputs.module;
    const lod = spec.lod === 2 ? 2 : spec.lod === 1 ? 1 : 0;
    const group = module.createFoliage({ THREE, spec, leafTexture: leafTex, barkTexture: barkTex });
    if (!group?.isObject3D) throw new Error('createFoliage must return Object3D');
    group.traverse(function (node) {
      if (!node.isMesh) return;
      const leaf = !!leafTex && node.material?.map === leafTex;
      if (leaf && !node.geometry.getAttribute('foliageAnchor')) {
        const positions = node.geometry.getAttribute('position');
        const anchors = new Float32Array(positions.count * 3);
        const axes = new Float32Array(positions.count * 3);
        for (let i = 0; i < positions.count; i++) axes[i * 3 + 1] = 1;
        node.geometry.setAttribute('foliageAnchor', new THREE.BufferAttribute(anchors, 3));
        node.geometry.setAttribute('foliageAxis', new THREE.BufferAttribute(axes, 3));
        node.geometry.userData.foliageWindFlex = 0.04;
      }
      const foliageHeight = Number(spec?.bounds?.height);
      const isGroundCover = Number.isFinite(foliageHeight) && foliageHeight > 0 && foliageHeight <= 0.75;
      if (Number.isFinite(foliageHeight) && foliageHeight > 0) {
        node.geometry.userData.hmFoliageHeight = foliageHeight;
      }
      if (leaf && node.geometry?.getAttribute('position')) {
        const posAttr = node.geometry.getAttribute('position');
        let normAttr = node.geometry.getAttribute('normal');
        if (!normAttr) {
          node.geometry.computeVertexNormals();
          normAttr = node.geometry.getAttribute('normal');
        }
        node.geometry.computeBoundingBox();
        const box = node.geometry.boundingBox;
        const size = new THREE.Vector3();
        const center = new THREE.Vector3();
        box.getSize(size);
        box.getCenter(center);
        const h = Math.max(size.y, 0.05);
        const rx = Math.max(size.x * 0.5, 0.08);
        const ry = Math.max(h * 0.52, 0.08);
        const rz = Math.max(size.z * 0.5, 0.08);
        const cy = box.min.y + h * (isGroundCover ? 0.15 : 0.46);
        const blendW = isGroundCover ? 0.38 : 0.74;
        const existingColor = node.geometry.getAttribute('color');
        const colArr = existingColor ? new Float32Array(existingColor.array) : new Float32Array(posAttr.count * 3);
        if (!existingColor) colArr.fill(1);
        const stride = existingColor ? existingColor.itemSize : 3;
        for (let i = 0; i < posAttr.count; i++) {
          const px = posAttr.getX(i), py = posAttr.getY(i), pz = posAttr.getZ(i);
          const dx = (px - center.x) / rx;
          const dy = (py - cy) / ry;
          const dz = (pz - center.z) / rz;
          let sx = isGroundCover ? dx * 0.55 : dx;
          let sy = isGroundCover ? Math.max(0.28, dy * 0.42 + 0.65) : dy * 0.68 + 0.16;
          let sz = isGroundCover ? dz * 0.55 : dz;
          const sLen = Math.hypot(sx, sy, sz) || 1;
          sx /= sLen; sy /= sLen; sz /= sLen;
          const ox = normAttr.getX(i), oy = normAttr.getY(i), oz = normAttr.getZ(i);
          let fx = ox * (1 - blendW) + sx * blendW;
          let fy = oy * (1 - blendW) + sy * blendW;
          let fz = oz * (1 - blendW) + sz * blendW;
          const fLen = Math.hypot(fx, fy, fz) || 1;
          normAttr.setXYZ(i, fx / fLen, fy / fLen, fz / fLen);

          // 树冠内核与底部 / 草根软自遮蔽 AO，让枝叶层次与接地关系自然显现。
          const radial = Math.min(1, Math.hypot(dx, dy, dz));
          const heightT = Math.max(0, Math.min(1, (py - box.min.y) / h));
          let ao;
          if (isGroundCover) {
            const t = heightT * heightT * (3 - 2 * heightT);
            ao = 0.60 + 0.40 * t;
          } else {
            const occ = Math.min(1, radial * 0.56 + heightT * 0.44);
            const t = occ * occ * (3 - 2 * occ);
            ao = 0.60 + 0.40 * t;
          }
          const cIdx = i * stride;
          colArr[cIdx] *= ao;
          colArr[cIdx + 1] *= ao;
          colArr[cIdx + 2] *= ao;
        }
        normAttr.needsUpdate = true;
        node.geometry.setAttribute('color', new THREE.BufferAttribute(colArr, stride));
        if (node.material && typeof node.material === 'object') {
          node.material.vertexColors = true;
        }
      }
      const isBarkTrunk = !leaf && !solid && Boolean(barkTex && node.material && node.material.map === barkTex);
      applyLitMaterial(node);
      if (isBarkTrunk && node.material) {
        node.material.side = THREE.FrontSide;
        node.material.shadowSide = THREE.DoubleSide;
      }
      if (leaf) makeCutout(node, { cut: 0.5 });
      // 低矮草丛/花簇/地被（<=0.75m）以及远景 LOD2 关闭定向光阴影投射，避免海量 alpha-test
      // 叶片拖慢深度 pass；依然保持 receiveShadow=true 接收树冠与建筑投影，近/中景乔木正常投射阴影。
      node.castShadow = !isGroundCover && lod < 2;
      node.receiveShadow = true;
    });
    group.userData.foliage = { slotId: spec.slotId, form: spec.form, mode: 'javascript', representation: solid ? 'solid_geometry' : 'cards', representationReason: spec.representationReason ?? null, lod };
    return group;
  }

  const w = spec.bounds.width, h = spec.bounds.height, d = spec.bounds.depth;
  const rand = rng(spec.seed || 1);
  const boxW = Math.min(w, d);
  const crownH = h * spec.canopyFrac;
  const crownBase = Math.max(0, h - crownH);

  // 针叶形同时要求上窄下宽和瘦高，避免把同样上窄下宽的草丛误判为针叶树。
  const conical = spec.taper < 0.55 && h > boxW * 1.5;
  // ★ 只许横向拉伸，竖向不许 ★ 横向有理由：业务按声明宽度定间距和份数，少一半就是稀稀拉拉。
  // 竖向没有任何理由——一张接近方的叶冠图被竖着拉 1.35 倍就是一块砖。
  // ★ 锥形的不许横向拉伸 ★ 锥形的轮廓本身就是它的辨识特征，拉了就不是那棵树了。
  const stretch = conical ? 1.05 : 1.35;

  // 「剖面底部空了多少」那件事**在 node 侧就处理完了**：树干是那边规划的，所以「叶子实际从哪
  // 开始、树干要多往上插一截」也在那边按 profile 折进了树干的冠比例。这里不重复算——
  // 算两遍就是两份真相。卡片的底边仍然是冠底（图的空白底部属于图本身）。

  // 一张卡片想要多大（工匠给的），夹进冠盒子里；再按**贴图实测比例**等比装进去，
  // 最后朝横向拉伸至多 stretch 倍去填满盒子。
  const aspect = spec.textureAspect > 0.05 ? spec.textureAspect : 1;
  const wantW = Math.min(spec.cardMeters[0], boxW);
  const wantH = Math.min(spec.cardMeters[1], crownH);
  let ch = Math.min(wantH, wantW / aspect);
  let cw = Math.min(wantW, ch * aspect * stretch);
  ch = Math.min(wantH, cw / aspect);
  const layout = spec.layout || "scatter";

  // 卡片比冠小多少 → 根点能散多远。整叶冠单元时两者都是 0。
  const scatterR = Math.max(0, boxW / 2 - cw / 2);
  let scatterH = Math.max(0, crownH - ch);
  // ★ scatter-tight：竖向散布夹到半张卡片高 ★ 旁边那行注释说「整叶冠单元时两者都是 0」，
  // 但那只在 ch 正好等于 crownH 时成立——贴图比例一旦让卡片等比缩小，scatterH 就不是 0 了。
  // 实测 6x2x2 米、spray 单元、贴图比 0.7 时它是 2.67 米，而卡片自己只有 1.29 米高：
  // 一张完整的叶冠剪影可以掉到冠底去，看起来就是「一棵树里飞着几棵小树」。
  if (layout === "scatter-tight") scatterH = Math.min(scatterH, ch * 0.5);

  const group = new THREE.Group();

  // ★ 树干先建 ★ 它带着枝梢，叶片要按枝梢摆——顺序不能反。
  let trunkMesh = null;
  let tips = null;
  if (spec.trunk && spec.trunk.segments.length > 0 && crownBase > 0.01) {
    const barkMat = new THREE.MeshStandardMaterial({
      color: barkTex ? 0xffffff : spec.trunk.color,
      map: barkTex,
      roughness: 0.95,
      metalness: 0,
      side: THREE.FrontSide,
      shadowSide: THREE.DoubleSide
    });
    // u 绕一圈走一次，v 沿长度按「每张树皮几米」重复——**逐段**归一，见 buildTrunkMesh。
    const built = buildTrunkMesh(spec.trunk, barkMat, spec.trunk.barkMeters);
    trunkMesh = flattenToOneMesh(built, barkMat);
    trunkMesh.name = spec.slotId + "_trunk";
    tips = (layout.startsWith("anchors") || layout === 'branches') && spec.trunk.tips?.length ? spec.trunk.tips : null;
    if (layout === 'branches') {
      const segments = spec.trunk.segments;
      const ends = tips || segments.map(s => ({pos: s.end || s.to, from: s.from, scale: 0.5}));
      tips = ends.map(t => {
        if (t.from) return t;
        // 旧规格没有 from：从真实段末端恢复，避免要求旧付费资产重生。
        let nearest = segments[0], distance = Infinity;
        for (const s of segments) {
          const end = s.end || s.to;
          const d = Math.hypot(end[0]-t.pos[0], end[1]-t.pos[1], end[2]-t.pos[2]);
          if (d < distance) { nearest = s; distance = d; }
        }
        return {...t, from: nearest.from};
      });
    }
  }

  // 枝梢上的卡片是「一簇叶子」，不是整个叶冠：N 个簇铺满冠的横截面，每簇约 boxW/√N。
  let tipCard = null;
  if (tips) {
    // ★ dense 故意让相邻簇重叠 ★ 恰好铺满（0.95）在图上是一张张分得清的片，中间透光；
    // 放大到 1.15 之后簇与簇咬合，远看才是一团叶子。
    const overlap = layout === "anchors-dense" || layout === "anchors-crown" ? 1.15 : 0.95;
    const clusterW = Math.min(cw, (boxW / Math.sqrt(tips.length)) * overlap);
    tipCard = { w: clusterW, h: clusterW / Math.max(aspect, 0.05) };
  }

  const geo = weldCards({
    cw: cw, ch: ch, base: crownBase, crownH: crownH,
    scatterR: scatterR, scatterH: scatterH,
    cards: spec.cards, topCard: spec.topCard, topCards: spec.topCards, topAt: spec.topAt,
    conical: conical,
    // 锥形的竖片往**里**收（负角）：外张会把上窄的轮廓抹平。
    pitch: ((conical ? -spec.pitchDeg * 0.5 : spec.pitchDeg) * Math.PI) / 180,
    tips: tips, tipCard: tipCard, topY: h, boxW: boxW, textureAspect: aspect, rand: rand,
    layout: layout,
    windFlex: spec.form === 'tree' ? 0.08 : spec.form === 'grass' ? 0.32 : 0.16,
    // 只有 anchors-lit 这一档压法线，其余保持老行为，图上才分得出是哪一处起的作用。
    normalFlatten:
      layout === "anchors-lit" || layout === "anchors-dense" || layout === "anchors-crown"
        ? 0.35 : 1
  });
  // 外倾可能增大占地；超出声明边界时按比例收缩水平尺度，保持摆位与碰撞一致。
  geo.computeBoundingBox();
  let bb = geo.boundingBox;
  // ★ 先把叶冠水平居中 ★ 卡片按 yaw 均分再加抖动，合出来的冠总会偏心一两个百分点。
  // 而下面那道整株兜底用的是 max(|min|,|max|)×2（「盒子以原点为中心」是声明契约），
  // 偏心时它会把偏移量当成超框，于是**每一株都被无端缩掉几个百分点**——
  // 而那道兜底的注释写着「正常情况不该触发」。居中是平移，不改形状，两道判据从此对得上。
  // 这也正是本文件那条纪律：能用平移解决的绝不用缩放解决。
  const centerShift = new THREE.Matrix4().makeTranslation(layout === 'branches' ? 0 : -(bb.max.x + bb.min.x) / 2, 0, layout === 'branches' ? 0 : -(bb.max.z + bb.min.z) / 2);
  geo.applyMatrix4(centerShift);
  geo.getAttribute('foliageAnchor').applyMatrix4(centerShift);
  geo.computeBoundingBox();
  bb = geo.boundingBox;
  const spread = Math.max(bb.max.x - bb.min.x, bb.max.z - bb.min.z);
  if (spread > boxW && spread > 0) {
    const shrink = new THREE.Matrix4().makeScale(boxW / spread, 1, boxW / spread);
    geo.applyMatrix4(shrink);
    geo.getAttribute('foliageAnchor').applyMatrix4(shrink);
  }

  // 先建一份普通材质交给 applyLitMaterial 换成平台那套 lit（场景里其它一切也套它，这样叶片
  // 才和别的资产在同一盏灯下看起来像同一个世界），再由 makeCutout 补上抠形与改色。
  const leaves = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ map: leafTex, roughness: 0.9, metalness: 0 }));
  leaves.name = spec.slotId + "_leaves";
  applyLitMaterial(leaves);
  makeCutout(leaves, { cut: 0.5 });
  group.add(leaves);
  if (trunkMesh) group.add(trunkMesh);

  // ★ 先平移贴地，再兜底夹缩 ★ 平移不会和尺寸打架，缩放会——所以能用平移解决的
  // （底面没落在 y=0）绝不用缩放解决。
  group.updateMatrixWorld(true);
  const pre = new THREE.Box3().setFromObject(group);
  if (Math.abs(pre.min.y) > 1e-4) group.position.y -= pre.min.y;

  // 兜底：真超框才夹。正常情况上面几道已经算准了，**触发了说明约束式还有漏，值得查**，
  // 而不是默默缩。所以顺手把它记进 userData 让诊断看得见。
  group.updateMatrixWorld(true);
  const whole = new THREE.Box3().setFromObject(group);
  const wx = Math.max(Math.abs(whole.min.x), Math.abs(whole.max.x)) * 2;
  const wz = Math.max(Math.abs(whole.min.z), Math.abs(whole.max.z)) * 2;
  const k = Math.min(1, h / Math.max(whole.max.y, 1e-6), w / Math.max(wx, 1e-6), d / Math.max(wz, 1e-6));
  if (k < 0.999) {
    group.scale.multiplyScalar(k);
    group.updateMatrixWorld(true);
    const after = new THREE.Box3().setFromObject(group);
    if (Math.abs(after.min.y) > 1e-4) group.position.y -= after.min.y;
  }

  group.userData.foliage = {
    slotId: spec.slotId, form: spec.form, cards: spec.cards, conical: conical,
    layout: layout, anchors: tips ? tips.length : 0,
    clampedBy: k < 0.999 ? k : null
  };
  return group;
}

const IMPOSTOR_DILATE_VERT = "varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }";
const IMPOSTOR_DILATE_FRAG = [
  "precision highp float;",
  "uniform sampler2D tRaw;",
  "uniform vec2 uTexel;",
  "varying vec2 vUv;",
  "void main() {",
  "  vec2 tileMin = floor(vUv * 2.0) * 0.5 + uTexel * 0.5;",
  "  vec2 tileMax = tileMin + 0.5 - uTexel;",
  "  vec4 c = texture2D(tRaw, clamp(vUv, tileMin, tileMax));",
  "  vec3 rgb = c.rgb;",
  "  if (c.a < 0.25) {",
  "    vec3 acc = vec3(0.0);",
  "    float wSum = 0.0;",
  "    for (int dy = -2; dy <= 2; dy++) {",
  "      for (int dx = -2; dx <= 2; dx++) {",
  "        if (dx == 0 && dy == 0) continue;",
  "        vec2 suv = clamp(vUv + vec2(float(dx), float(dy)) * uTexel, tileMin, tileMax);",
  "        vec4 s = texture2D(tRaw, suv);",
  "        if (s.a > 0.35) {",
  "          float w = 1.0 / float(dx * dx + dy * dy);",
  "          acc += s.rgb * w;",
  "          wSum += w;",
  "        }",
  "      }",
  "    }",
  "    if (wSum > 0.0) rgb = acc / wSum;",
  "  }",
  "  gl_FragColor = vec4(rgb, c.a);",
  "}"
].join("\n");

/**
 * 基于 LOD0 实时离线烘焙远景 8 面交叉面片（LOD2 Impostor）。
 *
 * - 纯 GPU 2x2 正交视图烘焙（0°/60°/120°/顶视）+ 单 pass GPU 边缘扩色（无 gl.readPixels 阻塞）；
 * - PC 默认 512x512 图集（单视图 256x256），移动端自动降为 256x256（单视图 128x128，显存降 4 倍）；
 * - 烘焙时只放 AmbientLight(PI * 0.88) + NoToneMapping，捕获纯线性反照率与树冠自遮蔽 AO，绝不双重打光；
 * - 赋予朝外微上扬的球面法线与标准 FoliageMaterial，使远景树与 LOD0/LOD1 共用同一套太阳光、
 *   透射、大气雾、风动和 tintFoliage/paintFoliage 染色，且面数从 100–200 面降至 8 面。
 */
export function buildFoliageImpostorLod(renderer, lod0Group, spec, options) {
  if (!renderer || typeof renderer.render !== "function" || !lod0Group) return null;
  lod0Group.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(lod0Group);
  if (box.isEmpty()) return null;
  const sz = box.getSize(new THREE.Vector3());
  const ctr = box.getCenter(new THREE.Vector3());
  const w = Math.max(sz.x, sz.z);
  const h = sz.y;
  if (!(Number.isFinite(w) && Number.isFinite(h) && w > 0.05 && h > 0.05)) return null;

  const bakeScene = new THREE.Scene();
  // 略收 0.88 系数补偿平坦面片缺少三维内部自遮蔽带来的偏亮，与 LOD0 远看亮度对齐。
  bakeScene.add(new THREE.AmbientLight(0xffffff, Math.PI * 0.88));
  const clone = lod0Group.clone(true);
  clone.visible = true;
  clone.traverse(function (node) {
    if (!node.isMesh || !node.material || !node.material.defines || !node.material.defines.HM_ZPREPASS_COLOR) return;
    const mat = node.material.clone();
    delete mat.defines.HM_ZPREPASS_COLOR;
    mat.depthWrite = true;
    mat.depthFunc = THREE.LessEqualDepth;
    mat.needsUpdate = true;
    node.material = mat;
  });
  bakeScene.add(clone);

  const requestedSize = options && Number.isFinite(options.atlasSize) ? Math.round(options.atlasSize) : 512;
  const S = requestedSize <= 256 ? 256 : 512;
  const half = S / 2;
  const rtRaw = new THREE.WebGLRenderTarget(S, S, {
    type: THREE.UnsignedByteType,
    format: THREE.RGBAFormat,
    depthBuffer: true,
    generateMipmaps: false,
    minFilter: THREE.NearestFilter,
    magFilter: THREE.NearestFilter
  });
  rtRaw.texture.colorSpace = THREE.NoColorSpace;

  const rtOut = new THREE.WebGLRenderTarget(S, S, {
    type: THREE.UnsignedByteType,
    format: THREE.RGBAFormat,
    depthBuffer: false,
    generateMipmaps: true,
    minFilter: THREE.LinearMipmapLinearFilter,
    magFilter: THREE.LinearFilter
  });
  rtOut.texture.colorSpace = THREE.NoColorSpace;
  rtOut.texture.anisotropy = Math.min(4, renderer.capabilities?.getMaxAnisotropy?.() || 4);

  const rawRender = typeof renderer.__hmRawRender === "function"
    ? renderer.__hmRawRender
    : renderer.render.bind(renderer);
  const prevTarget = renderer.getRenderTarget();
  const prevClear = renderer.getClearColor(new THREE.Color());
  const prevClearA = renderer.getClearAlpha();
  const prevShadow = renderer.shadowMap.enabled;
  const prevTm = renderer.toneMapping;
  const prevAuto = renderer.autoClear;
  const prevXr = renderer.xr ? renderer.xr.enabled : false;
  const prevClippingPlanes = renderer.clippingPlanes;
  const prevLocalClipping = renderer.localClippingEnabled;
  const prevWindStrength = windUniforms.uWindStrength ? windUniforms.uWindStrength.value : 0;

  let dilateGeo = null;
  let dilateMat = null;
  const hw = w * 0.52;
  const hh = h * 0.52;
  const a60 = Math.PI / 3;
  const a120 = (Math.PI * 2) / 3;

  try {
    if (renderer.xr) renderer.xr.enabled = false;
    if (windUniforms.uWindStrength) windUniforms.uWindStrength.value = 0;
    renderer.shadowMap.enabled = false;
    renderer.toneMapping = THREE.NoToneMapping;
    renderer.clippingPlanes = [];
    renderer.localClippingEnabled = false;
    // ★ 必须通过 renderTarget.viewport 指定子视口，绝不调 renderer.setViewport ★
    // Three.js 的 renderer.setViewport 会再乘一次 devicePixelRatio，在 HiDPI(2x) 屏上会把
    // 256x256 子视口放大成 512x512、把 512x512 放大成 1024x1024，导致图集只画进左下 1/4 且裁切锯齿。
    rtRaw.scissorTest = false;
    rtRaw.viewport.set(0, 0, S, S);
    renderer.setRenderTarget(rtRaw);
    renderer.setClearColor(0x000000, 0);
    renderer.autoClear = false;
    renderer.clear(true, true, true);

    const dist = Math.max(w, h) * 1.5;
    const cam = new THREE.OrthographicCamera(-hw, hw, hh, -hh, 0.05, Math.max(w, h) * 4);

    // Tile (0,0): 0°
    rtRaw.viewport.set(0, 0, half, half);
    renderer.setRenderTarget(rtRaw);
    cam.position.set(ctr.x, ctr.y, ctr.z + dist);
    cam.up.set(0, 1, 0);
    cam.lookAt(ctr);
    cam.updateMatrixWorld(true);
    rawRender(bakeScene, cam);

    // Tile (1,0): 60°
    rtRaw.viewport.set(half, 0, half, half);
    renderer.setRenderTarget(rtRaw);
    cam.position.set(ctr.x + Math.sin(a60) * dist, ctr.y, ctr.z + Math.cos(a60) * dist);
    cam.up.set(0, 1, 0);
    cam.lookAt(ctr);
    cam.updateMatrixWorld(true);
    rawRender(bakeScene, cam);

    // Tile (1,1): 120°
    rtRaw.viewport.set(half, half, half, half);
    renderer.setRenderTarget(rtRaw);
    cam.position.set(ctr.x + Math.sin(a120) * dist, ctr.y, ctr.z + Math.cos(a120) * dist);
    cam.up.set(0, 1, 0);
    cam.lookAt(ctr);
    cam.updateMatrixWorld(true);
    rawRender(bakeScene, cam);

    // Tile (0,1): Top (+Y)
    const topCam = new THREE.OrthographicCamera(-hw, hw, hw, -hw, 0.05, Math.max(w, h) * 4);
    rtRaw.viewport.set(0, half, half, half);
    renderer.setRenderTarget(rtRaw);
    topCam.position.set(ctr.x, ctr.y + dist, ctr.z);
    topCam.up.set(0, 0, -1);
    topCam.lookAt(ctr);
    topCam.updateMatrixWorld(true);
    rawRender(bakeScene, topCam);

    // 单 pass GPU 边缘扩色，避免远距 mip 采样边缘出现黑边。
    const dilateScene = new THREE.Scene();
    const dilateCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    dilateGeo = new THREE.PlaneGeometry(2, 2);
    dilateMat = new THREE.ShaderMaterial({
      vertexShader: IMPOSTOR_DILATE_VERT,
      fragmentShader: IMPOSTOR_DILATE_FRAG,
      uniforms: {
        tRaw: { value: rtRaw.texture },
        uTexel: { value: new THREE.Vector2(1 / S, 1 / S) }
      },
      depthTest: false,
      depthWrite: false
    });
    dilateScene.add(new THREE.Mesh(dilateGeo, dilateMat));
    rtOut.scissorTest = false;
    rtOut.viewport.set(0, 0, S, S);
    renderer.setRenderTarget(rtOut);
    renderer.clear(true, false, false);
    rawRender(dilateScene, dilateCam);
  } catch (err) {
    rtOut.dispose();
    throw err;
  } finally {
    renderer.setRenderTarget(prevTarget);
    renderer.setClearColor(prevClear, prevClearA);
    renderer.shadowMap.enabled = prevShadow;
    renderer.toneMapping = prevTm;
    renderer.autoClear = prevAuto;
    renderer.clippingPlanes = prevClippingPlanes;
    renderer.localClippingEnabled = prevLocalClipping;
    if (renderer.xr) renderer.xr.enabled = prevXr;
    if (windUniforms.uWindStrength) windUniforms.uWindStrength.value = prevWindStrength;
    rtRaw.dispose();
    if (dilateGeo) dilateGeo.dispose();
    if (dilateMat) dilateMat.dispose();
  }

  const cy = box.min.y + h * 0.46;
  const rxN = Math.max(w * 0.5, 0.1);
  const ryN = Math.max(h * 0.55, 0.1);
  const crownNormal = function (px, py, pz) {
    const dx = (px - ctr.x) / rxN;
    const dy = Math.max(0.06, ((py - cy) / ryN) * 0.48 + 0.24);
    const dz = (pz - ctr.z) / rxN;
    const l = Math.hypot(dx, dy, dz) || 1;
    return [dx / l, dy / l, dz / l];
  };

  const p = [], n = [], u = [], idx = [], anc = [], ax = [];
  const addQuad = function (pts, uvRect) {
    const o = p.length / 3;
    const u0 = uvRect[0], v0 = uvRect[1], u1 = uvRect[2], v1 = uvRect[3];
    const uvs = [[u0, v0], [u1, v0], [u1, v1], [u0, v1]];
    for (let i = 0; i < 4; i++) {
      const qx = pts[i][0], qy = pts[i][1], qz = pts[i][2];
      const nr = crownNormal(qx, qy, qz);
      p.push(qx, qy, qz);
      n.push(nr[0], nr[1], nr[2]);
      u.push(uvs[i][0], uvs[i][1]);
      anc.push(ctr.x, box.min.y, ctr.z);
      ax.push(0, 1, 0);
    }
    idx.push(o, o + 1, o + 2, o, o + 2, o + 3);
  };

  const eps = 0.004;
  const vPlanes = [
    [0, [eps, eps, 0.5 - eps, 0.5 - eps]],
    [a60, [0.5 + eps, eps, 1 - eps, 0.5 - eps]],
    [a120, [0.5 + eps, 0.5 + eps, 1 - eps, 1 - eps]]
  ];
  for (let i = 0; i < vPlanes.length; i++) {
    const ang = vPlanes[i][0];
    const uvR = vPlanes[i][1];
    const rx = Math.cos(ang) * hw;
    const rz = -Math.sin(ang) * hw;
    addQuad([
      [ctr.x - rx, ctr.y - hh, ctr.z - rz],
      [ctr.x + rx, ctr.y - hh, ctr.z + rz],
      [ctr.x + rx, ctr.y + hh, ctr.z + rz],
      [ctr.x - rx, ctr.y + hh, ctr.z - rz]
    ], uvR);
  }
  // 水平俯视顶片：阔冠树放树冠中上部（0.62–0.68h），瘦高针叶树放底部最宽裙层（0.28h），
  // 既保证 75°–90° 正顶视塔防/RTS 视角下针叶树保持饱满圆形冠幅，又避免在平视时突出中上部树身。
  const aspect = h / w;
  const ty = box.min.y + h * (aspect < 1.1 ? 0.62 : aspect < 1.8 ? 0.68 : 0.28);
  const tw = hw;
  addQuad([
    [ctr.x - tw, ty, ctr.z + tw],
    [ctr.x + tw, ty, ctr.z + tw],
    [ctr.x + tw, ty, ctr.z - tw],
    [ctr.x - tw, ty, ctr.z - tw]
  ], [eps, 0.5 + eps, 0.5 - eps, 1 - eps]);

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(p, 3));
  geo.setAttribute("normal", new THREE.Float32BufferAttribute(n, 3));
  geo.setAttribute("uv", new THREE.Float32BufferAttribute(u, 2));
  geo.setAttribute("foliageAnchor", new THREE.Float32BufferAttribute(anc, 3));
  geo.setAttribute("foliageAxis", new THREE.Float32BufferAttribute(ax, 3));
  geo.setIndex(idx);
  geo.userData.foliageWindFlex = 0.03;
  if (Number.isFinite(h) && h > 0) geo.userData.hmFoliageHeight = h;

  const mesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({
    map: rtOut.texture,
    alphaTest: 0.48,
    roughness: 0.94,
    metalness: 0,
    side: THREE.DoubleSide
  }));
  mesh.name = (spec && spec.slotId ? spec.slotId : "foliage") + "_impostor";
  applyLitMaterial(mesh);
  // applyLitMaterial 会把普通 map 标成 SRGBColorSpace；离屏线性 renderTarget 须恢复 NoColorSpace 保持语义一致。
  rtOut.texture.colorSpace = THREE.NoColorSpace;
  makeCutout(mesh, { cut: 0.48 });
  if (mesh.material?.uniforms?.uLeafSpec) mesh.material.uniforms.uLeafSpec.value = 0;
  if (mesh.material?.uniforms?.uLeafTranslucency) mesh.material.uniforms.uLeafTranslucency.value = 0.28;
  mesh.castShadow = false;
  mesh.receiveShadow = true;

  const group = new THREE.Group();
  group.add(mesh);
  group.userData.foliage = {
    slotId: spec?.slotId ?? null,
    form: spec?.form ?? "tree",
    mode: "impostor",
    representation: "impostor_cards",
    lod: 2
  };
  return group;
}
