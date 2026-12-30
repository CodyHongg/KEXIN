// ★ 这套视觉方案是**你的文件**，改动跨轮保留 ★ 平台只在文件不存在时铺一份起点，之后不再覆盖。
// 想换混合公式、加一层遮罩、调光照口径，直接改这几个文件，比从零重写一份材质便宜一个数量级。
//
//   src/shaders/blend-surface.frag.js   地表混合（fbm 噪声 / 按高度 / 按坡度 / 三平面映射；
//                                       后两层要你自己接第三第四张贴图）
//   src/shaders/lit.frag.js             资产与自建几何的受光片元（PBR + 阴影 + 雾 + ACES）
//   src/shaders/lit.vert.js             顶点（改它会自动传导到蒙皮版）
//   src/shaders/sky.vert.js / sky.frag.js
//   src/visual.js                       就是本文件：import 上面这些，装配材质、接管光照
//
// 每段 GLSL 都是真实多行、注释齐全的，可读、可 edit 局部改。
// ⚠️ 代价：本文件被平台运行时**静态 import**，改出语法错 = 整个运行时加载失败、第一帧白屏。
// 改完先 validate_project，再看一眼画面。
import * as THREE from "three";
import { trackFactoryMaterial } from "../runtime/factory-usage.js";
// ★ 这六段 shader 各自一个文件，而且都是**你的文件**：可读、可改、可用 edit 局部改 ★
// 想换混合公式就打开 shaders/blend-surface.frag.js 改那几十行 GLSL，比从零重写一份材质便宜得多。
import LIT_VERT from "./shaders/lit.vert.js";
// 蒙皮版：人形骨骼动画专用；非蒙皮物体一律走上面那份，渲染路径不变。
// 它由 lit.vert.js **派生**，所以改上面那个文件，蒙皮版会自动跟着变。
import LIT_SKINNED_VERT from "./shaders/lit-skinned.vert.js";
import LIT_FRAG from "./shaders/lit.frag.js";
import LIT_BLEND_SURFACE_FRAG from "./shaders/blend-surface.frag.js";
import SKY_VERT from "./shaders/sky.vert.js";
import SKY_FRAG from "./shaders/sky.frag.js";
import { SHADING_STYLE, shadingUniforms, syncShadingUniforms } from "./shaders/shading-settings.js";

// 渲染档位：与 runtime/render-tier.js 同一判据（?mode= 优先，其次 pointer:coarse）。
// 这里内联一份而不 import：本文件是你的文件，可能比 runtime 旧或新；也被只铺部分平台文件的
// 场景单独加载，多一个静态依赖就多一处整份运行时加载失败的可能。
const RENDER_TIER = (() => {
  const forced = typeof location === "object" && location ? new URLSearchParams(location.search || "").get("mode") : null;
  if (forced === "mobile" || forced === "pc") return forced;
  return typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches ? "mobile" : "pc";
})();
const TIER = RENDER_TIER === "pc"
  ? { mainShadowMapSize: 2048, localShadowLights: 3, envCubeSize: 256, maxAniso: 8 }
  : { mainShadowMapSize: 1024, localShadowLights: 0, envCubeSize: 128, maxAniso: 4 };

function defaultCubeUvDefines() {
  const maxMip = Math.log2(TIER.envCubeSize);
  const h = TIER.envCubeSize * 4;
  return {
    ENVMAP_TYPE_CUBE_UV: 1,
    CUBEUV_TEXEL_WIDTH: 1.0 / (3 * Math.max(TIER.envCubeSize, 112)),
    CUBEUV_TEXEL_HEIGHT: 1.0 / h,
    CUBEUV_MAX_MIP: maxMip.toFixed(1)
  };
}

function syncSceneShadingMeta(scene) {
  if (!scene || !scene.userData) return;
  if (!scene.userData.hmShadingProfile) {
    scene.userData.hmShadingProfile = SHADING_STYLE.profile;
  }
  scene.userData.hmToneMapped = SHADING_STYLE.toneMapped !== false;
}

function estimateAmbientBrightness(scene) {
  let sum = 0;
  scene.traverseVisible(function (o) {
    if (o.isHemisphereLight) {
      const lum = (o.color.r * 0.21 + o.color.g * 0.72 + o.color.b * 0.07) * 0.65
        + (o.groundColor.r * 0.21 + o.groundColor.g * 0.72 + o.groundColor.b * 0.07) * 0.35;
      sum += lum * (o.intensity || 0);
    } else if (o.isAmbientLight) {
      const lum = o.color.r * 0.21 + o.color.g * 0.72 + o.color.b * 0.07;
      sum += lum * (o.intensity || 0);
    }
  });
  return sum;
}

/** lit 材质的初始参数；不做贴图平均亮度自动校正。 */
export const LIT_PARAMS = {
  normalScale: 1.0,
  ambientStrength: 0.5,
  lightPos: [20, 35, 20]
};

// One immutable reflection snapshot per scene; repeated calls never recapture.
const environmentSnapshots = new WeakMap();
const litUvCaches = new WeakMap();
const tunedScenes = new WeakSet();
const enhancedMats = new WeakSet();
let cachedMaxAniso = null;

function applyAnisotropy(texture, renderer) {
  if (!texture || !texture.isTexture) return;
  if (cachedMaxAniso === null && renderer && renderer.capabilities) {
    cachedMaxAniso = Math.min(TIER.maxAniso, renderer.capabilities.getMaxAnisotropy());
  }
  const target = cachedMaxAniso || TIER.maxAniso;
  if (texture.anisotropy < target) {
    texture.anisotropy = target;
    texture.needsUpdate = true;
  }
}

function syncPmremDefines(material, pmremTexture) {
  if (!pmremTexture || !pmremTexture.image || !pmremTexture.image.height) return;
  const h = pmremTexture.image.height;
  const maxMip = Math.log2(h) - 2;
  const tw = 1.0 / (3 * Math.max(Math.pow(2, maxMip), 112));
  const th = 1.0 / h;
  const d = material.defines || (material.defines = {});
  if (d.ENVMAP_TYPE_CUBE_UV === 1 && d.CUBEUV_TEXEL_HEIGHT === th) return;
  d.ENVMAP_TYPE_CUBE_UV = 1;
  d.CUBEUV_TEXEL_WIDTH = tw;
  d.CUBEUV_TEXEL_HEIGHT = th;
  d.CUBEUV_MAX_MIP = maxMip.toFixed(1);
  material.needsUpdate = true;
}

/**
 * 物理材质轻修：暗金属补清漆、自发光提至 HDR 触发选择性 Bloom、仅对纯金属或光滑非 ORM
 * 标准材质选择性挂 PMREM（避免全局 scene.environment 洗白粗糙/布料/皮肤表面），并给透明
 * ShaderMaterial 补 NaN/Inf 防护。flat/toon 风格跳过，保留手绘原色。
 */
function enhanceSceneMaterials(scene, renderer, pmremTexture) {
  if (!scene || SHADING_STYLE.profile !== "default") return;
  const upgrades = [];
  const existing = environmentSnapshots.get(scene);
  const envTex = pmremTexture || (existing && existing.pmrem) || null;
  scene.traverse(function (obj) {
    if (!obj.isMesh || !obj.material) return;
    const list = Array.isArray(obj.material) ? obj.material : [obj.material];
    let replaced = false;
    const nextList = list.map(function (mat) {
      if (!mat) return mat;
      if (enhancedMats.has(mat)) {
        if (envTex && (mat.isMeshStandardMaterial || mat.isMeshPhysicalMaterial) && mat.userData && mat.userData.__hmWantsEnv && mat.envMap !== envTex) {
          mat.envMap = envTex;
          mat.needsUpdate = true;
        }
        return mat;
      }
      enhancedMats.add(mat);

      if (mat.isMeshStandardMaterial && !mat.isMeshPhysicalMaterial) {
        if (mat.map) applyAnisotropy(mat.map, renderer);
        if (mat.normalMap) applyAnisotropy(mat.normalMap, renderer);

        const emSum = mat.emissive ? mat.emissive.r + mat.emissive.g + mat.emissive.b : 0;
        const curEmI = mat.emissiveIntensity != null ? mat.emissiveIntensity : 1;
        if (emSum > 0.12 && curEmI > 0.25 && curEmI <= 1.8) {
          mat.emissiveIntensity = Math.max(curEmI * 1.85, 1.65);
          mat.needsUpdate = true;
        }

        const cMax = mat.color ? Math.max(mat.color.r, mat.color.g, mat.color.b) : 1;
        if (!mat.map && !mat.metalnessMap && !mat.roughnessMap && cMax < 0.10 && mat.metalness > 0.35 && mat.roughness < 0.65 && emSum < 0.05) {
          const phys = new THREE.MeshPhysicalMaterial({
            color: mat.color.clone().multiplyScalar(1.15),
            metalness: Math.min(0.85, mat.metalness),
            roughness: Math.max(0.18, mat.roughness * 0.65),
            clearcoat: 0.90,
            clearcoatRoughness: 0.13,
            envMap: envTex,
            envMapIntensity: 1.65,
            side: mat.side,
            shadowSide: mat.shadowSide,
            transparent: mat.transparent,
            opacity: mat.opacity,
            vertexColors: mat.vertexColors,
            name: mat.name
          });
          phys.userData.__hmWantsEnv = true;
          enhancedMats.add(phys);
          replaced = true;
          return phys;
        }

        // glTF 2.0 存在 metallicRoughnessMap 时默认 metalness = 1.0（哪怕布料/皮肤也如此），
        // 且 Three.js 在 scene.environment 存在时会忽略 mat.envMapIntensity；因此只对确认为
        // 纯金属或无 ORM 的光滑标准材质单独挂 envMap。
        if (mat.metalness > 0.25 && !mat.metalnessMap) {
          mat.userData.__hmWantsEnv = true;
          if (envTex && !mat.envMap) mat.envMap = envTex;
          mat.envMapIntensity = Math.max(mat.envMapIntensity != null ? mat.envMapIntensity : 1, 1.15);
          if (!mat.roughnessMap) mat.roughness = Math.max(0.16, mat.roughness * 0.88);
          mat.needsUpdate = true;
        } else if (!mat.metalnessMap && !mat.roughnessMap && mat.roughness < 0.45) {
          mat.userData.__hmWantsEnv = true;
          if (envTex && !mat.envMap) mat.envMap = envTex;
          mat.envMapIntensity = Math.min(Math.max(mat.envMapIntensity != null ? mat.envMapIntensity : 1, 0.72), 0.95);
          mat.needsUpdate = true;
        }
      } else if (mat.isMeshPhysicalMaterial) {
        mat.userData.__hmWantsEnv = true;
        if (envTex && !mat.envMap) {
          mat.envMap = envTex;
          mat.needsUpdate = true;
        }
      } else if (mat.isMeshBasicMaterial && !mat.map && (!mat.userData || mat.userData.atmosphere !== "sky") && mat.depthWrite !== false) {
        const r = mat.color.r, g = mat.color.g, b = mat.color.b;
        const maxC = Math.max(r, g, b), minC = Math.min(r, g, b);
        if (maxC > 0.55 && (maxC - minC) > 0.25) {
          mat.color.multiplyScalar(1.45);
          mat.needsUpdate = true;
        }
      } else if (
        mat.isShaderMaterial &&
        mat.transparent &&
        typeof mat.fragmentShader === "string" &&
        mat.fragmentShader.indexOf("gl_FragColor") !== -1 &&
        (!mat.userData || !mat.userData.__hmNanGuarded)
      ) {
        const guard = "\nif (!(gl_FragColor.r >= 0.0 && gl_FragColor.g >= 0.0 && gl_FragColor.b >= 0.0 && gl_FragColor.a >= 0.0)) gl_FragColor = vec4(0.0);\ngl_FragColor = clamp(gl_FragColor, vec4(0.0), vec4(32.0, 32.0, 32.0, 1.0));\n";
        if (mat.fragmentShader.indexOf("#include <colorspace_fragment>") !== -1) {
          mat.fragmentShader = mat.fragmentShader.replace("#include <colorspace_fragment>", guard + "#include <colorspace_fragment>");
          mat.userData.__hmNanGuarded = true;
          mat.needsUpdate = true;
        } else {
          const lastBrace = mat.fragmentShader.lastIndexOf("}");
          if (lastBrace > 0) {
            mat.fragmentShader = mat.fragmentShader.slice(0, lastBrace) + guard + mat.fragmentShader.slice(lastBrace);
            mat.userData.__hmNanGuarded = true;
            mat.needsUpdate = true;
          }
        }
      }
      return mat;
    });
    if (replaced) {
      upgrades.push([obj, Array.isArray(obj.material) ? nextList : nextList[0]]);
    }
  });
  for (let i = 0; i < upgrades.length; i++) {
    upgrades[i][0].material = upgrades[i][1];
  }
}

/** 压低过平的环境漫射补光、提高主光/补光比，使阴影与 AO 真正塑形；每个场景最多执行一次。 */
function tuneLightingContrast(scene) {
  if (!scene || SHADING_STYLE.profile !== "default" || tunedScenes.has(scene)) return;
  tunedScenes.add(scene);

  let keyLight = null;
  const spots = [];
  const hemis = [];
  const ambients = [];
  scene.traverseVisible(function (o) {
    if (!o.isLight) return;
    if (o.isDirectionalLight && (!keyLight || o.intensity > keyLight.intensity)) keyLight = o;
    else if (o.isSpotLight) spots.push(o);
    else if (o.isHemisphereLight) hemis.push(o);
    else if (o.isAmbientLight) ambients.push(o);
  });

  const keyI = keyLight ? keyLight.intensity : 0;
  const ambBefore = estimateAmbientBrightness(scene);
  const lowKey = ambBefore <= 0.55;
  for (let i = 0; i < ambients.length; i++) {
    ambients[i].intensity *= lowKey ? 0.80 : 0.68;
  }
  for (let i = 0; i < hemis.length; i++) {
    const factor = ambBefore > 1.1 ? 0.78 : lowKey ? 0.86 : 0.84;
    hemis[i].intensity *= factor;
    hemis[i].groundColor.multiplyScalar(lowKey ? 0.92 : 0.88);
  }
  if (keyLight) {
    keyLight.intensity *= lowKey ? 1.10 : (keyI < 2.4 ? 1.30 : 1.18);
  }
  for (let i = 0; i < spots.length; i++) {
    spots[i].intensity *= lowKey ? 1.12 : 1.28;
  }
}

/** 仅在 CubeCamera 抓取单帧注入紧凑 HDR 高光片，严格控制立体角以防洗白雾景。 */
function createHdrLightBands(scene, origin) {
  const group = new THREE.Group();
  group.name = "__hm_hdr_env_bands__";
  const sphereGeo = new THREE.SphereGeometry(1, 16, 12);
  const planeGeo = new THREE.PlaneGeometry(1, 1);
  const dirs = [];
  const locals = [];
  scene.traverseVisible(function (o) {
    if (!o.isLight) return;
    if (o.isDirectionalLight && (o.intensity || 0) > 0.05) dirs.push(o);
    else if ((o.isSpotLight || o.isPointLight) && (o.intensity || 0) > 0.5) locals.push(o);
  });

  const atm = scene.userData && scene.userData.hmAtmosphere;
  const hasDenseAtm = Boolean(atm && atm.enabled && atm.distance && atm.distance.w > 0.002);
  const fogDamp = hasDenseAtm ? 0.55 : 1.0;

  const addPanel = function (pos, scaleW, scaleH, color, gain) {
    const mat = new THREE.MeshBasicMaterial({
      color: color.clone().multiplyScalar(gain),
      side: THREE.DoubleSide,
      toneMapped: false,
      fog: false
    });
    const m = new THREE.Mesh(planeGeo, mat);
    m.position.copy(pos);
    m.scale.set(scaleW, scaleH, 1);
    m.lookAt(origin);
    group.add(m);
  };

  if (dirs.length > 0) {
    const d = dirs[0];
    const pos = d.getWorldPosition(new THREE.Vector3());
    const tgt = d.target ? d.target.getWorldPosition(new THREE.Vector3()) : new THREE.Vector3();
    const dir = pos.sub(tgt);
    if (dir.lengthSq() < 1e-6) dir.set(0.4, 0.8, 0.4);
    dir.normalize();
    const coreGain = Math.min(16, Math.max(4.5, d.intensity * 5.2)) * fogDamp;
    const coreMat = new THREE.MeshBasicMaterial({
      color: d.color.clone().multiplyScalar(coreGain),
      toneMapped: false,
      fog: false
    });
    const core = new THREE.Mesh(sphereGeo, coreMat);
    core.position.copy(origin).addScaledVector(dir, 140);
    core.scale.setScalar(8.5);
    group.add(core);
    const keyArc = origin.clone().addScaledVector(dir, 115).add(new THREE.Vector3(0, 38, 0));
    addPanel(keyArc, 44, 18, d.color, Math.min(2.2, Math.max(0.65, d.intensity * 0.72)) * fogDamp);
    const rimDir = new THREE.Vector3(-dir.x, Math.max(0.35, dir.y * 0.7), -dir.z).normalize();
    addPanel(origin.clone().addScaledVector(rimDir, 115), 38, 14, new THREE.Color(0x9ecbff), 0.95 * fogDamp);
  }

  locals.sort(function (a, b) { return (b.intensity || 0) - (a.intensity || 0); });
  for (let i = 0; i < Math.min(4, locals.length); i++) {
    const l = locals[i];
    const pos = l.getWorldPosition(new THREE.Vector3());
    const dist = pos.distanceTo(origin);
    if (dist < 0.25 || dist > 36) continue;
    const gain = Math.min(10, Math.max(2.5, Math.sqrt(l.intensity) * 1.15)) * fogDamp;
    const mat = new THREE.MeshBasicMaterial({
      color: l.color.clone().multiplyScalar(gain),
      toneMapped: false,
      fog: false
    });
    const m = new THREE.Mesh(sphereGeo, mat);
    m.position.copy(pos);
    m.scale.setScalar(Math.min(0.65, Math.max(0.16, dist * 0.028)));
    group.add(m);
  }

  return {
    group: group,
    dispose: function () {
      group.removeFromParent();
      group.traverse(function (c) { if (c.isMesh && c.material) c.material.dispose(); });
      sphereGeo.dispose();
      planeGeo.dispose();
    }
  };
}

function buildFallbackHdrPmrem(scene, renderer) {
  let dirLight = null;
  let hemiLight = null;
  let ambLight = null;
  scene.traverseVisible(function (o) {
    if (o.isDirectionalLight && (!dirLight || o.intensity > dirLight.intensity)) dirLight = o;
    if (o.isHemisphereLight && !hemiLight) hemiLight = o;
    if (o.isAmbientLight && !ambLight) ambLight = o;
  });
  const bg = scene.background && scene.background.isColor ? scene.background : null;
  const fogCol = scene.fog && scene.fog.color && scene.fog.color.isColor ? scene.fog.color : null;
  const zenith = hemiLight ? hemiLight.color.clone() : (bg ? bg.clone().multiplyScalar(1.2) : new THREE.Color(0x4a7cc4));
  const horizon = fogCol ? fogCol.clone() : (hemiLight ? hemiLight.color.clone().lerp(new THREE.Color(0xffffff), 0.28) : new THREE.Color(0x9fc0de));
  const ground = hemiLight ? hemiLight.groundColor.clone() : (ambLight ? ambLight.color.clone().multiplyScalar(0.5) : new THREE.Color(0x282420));
  const skyScale = hemiLight ? Math.max(0.28, Math.min(0.75, hemiLight.intensity * 0.55)) : 0.55;
  const sunDir = new THREE.Vector3(0.45, 0.75, 0.45);
  const sunColor = new THREE.Color(0xfff0d4);
  let sunCore = 14.0;
  let sunGlow = 1.25;
  if (dirLight) {
    const p = dirLight.getWorldPosition(new THREE.Vector3());
    const t = dirLight.target ? dirLight.target.getWorldPosition(new THREE.Vector3()) : new THREE.Vector3();
    p.sub(t);
    if (p.lengthSq() > 1e-6) sunDir.copy(p).normalize();
    sunColor.copy(dirLight.color);
    sunCore = Math.min(18, Math.max(6, dirLight.intensity * 4.5));
    sunGlow = Math.min(1.6, Math.max(0.5, dirLight.intensity * 0.35));
  }

  const envScene = new THREE.Scene();
  const domeMat = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    toneMapped: false,
    uniforms: {
      uZenith: { value: zenith.multiplyScalar(skyScale) },
      uHorizon: { value: horizon.multiplyScalar(skyScale * 1.05) },
      uGround: { value: ground.multiplyScalar(Math.max(0.15, skyScale * 0.32)) },
      uSunDir: { value: sunDir },
      uSunColor: { value: sunColor },
      uSunGlow: { value: sunGlow },
      uSunCore: { value: sunCore }
    },
    vertexShader: "varying vec3 vDir; void main(){ vDir=normalize(position); gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0); }",
    fragmentShader: [
      "varying vec3 vDir;",
      "uniform vec3 uZenith, uHorizon, uGround, uSunDir, uSunColor;",
      "uniform float uSunGlow, uSunCore;",
      "void main() {",
      "  vec3 d = normalize(vDir);",
      "  vec3 col = d.y >= 0.0",
      "    ? mix(uHorizon, uZenith, pow(clamp(d.y, 0.0, 1.0), 0.55))",
      "    : mix(uHorizon * 0.45, uGround, pow(clamp(-d.y, 0.0, 1.0), 0.45));",
      "  float sDot = max(dot(d, normalize(uSunDir)), 0.0);",
      "  col += uSunColor * pow(sDot, 24.0) * uSunGlow;",
      "  col += uSunColor * smoothstep(0.9965, 0.9995, sDot) * uSunCore;",
      "  gl_FragColor = vec4(col, 1.0);",
      "}"
    ].join("\n")
  });
  const domeGeo = new THREE.SphereGeometry(40, 32, 20);
  envScene.add(new THREE.Mesh(domeGeo, domeMat));

  const prevTarget = renderer.getRenderTarget();
  const prevTm = renderer.toneMapping;
  const pmremGen = new THREE.PMREMGenerator(renderer);
  let pmremRT;
  try {
    renderer.toneMapping = THREE.NoToneMapping;
    pmremRT = pmremGen.fromScene(envScene, 0.02);
  } finally {
    renderer.toneMapping = prevTm;
    renderer.setRenderTarget(prevTarget);
    pmremGen.dispose();
    domeGeo.dispose();
    domeMat.dispose();
  }
  return pmremRT;
}

function installSceneEnvironment(scene, state, renderer) {
  if (!state || !state.pmrem) return;
  scene.environment = null;
  enhanceSceneMaterials(scene, renderer, state.pmrem);
}

function ensureFallbackEnv(scene, renderer) {
  if (!renderer || SHADING_STYLE.profile === "flat" || environmentSnapshots.has(scene)) return;
  try {
    const pmremRT = buildFallbackHdrPmrem(scene, renderer);
    const state = {
      cube: null,
      pmrem: pmremRT.texture,
      pmremRT: pmremRT,
      fallback: true,
      capturing: false,
      intensity: 1.05
    };
    environmentSnapshots.set(scene, state);
    installSceneEnvironment(scene, state, renderer);
  } catch (_error) {}
}

export function captureEnvironmentOnce(scene, renderer, options = {}) {
  const existing = environmentSnapshots.get(scene);
  if (existing && !existing.fallback) return existing.cube;

  enhanceSceneMaterials(scene, renderer);
  const cubeSize = TIER.envCubeSize;
  const target = new THREE.WebGLCubeRenderTarget(cubeSize, {
    type: THREE.HalfFloatType,
    generateMipmaps: true,
    minFilter: THREE.LinearMipmapLinearFilter
  });
  const camera = new THREE.CubeCamera(0.1, 1000, target);
  camera.userData.hmInternalCamera = true;
  for (let i = 0; i < camera.children.length; i++) {
    camera.children[i].userData.hmInternalCamera = true;
  }
  camera.position.fromArray(options.position || [0, 2, 0]);
  const hidden = (options.exclude || []).map(function (object) { return [object, object.visible]; });
  const bands = createHdrLightBands(scene, camera.position);

  const previousTarget = renderer.getRenderTarget();
  const previousFace = renderer.getActiveCubeFace();
  const previousMip = renderer.getActiveMipmapLevel();
  const previousXr = renderer.xr.enabled;
  const previousTm = renderer.toneMapping;

  // 抓取 cubemap 时为带静态 customProgramCacheKey 的材质隔离缓存键：
  // 线性 HDR 离屏渲染目标与 cubemap 同为 Linear/NoToneMapping，若不隔离，
  // captureEnvironmentOnce 之后才追加 onBeforeCompile（如平面反射）且未改 cacheKey 的材质会命中旧缓存而被跳过。
  const protoKey = THREE.Material.prototype.customProgramCacheKey;
  const patchedKeys = [];
  scene.traverse(function (obj) {
    if (!obj.isMesh || !obj.material) return;
    const list = Array.isArray(obj.material) ? obj.material : [obj.material];
    for (let i = 0; i < list.length; i++) {
      const m = list[i];
      if (m && typeof m.customProgramCacheKey === "function" && m.customProgramCacheKey !== protoKey) {
        const origFn = m.customProgramCacheKey;
        patchedKeys.push([m, origFn]);
        m.customProgramCacheKey = function () { return origFn.call(this) + "|hm-env"; };
      }
    }
  });

  if (existing) existing.capturing = true;
  let pmremRT = null;
  const pmremGen = new THREE.PMREMGenerator(renderer);
  try {
    for (let i = 0; i < hidden.length; i++) hidden[i][0].visible = false;
    if (bands.group.children.length > 0) scene.add(bands.group);
    scene.environment = null;
    renderer.toneMapping = THREE.NoToneMapping;
    // 绝不在此关闭 renderer.shadowMap.enabled：Three.js r170 首次编译自定义材质时会把无阴影变体写进缓存。
    camera.update(renderer, scene);
    bands.dispose();
    pmremRT = pmremGen.fromCubemap(target.texture);
  } catch (error) {
    bands.dispose();
    target.dispose();
    if (pmremRT) pmremRT.dispose();
    throw error;
  } finally {
    for (let i = 0; i < patchedKeys.length; i++) {
      patchedKeys[i][0].customProgramCacheKey = patchedKeys[i][1];
      patchedKeys[i][0].needsUpdate = true;
    }
    if (existing) existing.capturing = false;
    for (let i = 0; i < hidden.length; i++) hidden[i][0].visible = hidden[i][1];
    renderer.toneMapping = previousTm;
    renderer.xr.enabled = previousXr;
    renderer.setRenderTarget(previousTarget, previousFace, previousMip);
    pmremGen.dispose();
  }

  if (existing && existing.pmremRT) existing.pmremRT.dispose();
  const intensity = Number.isFinite(options.environmentIntensity) ? options.environmentIntensity : 1.15;
  const state = {
    cube: target.texture,
    pmrem: pmremRT.texture,
    pmremRT: pmremRT,
    fallback: false,
    capturing: false,
    intensity: intensity
  };
  environmentSnapshots.set(scene, state);
  installSceneEnvironment(scene, state, renderer);
  return state.cube;
}

/** 表面混合的起始参数；按场景尺度与概念图调整，尤其是控制斑块大小的 noiseScale。 */
export const BLEND_SURFACE_PARAMS = {
  // 斑块尺度与过渡锐度。noiseContrast 越大分界越硬，noiseOffset 为正则整体偏向第二层。
  noiseScale: 6.3,
  noiseContrast: 4.5,
  noiseOffset: 0.03,
  noiseOctaves: 2,
  noiseLacunarity: 4,
  // 叠在高度/坡度判据上的低频扰动，让分界不是一条干净的等高线。
  distortionScale: 4,
  // 三平面投影：法线权重的指数，越大三个投影面之间的过渡越窄。
  triplanarSharpness: 4,
  // 按高度混第二层：低于 elevationMin（世界米）的地方露第二层，smooth 是过渡带宽（米）。
  enableElevationBlend: false,
  elevationMin: 0.5,
  elevationBlendSmooth: 6,
  elevationNoiseStrength: 6,
  // 按坡度混第二层：坡角超过 cliffAngleMin（弧度，0.57 ≈ 33°）的地方露第二层。
  enableCliffBlend: false,
  cliffAngleMin: 0.57,
  cliffBlendSmooth: 0.3,
  cliffNoiseStrength: 0.1,
  // 高光：surfaceRoughness 控锐度（0.82 偏粗糙、保留柔和微反光），specStrength 控强度
  // （0 = 无高光；湿石/沥青/瓷砖/冰面给高值）。
  surfaceRoughness: 0.82,
  specStrength: 0.12
};

/**
 * 用原材质构建 lit ShaderMaterial（贴图 / 法线 / ORM 透传）。
 *
 * skinned=true 换用蒙皮版顶点着色器（骨骼动画才能变形）；其余 uniform、片元与光照完全一致，
 * 因此角色与场景共享同一套光照，不会出现「角色打光不对」。
 */
function buildLitMaterial(orig, skinned) {
  // 自动加载与业务手动调用可以叠加；保留已有贴图和调色参数。
  if (orig.userData && orig.userData.hmLitMaterial === true) return orig;
  const material = new THREE.ShaderMaterial({
    vertexShader: skinned ? LIT_SKINNED_VERT : LIT_VERT,
    fragmentShader: LIT_FRAG,
    toneMapped: SHADING_STYLE.toneMapped,
    lights: true,
    fog: true,
    vertexColors: orig.vertexColors === true,
    // 生成网格可能有薄片或局部反向面；默认关闭背面剔除（cull_disable）。
    side: THREE.DoubleSide,
    shadowSide: THREE.DoubleSide,
    defines: defaultCubeUvDefines(),
    uniforms: THREE.UniformsUtils.merge([THREE.UniformsLib.lights, THREE.UniformsLib.fog, {
      ...shadingUniforms(),
      map: { value: orig.map || null },
      mapTransform: { value: new THREE.Matrix3() },
      hasMap: { value: !!orig.map },
      normalMap: { value: orig.normalMap || null },
      normalMapTransform: { value: new THREE.Matrix3() },
      hasNormalMap: { value: !!orig.normalMap },
      normalScale: { value: orig.normalScale ? orig.normalScale.x : LIT_PARAMS.normalScale },
      ormMap: { value: orig.metalnessMap || orig.roughnessMap || null },
      ormMapTransform: { value: new THREE.Matrix3() },
      hasOrm: { value: !!(orig.metalnessMap || orig.roughnessMap) },
      // ★ 默认值必须按源材质分流 ★ 交付 GLB 走 MeshStandardMaterial，metalness/roughness
      // 一定有值，所以 1.0 的兜底从来没暴露过。但上传 FBX 走的是 MeshPhongMaterial，这两个
      // 字段根本不存在：吃到 metalness=1 后 lit 片元里 diffuseAmb = albedo*(1-metalness) 归零、
      // diffuseDir 只剩 20%，而金属反射又要 environment map（模板不配），于是「上传模型一调
      // applyLitMaterial 就全黑」。非 PBR 源按不反光的漫反射表面取默认：metalness 0、roughness
      // 0.75。实测车漆 albedo [176,176,175] 在旧默认下算成 [29,29,29]，新默认下保持原值。
      matMetalness: { value: orig.metalness != null ? orig.metalness : (orig.isMeshStandardMaterial || orig.isMeshPhysicalMaterial ? 1.0 : 0.0) },
      matRoughness: { value: orig.roughness != null ? orig.roughness : (orig.isMeshStandardMaterial || orig.isMeshPhysicalMaterial ? 1.0 : 0.75) },
      hmEnvMap: { value: null },
      hmHasEnvMap: { value: false },
      hmPmremMap: { value: null },
      hmHasPmrem: { value: false },
      hmEnvIntensity: { value: 1.15 },
      baseColor: { value: orig.color ? orig.color.clone() : new THREE.Color(0.8, 0.8, 0.8) },
      // 默认不启用高度雾衰减。
      fogHeightMax: { value: 1e9 }
    }])
  });
  // merge 会克隆纹理；保留原引用，让后续 repeat/offset/rotation 修改继续生效。
  material.uniforms.map.value = orig.map || null;
  material.uniforms.normalMap.value = orig.normalMap || null;
  material.uniforms.ormMap.value = orig.metalnessMap || orig.roughnessMap || null;
  const uvSlots = ["map", "normalMap", "ormMap"];
  const getUvCache = function (mat) {
    let slots = litUvCaches.get(mat);
    if (!slots) {
      slots = [
        { tex: null, auto: false, ox: 0, oy: 0, rx: 1, ry: 1, rot: 0, cx: 0, cy: 0 },
        { tex: null, auto: false, ox: 0, oy: 0, rx: 1, ry: 1, rot: 0, cx: 0, cy: 0 },
        { tex: null, auto: false, ox: 0, oy: 0, rx: 1, ry: 1, rot: 0, cx: 0, cy: 0 },
      ];
      litUvCaches.set(mat, slots);
    }
    return slots;
  };
  const syncUvTransforms = function (mat) {
    const slots = getUvCache(mat);
    let changed = false;
    for (let i = 0; i < 3; i++) {
      const name = uvSlots[i];
      const texture = mat.uniforms[name].value;
      const transform = mat.uniforms[name + "Transform"].value;
      const c = slots[i];
      if (texture) {
        if (texture.matrixAutoUpdate) {
          const ox = texture.offset.x, oy = texture.offset.y;
          const rx = texture.repeat.x, ry = texture.repeat.y;
          const rot = texture.rotation;
          const cx = texture.center.x, cy = texture.center.y;
          if (
            c.tex === texture && c.auto === true &&
            c.ox === ox && c.oy === oy &&
            c.rx === rx && c.ry === ry &&
            c.rot === rot &&
            c.cx === cx && c.cy === cy
          ) {
            continue;
          }
          texture.updateMatrix();
          transform.copy(texture.matrix);
          c.tex = texture; c.auto = true;
          c.ox = ox; c.oy = oy; c.rx = rx; c.ry = ry; c.rot = rot; c.cx = cx; c.cy = cy;
          changed = true;
        } else {
          const te = texture.matrix.elements;
          const me = transform.elements;
          let same = c.tex === texture && c.auto === false;
          if (same) {
            for (let k = 0; k < 9; k++) {
              if (me[k] !== te[k]) { same = false; break; }
            }
          }
          if (!same) {
            transform.copy(texture.matrix);
            c.tex = texture; c.auto = false;
            changed = true;
          }
        }
      } else if (c.tex !== null) {
        transform.identity();
        c.tex = null;
        c.auto = false;
        changed = true;
      }
    }
    return changed;
  };
  syncUvTransforms(material);
  let anisoApplied = false;
  material.onBeforeRender = function (renderer, scene) {
    let changed = syncShadingUniforms(this) === true;
    if (syncUvTransforms(this)) changed = true;
    if (!anisoApplied && renderer) {
      applyAnisotropy(this.uniforms.map.value, renderer);
      applyAnisotropy(this.uniforms.normalMap.value, renderer);
      anisoApplied = true;
    }
    const env = environmentSnapshots.get(scene);
    syncSceneShadingMeta(scene);
    const active = !!(env && !env.capturing);
    const nextCube = active ? (env.cube || null) : null;
    const nextHasEnv = !!nextCube;
    if (this.uniforms.hmEnvMap.value !== nextCube) {
      this.uniforms.hmEnvMap.value = nextCube;
      changed = true;
    }
    if (this.uniforms.hmHasEnvMap.value !== nextHasEnv) {
      this.uniforms.hmHasEnvMap.value = nextHasEnv;
      changed = true;
    }
    if (active && env.pmrem) {
      syncPmremDefines(this, env.pmrem);
      if (this.uniforms.hmPmremMap.value !== env.pmrem) {
        this.uniforms.hmPmremMap.value = env.pmrem;
        changed = true;
      }
      if (this.uniforms.hmHasPmrem.value !== true) {
        this.uniforms.hmHasPmrem.value = true;
        changed = true;
      }
      if (this.uniforms.hmEnvIntensity.value !== env.intensity) {
        this.uniforms.hmEnvIntensity.value = env.intensity;
        changed = true;
      }
    } else {
      if (this.uniforms.hmPmremMap.value !== null) {
        this.uniforms.hmPmremMap.value = null;
        changed = true;
      }
      if (this.uniforms.hmHasPmrem.value !== false) {
        this.uniforms.hmHasPmrem.value = false;
        changed = true;
      }
    }
    // 仅在 onBeforeRender 实际改动了 uniform 时置脏：Three.js 切材质/新帧首绘本就会上传一次
    // 全量 uniform，无条件置 uniformsNeedUpdate=true 会让每次绘制背靠背重复上传两遍。
    if (changed) this.uniformsNeedUpdate = true;
  };
  // 颜色贴图走 sRGB，数据贴图（法线 / ORM）走线性——搞反了法线会被当颜色解码、凹凸方向出错。
  const linearData = function (texture) {
    if (texture) { texture.colorSpace = THREE.LinearSRGBColorSpace; texture.needsUpdate = true; }
  };
  if (material.uniforms.map.value) {
    material.uniforms.map.value.colorSpace = THREE.SRGBColorSpace;
    material.uniforms.map.value.needsUpdate = true;
  }
  linearData(material.uniforms.normalMap.value);
  linearData(material.uniforms.ormMap.value);
  material.userData.hmLitMaterial = true;
  trackFactoryMaterial(material);
  return material;
}

/**
 * 给一个对象（GLB scene / group / mesh）套 lit 材质，并开启投射与接收阴影。
 *
 * ⚠️ 这是**受光**材质：若原材质是 unlit（MeshBasicMaterial，或靠 vertexColors 烘焙明暗的体素
 * 地形），换过来后亮度全由场景实时光照决定——场景没配光就是纯黑。
 *
 * SkinnedMesh（isMesh 也为 true）走蒙皮版顶点着色器，否则骨骼动画不会变形（人定格 T-pose）。
 */
export function applyLitMaterial(object) {
  if (!object) return object;
  object.traverse(function (child) {
    if (!child.isMesh || !child.material) return;
    // ★ 多材质网格必须逐个转换 ★ 一个 mesh 的 material 可以是数组（配合 geometry.groups
    // 分段用不同材质），上传 FBX 很常见——一台车的车身网格就有 4 个材质、10 个分段。
    // 把数组整体当成单个材质传下去不是「少转一层」而是直接崩：orig.map 在数组上命中的是
    // Array.prototype.map 这个函数（truthy），于是 syncUvTransforms 会去读它的 .matrix，
    // 在 transform.copy(undefined) 上抛 "Cannot read properties of undefined"。
    child.material = Array.isArray(child.material)
      ? child.material.map(function (one) {
          return buildLitMaterial(one, !!child.isSkinnedMesh);
        })
      : buildLitMaterial(child.material, !!child.isSkinnedMesh);
    child.castShadow = true;
    child.receiveShadow = true;
  });
  return object;
}

/** 局部点光/聚光阴影贴图分辨率：点光采用 4×2 拼图，256 单灯仅占 2MB（3 盏 6MB，省 75% 显存），聚光单面 1024 占 4MB。 */
const LOCAL_POINT_SHADOW_SIZE = 256;
const LOCAL_SPOT_SHADOW_SIZE = 1024;

/**
 * 投影光名额：主光之外，PC 档再给 TIER.localShadowLights 盏局部光阴影，移动端为 0。
 *
 * ★ 不再默认把未声明 castShadow 的点光自动升成 6 面 cube map 阴影 ★
 * 聚光只多画 1 遍场景，点光要画 6 个面（3 盏点光每帧全刷 = 18 遍全场景深度 pass）。
 * 规则：
 * 1. 聚光（SpotLight）与 Author 显式设了 castShadow=true 的点光按优先级占名额；
 * 2. 只有当场景既没有主光（main===null）也没有任何候选聚光/显式点光时（纯点光室内/夜景），
 *    才兜底自动开启最多 1 盏最强点光的阴影，避免纯点光室内完全无投影。
 * 其余方向光一律关掉：多张平行光阴影几乎不改善画面，而且方向光阴影盒覆盖整个场景、最贵。
 */
function assignShadowCasters(lights, main) {
  const budget = TIER.localShadowLights;
  const reach = (light) => (light.intensity || 0) * (light.distance > 0 ? light.distance : 50) * (light.isSpotLight ? 1.5 : 1);
  const eligible = lights
    .filter((light) => light !== main && light.visible && light.userData?.hmNoShadow !== true && (light.isSpotLight || (light.isPointLight && (light.castShadow || light.userData?.__hmShadowEligible === true))))
    .sort((a, b) => (b.castShadow ? 1 : 0) - (a.castShadow ? 1 : 0) || reach(b) - reach(a));
  // 截断超额投影灯前记录合法候选集：动态切池只在 Author 声明投影的灯/聚光（或纯点光兜底场景）间轮换，
  // 绝不误把阴影切给埋在玻璃灯罩或发光水晶网格内部的未标记装饰点光。
  for (let i = 0; i < eligible.length; i++) {
    eligible[i].userData.__hmShadowEligible = true;
  }
  const keep = new Set(eligible.slice(0, budget));
  if (!main && keep.size === 0 && budget > 0) {
    const fallbackPoints = lights
      .filter((light) => light.isPointLight && light.visible && light.userData?.hmNoShadow !== true)
      .sort((a, b) => reach(b) - reach(a));
    for (let i = 0; i < fallbackPoints.length; i++) {
      fallbackPoints[i].userData.__hmShadowEligible = true;
    }
    if (fallbackPoints[0]) keep.add(fallbackPoints[0]);
  }
  const kept = [];
  for (const light of lights) {
    if (light === main) continue;
    if (keep.has(light)) {
      configureLocalShadow(light, !light.castShadow);
      kept.push(light);
      continue;
    }
    if (light.castShadow) { light.castShadow = false; }
  }
  return kept;
}

/** 同步局部光阴影远裁面到有效射程并重算投影矩阵。 */
function syncLocalShadowFar(light) {
  light.shadow.camera.near = Math.max(0.1, light.shadow.camera.near || 0.1);
  if (light.isPointLight) {
    light.shadow.camera.far = light.distance > 0 ? Math.max(2, Math.min(light.distance, 35)) : 25;
  } else {
    light.shadow.camera.far = light.distance > 0
      ? Math.max(2, light.distance)
      : Math.max(20, Math.min(light.shadow.camera.far || 50, 80));
  }
  light.shadow.camera.updateProjectionMatrix();
}

/**
 * 规范化局部光阴影参数：
 * - 点光统一 256×256（匹配同类型池内零 RT 重建复用，同时把 3 盏点光阴影显存从 24MB 压到 6MB）；
 * - 聚光默认 1024×1024，Author 显式配置时保留 [512, 1024]；
 * - 收紧 shadow.camera.far 到有效射程，配合 Three.js 视锥剔除减少无效阴影 Draw Call；
 * - 保留 Author 已调好的 bias / normalBias 组合，仅在双方都为 0 时补默认值。
 */
function configureLocalShadow(light, newlyEnabled) {
  light.castShadow = true;
  const targetSize = light.isPointLight
    ? LOCAL_POINT_SHADOW_SIZE
    : newlyEnabled
      ? LOCAL_SPOT_SHADOW_SIZE
      : Math.min(Math.max(light.shadow.mapSize.x || LOCAL_SPOT_SHADOW_SIZE, 512), LOCAL_SPOT_SHADOW_SIZE);
  if (light.shadow.mapSize.x !== targetSize || light.shadow.mapSize.y !== targetSize) {
    light.shadow.mapSize.set(targetSize, targetSize);
    if (light.shadow.map) { light.shadow.map.dispose(); light.shadow.map = null; }
  }
  syncLocalShadowFar(light);
  if (light.shadow.bias === 0 && light.shadow.normalBias === 0) {
    light.shadow.bias = -0.002;
    light.shadow.normalBias = 0.02;
  }
}

/**
 * 局部光阴影高性能调度器（Step 1，零 Shader 修改、零局中重编译）：
 * 1. 视锥 + 距离剔除：灯的作用球（1.15× 射程）离开相机视锥或超距时跳过渲染（首次未分配 RT 必先完成烘焙）；
 * 2. 动静分离缓存：追踪灯光自身、作用球内所有 castShadow 网格的平移/3轴旋转/显隐跳变/新增移除、
 *    InstancedMesh 实例变更与 SkinnedMesh，静态无动态物体闯入时复用烘焙阴影（每 60 帧保底刷新）；
 * 3. 远距降频 + 分帧轮转：距相机 >22m 的静止灯降频至 ~10Hz；每帧最多刷新 1 盏点光（6 pass）
 *    与最多 2 盏聚光（2 pass），并通过 pendingDirty 确保单帧瞬时变化（如道具消失）顺延不丢；
 * 4. 动态最近 N 灯池（仅在合法投影候选中同类型互换，保 NUM_*_LIGHT_SHADOWS 恒定 → 0 重编译）：
 *    按视锥 + 强度×射程/距离² + 1.5× 迟滞阈值把阴影名额自动切给玩家附近最显眼的同类型局部光；
 *    切池时直接移交同尺寸 WebGLRenderTarget（零 GPU 分配/销毁卡顿），并用 shadow.intensity 平滑淡入。
 */
function installLocalShadowScheduler(scene, mainLight, initialKept) {
  if (!scene || TIER.localShadowLights <= 0) return;
  const existing = scene.userData.hmLocalShadowSched;
  // 没有活跃局部阴影光且此前未安装时，不挂任何每帧钩子（零额外开销）。
  // 尊重 Author 显式设的 autoUpdate=false，但重复调用 setupLighting 时保留我们自己已接管的灯。
  const initialSlots = (initialKept || []).filter(function (l) {
    return l && l.castShadow && l.shadow && (l.shadow.autoUpdate !== false || (existing && existing.lightMeta.has(l)));
  });
  if (initialSlots.length === 0 && !existing) return;

  const state = existing || (scene.userData.hmLocalShadowSched = {
    installed: false,
    mainLight: null,
    slots: [],
    allLocalLights: [],
    casterEntries: [],
    pendingTopologyDirty: [],
    casterMeta: new WeakMap(),
    lightMeta: new WeakMap(),
    schedFrame: 0,
    lastScanFrame: -999,
    camPos: new THREE.Vector3(),
    tmpPos: new THREE.Vector3(),
    tmpTarget: new THREE.Vector3(),
    projScreen: new THREE.Matrix4(),
    frustum: new THREE.Frustum(),
    sphere: new THREE.Sphere(),
    stats: { activeSlots: 0, updates: 0, skips: 0, swaps: 0, lastFrameUpdates: 0, lastFrameSkips: 0 },
  });
  scene.userData.hmLocalShadowStats = state.stats;
  state.mainLight = mainLight || null;
  state.slots = initialSlots;
  state.lastScanFrame = -999;

  const getMeta = function (l) {
    let m = state.lightMeta.get(l);
    if (!m) {
      m = {
        baked: false,
        needsImmediateBake: false,
        pendingDirty: false,
        lx: NaN, ly: NaN, lz: NaN,
        tx: NaN, ty: NaN, tz: NaN,
        angle: NaN, dist: NaN,
        lastUpdateFrame: -999,
        movingFrames: 0,
        targetIntensity: typeof l.shadow.intensity === "number" ? l.shadow.intensity : 1,
        fade: 1,
      };
      state.lightMeta.set(l, m);
    }
    return m;
  };

  for (let i = 0; i < state.slots.length; i++) {
    const l = state.slots[i];
    const m = getMeta(l);
    m.baked = false;
    m.needsImmediateBake = false;
    m.pendingDirty = false;
    m.fade = 1;
    l.shadow.autoUpdate = false;
    l.shadow.needsUpdate = true;
  }
  state.stats.activeSlots = state.slots.length;

  const isAttachedToScene = function (obj) {
    let cur = obj;
    while (cur) {
      if (cur === scene) return true;
      cur = cur.parent;
    }
    return false;
  };

  const rescanScene = function () {
    const hadPrevScan = state.lastScanFrame >= 0;
    const prevEntries = state.casterEntries;
    const locals = [];
    const entries = [];
    const seen = hadPrevScan ? new Set() : null;
    scene.traverse(function (o) {
      if ((o.isPointLight || o.isSpotLight) && o !== state.mainLight) {
        locals.push(o);
      } else if ((o.isMesh || o.isSkinnedMesh) && o.castShadow) {
        if (seen) seen.add(o);
        let rec = state.casterMeta.get(o);
        if (!rec) {
          const e = o.matrixWorld.elements;
          let rad = 2.5;
          if (o.geometry) {
            if (!o.geometry.boundingSphere && typeof o.geometry.computeBoundingSphere === "function") {
              o.geometry.computeBoundingSphere();
            }
            if (o.geometry.boundingSphere && Number.isFinite(o.geometry.boundingSphere.radius)) {
              const sx = Math.hypot(e[0], e[1], e[2]);
              const sy = Math.hypot(e[4], e[5], e[6]);
              const sz = Math.hypot(e[8], e[9], e[10]);
              const maxScale = Math.max(sx, sy, sz, 0.01);
              rad = Math.max(1.0, Math.min(o.geometry.boundingSphere.radius * maxScale, 16));
            }
          }
          rec = {
            x: e[12], y: e[13], z: e[14],
            r0: e[0], r1: e[1], r2: e[2], r5: e[5], r6: e[6], r10: e[10],
            rad: rad,
            vis: Boolean(o.visible),
            isInstanced: Boolean(o.isInstancedMesh),
            instVer: o.isInstancedMesh && o.instanceMatrix ? o.instanceMatrix.version : -1,
            instCount: o.isInstancedMesh ? o.count : -1,
            dirty: Boolean(o.isSkinnedMesh),
            globalDirty: false,
          };
          state.casterMeta.set(o, rec);
          if (hadPrevScan && o.visible) {
            state.pendingTopologyDirty.push({
              x: rec.x, y: rec.y, z: rec.z, rad: rec.rad, isGlobal: rec.isInstanced,
            });
          }
        }
        entries.push({ o: o, rec: rec });
      }
    });
    if (seen) {
      for (let i = 0; i < prevEntries.length; i++) {
        const prev = prevEntries[i];
        if (!seen.has(prev.o) && prev.rec.vis) {
          state.pendingTopologyDirty.push({
            x: prev.rec.x, y: prev.rec.y, z: prev.rec.z, rad: prev.rec.rad, isGlobal: prev.rec.isInstanced,
          });
        }
      }
    }
    state.allLocalLights = locals;
    state.casterEntries = entries;
    state.lastScanFrame = state.schedFrame;
  };

  const transferShadowSlot = function (slotIdx, nextLight, immediate) {
    const oldL = state.slots[slotIdx];
    if (!oldL || !nextLight || oldL === nextLight) return;
    if (oldL.isPointLight !== nextLight.isPointLight) return;
    const oldMeta = getMeta(oldL);
    oldL.shadow.intensity = oldMeta.targetIntensity;
    oldL.castShadow = false;
    oldL.shadow.autoUpdate = true;
    oldL.shadow.needsUpdate = false;

    const targetSize = nextLight.isPointLight
      ? LOCAL_POINT_SHADOW_SIZE
      : Math.min(Math.max(oldL.shadow.mapSize.x || LOCAL_SPOT_SHADOW_SIZE, 512), LOCAL_SPOT_SHADOW_SIZE);
    nextLight.shadow.mapSize.set(targetSize, targetSize);
    // 同类型同尺寸直接移交现有 WebGLRenderTarget：0 显存重建、0 帧尖刺、0 Shader 重编译。
    const reusedMap = Boolean(
      oldL.shadow.map &&
      !nextLight.shadow.map &&
      oldL.shadow.mapSize.x === targetSize &&
      oldL.shadow.mapSize.y === targetSize,
    );
    if (reusedMap) {
      nextLight.shadow.map = oldL.shadow.map;
      oldL.shadow.map = null;
    } else if (oldL.shadow.map) {
      oldL.shadow.map.dispose();
      oldL.shadow.map = null;
    }

    configureLocalShadow(nextLight, false);
    nextLight.shadow.autoUpdate = false;
    nextLight.shadow.needsUpdate = true;
    const nextMeta = getMeta(nextLight);
    nextMeta.baked = false;
    nextMeta.pendingDirty = false;
    // 移交了旧灯 RT 或残留历史 RT 时必须在本帧立刻重绘，避免采样到旧深度图。
    nextMeta.needsImmediateBake = Boolean(reusedMap || nextLight.shadow.map);
    nextMeta.lastUpdateFrame = -999;
    nextMeta.fade = immediate ? 1 : 0.08;
    nextLight.shadow.intensity = nextMeta.targetIntensity * nextMeta.fade;
    state.slots[slotIdx] = nextLight;
    state.stats.swaps += 1;
  };

  const runSchedule = function (renderer, camera) {
    if (!renderer || !renderer.shadowMap || !renderer.shadowMap.enabled) return;
    // 辅助渲染（平面反射、跳阴影帧、深度预通）本帧不会画阴影，直接跳过避免误消耗轮转名额。
    if (!renderer.shadowMap.autoUpdate && !renderer.shadowMap.needsUpdate) return;
    if (scene.overrideMaterial) return;
    if (!camera || camera.userData?.hmInternalCamera || camera.parent?.isCubeCamera) return;
    // 跳过斜裁剪投影相机（如平面反射镜像相机）。
    if (camera.isPerspectiveCamera && camera.projectionMatrix) {
      const pe = camera.projectionMatrix.elements;
      if (Math.abs(pe[2]) > 1e-4 || Math.abs(pe[6]) > 1e-4) return;
    }
    if (state.slots.length === 0) return;

    // 剔除已移除或被 Author 显式关掉投影的槽位。
    for (let i = state.slots.length - 1; i >= 0; i--) {
      const s = state.slots[i];
      if (!s || !s.castShadow || !isAttachedToScene(s)) {
        state.slots.splice(i, 1);
      }
    }
    state.stats.activeSlots = state.slots.length;
    if (state.slots.length === 0) return;

    state.schedFrame += 1;
    const isWarmup = Boolean(scene.userData && scene.userData.__hmWarmupActive);
    if (state.schedFrame - state.lastScanFrame >= 30 || state.lastScanFrame < 0) {
      rescanScene();
    }

    camera.getWorldPosition(state.camPos);
    state.projScreen.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    state.frustum.setFromProjectionMatrix(state.projScreen);

    // 1. 动态最近 N 灯池：首帧/warmup 允许收敛全部槽位，正常局中每 15 帧最多换 1 槽（1.5× 迟滞防抖）。
    //    只在 __hmShadowEligible 合法候选中轮换，不误给埋在灯罩内的未标记装饰点光开阴影。
    const allowPoolCheck = isWarmup || state.schedFrame === 1 || state.schedFrame % 15 === 0;
    if (allowPoolCheck && state.allLocalLights.length > state.slots.length) {
      const scoreLight = function (l, requireVisibleInFrustum) {
        l.getWorldPosition(state.tmpPos);
        const rad = (l.distance > 0 ? l.distance : 25) * 1.15;
        const d = state.tmpPos.distanceTo(state.camPos);
        state.sphere.set(state.tmpPos, rad);
        const inF = state.frustum.intersectsSphere(state.sphere);
        if (requireVisibleInFrustum && (!inF || d > rad + 45)) return -1;
        const distClamped = Math.max(2, d);
        const m = state.lightMeta.get(l);
        const movingBoost = m && m.movingFrames > 0 ? 2.0 : 1.0;
        return (inF ? 10 : 0.15) * movingBoost * ((l.intensity || 1) * Math.min(rad, 30)) / (distClamped * distClamped);
      };
      const maxSwaps = isWarmup || state.schedFrame === 1 ? state.slots.length : 1;
      for (let sw = 0; sw < maxSwaps; sw++) {
        let swappedThisPass = false;
        for (const isPoint of [true, false]) {
          let worstIdx = -1;
          let worstScore = Infinity;
          for (let i = 0; i < state.slots.length; i++) {
            const l = state.slots[i];
            if (Boolean(l.isPointLight) !== isPoint) continue;
            if (l.userData && l.userData.hmPinShadow === true) continue;
            const sc = scoreLight(l, false);
            if (sc < worstScore) { worstScore = sc; worstIdx = i; }
          }
          if (worstIdx < 0) continue;
          let bestCand = null;
          let bestScore = -1;
          for (let j = 0; j < state.allLocalLights.length; j++) {
            const c = state.allLocalLights[j];
            if (Boolean(c.isPointLight) !== isPoint) continue;
            if (c.castShadow || !c.visible || (c.intensity || 0) <= 0.05) continue;
            if (!c.userData || c.userData.__hmShadowEligible !== true || c.userData.hmNoShadow === true) continue;
            if (!isAttachedToScene(c)) continue;
            const sc = scoreLight(c, true);
            if (sc > bestScore) { bestScore = sc; bestCand = c; }
          }
          if (bestCand && bestScore > worstScore * 1.5) {
            transferShadowSlot(worstIdx, bestCand, isWarmup || state.schedFrame === 1);
            swappedThisPass = true;
            break;
          }
        }
        if (!swappedThisPass) break;
      }
    }

    // 2. Warmup 阶段全量刷新全部活跃局部阴影光，确保所有 RT 与距离/深度 Shader 在加载页下编完。
    if (isWarmup) {
      for (let i = 0; i < state.slots.length; i++) {
        const l = state.slots[i];
        const m = getMeta(l);
        l.getWorldPosition(state.tmpPos);
        l.shadow.autoUpdate = false;
        l.shadow.needsUpdate = true;
        m.baked = true;
        m.needsImmediateBake = false;
        m.pendingDirty = false;
        m.lx = state.tmpPos.x; m.ly = state.tmpPos.y; m.lz = state.tmpPos.z;
        m.dist = l.distance || 0;
        m.angle = l.angle || 0;
        m.lastUpdateFrame = state.schedFrame;
        m.fade = 1;
        l.shadow.intensity = m.targetIntensity;
      }
      state.pendingTopologyDirty.length = 0;
      state.stats.lastFrameUpdates = state.slots.length;
      state.stats.lastFrameSkips = 0;
      state.stats.updates += state.slots.length;
      return;
    }

    // 3. 更新平滑淡入 + 检测运动/旋转/显隐跳变/InstancedMesh 实例变更的 castShadow 网格。
    for (let i = 0; i < state.slots.length; i++) {
      const l = state.slots[i];
      const m = getMeta(l);
      if (m.fade < 1) {
        m.fade = Math.min(1, m.fade + 0.08);
        l.shadow.intensity = m.targetIntensity * m.fade;
      } else if (typeof l.shadow.intensity === "number") {
        m.targetIntensity = l.shadow.intensity;
      }
    }

    const entries = state.casterEntries;
    const casterCount = entries.length;
    for (let i = 0; i < casterCount; i++) {
      const entry = entries[i];
      const o = entry.o;
      const rec = entry.rec;
      const curVis = Boolean(o.visible);
      const visChanged = curVis !== rec.vis;
      rec.vis = curVis;
      rec.globalDirty = false;
      if (!curVis) {
        // 物体刚隐藏/被拾取的一帧必须标脏，清掉地面残影；之后继续隐藏则不再标脏。
        rec.dirty = visChanged;
        rec.globalDirty = visChanged && rec.isInstanced;
        continue;
      }
      if (o.isSkinnedMesh) {
        rec.dirty = true;
        continue;
      }
      let moved = visChanged;
      const e = o.matrixWorld.elements;
      const dx = e[12] - rec.x;
      const dy = e[13] - rec.y;
      const dz = e[14] - rec.z;
      const dr0 = e[0] - rec.r0;
      const dr1 = e[1] - rec.r1;
      const dr2 = e[2] - rec.r2;
      const dr5 = e[5] - rec.r5;
      const dr6 = e[6] - rec.r6;
      const dr10 = e[10] - rec.r10;
      if (
        dx * dx + dy * dy + dz * dz +
        dr0 * dr0 + dr1 * dr1 + dr2 * dr2 + dr5 * dr5 + dr6 * dr6 + dr10 * dr10 > 1e-4
      ) {
        rec.x = e[12]; rec.y = e[13]; rec.z = e[14];
        rec.r0 = e[0]; rec.r1 = e[1]; rec.r2 = e[2];
        rec.r5 = e[5]; rec.r6 = e[6]; rec.r10 = e[10];
        moved = true;
      }
      if (rec.isInstanced) {
        const ver = o.instanceMatrix ? o.instanceMatrix.version : -1;
        const cnt = o.count;
        if (ver !== rec.instVer || cnt !== rec.instCount) {
          rec.instVer = ver;
          rec.instCount = cnt;
          moved = true;
        }
        if (moved) rec.globalDirty = true;
      }
      rec.dirty = moved;
    }

    // 4. 逐灯做视锥剔除、动静判定与远距降频，选出本帧需要刷新的候选。
    const urgent = [];
    const dirtyPoint = [];
    const dirtySpot = [];
    const topoDirty = state.pendingTopologyDirty;
    let frameSkips = 0;

    for (let i = 0; i < state.slots.length; i++) {
      const l = state.slots[i];
      l.shadow.autoUpdate = false;
      l.shadow.needsUpdate = false;
      const m = getMeta(l);
      const unallocated = !l.shadow.map;
      const mustBakeNow = unallocated || m.needsImmediateBake;

      if (!mustBakeNow && (!l.visible || (l.intensity || 0) <= 0.001)) {
        frameSkips += 1;
        continue;
      }
      l.getWorldPosition(state.tmpPos);
      const rad = (l.distance > 0 ? l.distance : 25) * 1.15;
      const distToCam = state.tmpPos.distanceTo(state.camPos);
      state.sphere.set(state.tmpPos, rad);

      const distChanged = Number.isFinite(m.dist) && Math.abs((l.distance || 0) - m.dist) > 0.1;
      if (distChanged) {
        syncLocalShadowFar(l);
      }

      if (l.isSpotLight && l.target) {
        if (l.target.parent) l.target.getWorldPosition(state.tmpTarget);
        else state.tmpTarget.copy(l.target.position);
      }

      if (mustBakeNow) {
        urgent.push({
          l: l, m: m,
          x: state.tmpPos.x, y: state.tmpPos.y, z: state.tmpPos.z,
          tx: l.isSpotLight && l.target ? state.tmpTarget.x : 0,
          ty: l.isSpotLight && l.target ? state.tmpTarget.y : 0,
          tz: l.isSpotLight && l.target ? state.tmpTarget.z : 0,
          priority: 2000,
        });
        continue;
      }

      if (distToCam > rad + 45 || !state.frustum.intersectsSphere(state.sphere)) {
        frameSkips += 1;
        continue;
      }

      let lightMoved = !m.baked || distChanged ||
        Math.hypot(state.tmpPos.x - m.lx, state.tmpPos.y - m.ly, state.tmpPos.z - m.lz) > 0.015;
      if (l.isSpotLight && l.target) {
        if (
          Math.hypot(state.tmpTarget.x - m.tx, state.tmpTarget.y - m.ty, state.tmpTarget.z - m.tz) > 0.015 ||
          Math.abs((l.angle || 0) - m.angle) > 0.005
        ) {
          lightMoved = true;
        }
      }
      if (lightMoved) m.movingFrames = 10;
      else if (m.movingFrames > 0) m.movingFrames -= 1;

      let hasDynamicInside = false;
      if (!lightMoved) {
        for (let k = 0; k < topoDirty.length; k++) {
          const td = topoDirty[k];
          if (td.isGlobal) { hasDynamicInside = true; break; }
          const rCheck = rad + td.rad;
          const dx = td.x - state.tmpPos.x;
          const dy = td.y - state.tmpPos.y;
          const dz = td.z - state.tmpPos.z;
          if (dx * dx + dy * dy + dz * dz <= rCheck * rCheck) {
            hasDynamicInside = true;
            break;
          }
        }
      }
      if (!lightMoved && !hasDynamicInside) {
        for (let k = 0; k < casterCount; k++) {
          const rec = entries[k].rec;
          if (!rec.dirty) continue;
          if (rec.globalDirty) { hasDynamicInside = true; break; }
          const rCheck = rad + rec.rad;
          const dx = rec.x - state.tmpPos.x;
          const dy = rec.y - state.tmpPos.y;
          const dz = rec.z - state.tmpPos.z;
          if (dx * dx + dy * dy + dz * dz <= rCheck * rCheck) {
            hasDynamicInside = true;
            break;
          }
        }
      }
      // 瞬时变化（如道具消失或刚体单帧位移）记住 pendingDirty，即使本帧因轮转顺延也不丢失。
      if (hasDynamicInside) m.pendingDirty = true;

      const age = state.schedFrame - m.lastUpdateFrame;
      // 静态灯且射程内无运动/待刷新变化：复用烘焙阴影，每 60 帧保底刷新一次。
      if (!lightMoved && !m.pendingDirty && age < 60) {
        frameSkips += 1;
        continue;
      }
      // 远距静止灯（>22m）降频至 ~10Hz，避免远处呼吸 NPC 拖慢近景。
      if (!lightMoved && distToCam > 22 && age < 6) {
        frameSkips += 1;
        continue;
      }

      const priority =
        (!m.baked ? 1000 : 0) +
        (lightMoved ? 250 : 0) +
        age * 10 -
        distToCam * 0.25;
      const item = {
        l: l, m: m,
        x: state.tmpPos.x, y: state.tmpPos.y, z: state.tmpPos.z,
        tx: l.isSpotLight && l.target ? state.tmpTarget.x : 0,
        ty: l.isSpotLight && l.target ? state.tmpTarget.y : 0,
        tz: l.isSpotLight && l.target ? state.tmpTarget.z : 0,
        priority: priority,
      };
      if (l.isPointLight) dirtyPoint.push(item);
      else dirtySpot.push(item);
    }
    topoDirty.length = 0;

    // 5. 分帧预算：未分配 RT/刚切池必在本帧完成，常规刷新每帧最多 1 盏点光（6 pass）与 2 盏聚光（2 pass）。
    let frameUpdates = 0;
    const commitBatch = function (list, limit) {
      if (list.length > 1) list.sort(function (a, b) { return b.priority - a.priority; });
      const n = Math.min(list.length, limit);
      for (let i = 0; i < n; i++) {
        const c = list[i];
        c.l.shadow.needsUpdate = true;
        c.m.baked = true;
        c.m.needsImmediateBake = false;
        c.m.pendingDirty = false;
        c.m.lx = c.x; c.m.ly = c.y; c.m.lz = c.z;
        c.m.tx = c.tx; c.m.ty = c.ty; c.m.tz = c.tz;
        c.m.angle = c.l.angle || 0;
        c.m.dist = c.l.distance || 0;
        c.m.lastUpdateFrame = state.schedFrame;
        frameUpdates += 1;
      }
      frameSkips += Math.max(0, list.length - n);
    };
    commitBatch(urgent, urgent.length);
    commitBatch(dirtyPoint, 1);
    commitBatch(dirtySpot, 2);

    state.stats.lastFrameUpdates = frameUpdates;
    state.stats.lastFrameSkips = frameSkips;
    state.stats.updates += frameUpdates;
    state.stats.skips += frameSkips;
  };

  state.run = runSchedule;
  if (!state.installed) {
    const prev = scene.onBeforeRender;
    scene.onBeforeRender = function (r, renderScene, camera, renderTarget, material, group) {
      if (state.run) state.run(r, camera);
      if (typeof prev === "function") prev.call(this, r, renderScene, camera, renderTarget, material, group);
    };
    state.installed = true;
  }
}

/** 配置主光阴影范围、分辨率及相机跟随。
 * 默认模式创建基础光照；{ adopt: true } 使用已有灯光，保留颜色、强度、方向与背景。
 * 材质通过 lights:true 接收场景灯光，不要求灯光由本函数创建。 */
export function setupLighting(scene, renderer, opts) {
  const options = opts || {};
  const adopt = !!options.adopt;
  syncSceneShadingMeta(scene);
  // adopt 时不动背景色（夜空/水下色是那套方案的一部分）。
  if (!adopt && (scene.background === null || scene.background === undefined)) {
    scene.background = new THREE.Color(0x2a2a3e);
  }
  if (renderer && SHADING_STYLE.profile === "default") {
    tuneLightingContrast(scene);
    enhanceSceneMaterials(scene, renderer);
  }

  /**
   * ★ 主光门槛，踩坑补出来的 ★ 原策略是「有 DirectionalLight 就无条件当主光」，遇到夜景室内
   * 直接翻车：某雨夜书桌场景有 moon（Directional，强度 0.28，自称只是勾一下窗框）和 lampLight
   * （Spot，强度 60，台灯打在书上——夜晚室内真正的主光）。月光当上主光独占阴影后，shader 走
   * 「NUM_DIR_LIGHT_SHADOWS > 0」分支，阴影只衰减那 0.28，强度 60 的台灯完全不吃阴影。
   * 结果满场 castShadow=true、深度 pass 照跑，而阴影只压暗画面不到 1% 的光照 → 肉眼等于没影子。
   *
   * ★ 不跨类型比强度 ★ 方向光 intensity 是 lux、聚光是 candela，量纲不同不可直接比。
   */
  const MAIN_DIR_MIN = 0.5;
  let dir = null;
  let ambient = null;
  let hemi = null;
  let adopted = false;
  const allShadowCasters = [];
  if (adopt) {
    const dirs = [];
    const spots = [];
    scene.traverse(function (object) {
      if (!ambient && object.isAmbientLight) ambient = object;
      if (!hemi && object.isHemisphereLight) hemi = object;
      if (object.isDirectionalLight) dirs.push(object);
      if (object.isSpotLight) spots.push(object);
      if (object.isDirectionalLight || object.isSpotLight || object.isPointLight) allShadowCasters.push(object);
    });
    // ① 够强的方向光（通常就是太阳/月亮）：优先选已显式开启 castShadow 的方向光，同级按强度最大，
    //    避免场景里先添加的低角度补光（如 intensity=0.85）抢走太阳主光（如 intensity=4.05）的投影权。
    const pickMainDirectional = function (candidates) {
      if (candidates.length === 0) return null;
      return candidates.reduce(function (best, candidate) {
        const bestCast = best.castShadow ? 1 : 0;
        const candCast = candidate.castShadow ? 1 : 0;
        if (candCast !== bestCast) return candCast > bestCast ? candidate : best;
        return (candidate.intensity || 0) > (best.intensity || 0) ? candidate : best;
      });
    };
    dir = pickMainDirectional(dirs.filter(function (light) { return (light.intensity || 0) >= MAIN_DIR_MIN; }));
    // ② 没有 → 从聚光里挑：强度 × 有效射程。主光通常又强又远（舞台顶光/台灯），
    //    气氛光（烛台、灯笼）强度低射程近。同为聚光，量纲一致可比。
    if (!dir && spots.length > 0) {
      dir = spots.reduce(function (best, spot) {
        const weight = function (light) {
          return (light.intensity || 0) * (light.distance > 0 ? light.distance : 1000);
        };
        return weight(spot) > weight(best) ? spot : best;
      });
    }
    // ③ 仍没有 → 兜底接管任意方向光（含弱光）：没有聚光可替补时，弱月光也是全场唯一全局光。
    if (!dir && dirs.length > 0) dir = pickMainDirectional(dirs);
    adopted = !!dir;
  }

  let lightOffset;
  if (adopted) {
    lightOffset = dir.position.clone().sub(dir.target ? dir.target.position : new THREE.Vector3());
    // 位置与目标重合的光没有方向可言。
    if (lightOffset.lengthSq() < 1e-4) lightOffset = new THREE.Vector3(20, 35, 20);
  } else if (adopt) {
    /** adopt 模式没有可用 Directional/Spot 主光时不新增灯光；关闭无效投影，保留渲染器阴影能力。 */
    const keptLocals = assignShadowCasters(allShadowCasters, null);
    installLocalShadowScheduler(scene, null, keptLocals);
    if (renderer) {
      renderer.shadowMap.enabled = true;
      renderer.shadowMap.type = THREE.PCFSoftShadowMap;
      ensureFallbackEnv(scene, renderer);
    }
    return { dir: null, ambient: ambient, hemi: hemi, updateShadow: function () {}, adopted: false };
  } else {
    lightOffset = new THREE.Vector3(20, 35, 20);
    dir = new THREE.DirectionalLight(0xffffff, 2.5);
    dir.position.copy(lightOffset);
    scene.add(dir);
  }

  /** adopt 模式接管已有主光；识别 Three.js 默认 ±5m 盒并扩展过短的动态阴影盒，避免远景断影。 */
  const keptLocals = assignShadowCasters(allShadowCasters, dir);
  installLocalShadowScheduler(scene, dir, keptLocals);
  const cam0 = dir.shadow.camera;
  const isDefaultOrtho = !dir.isSpotLight &&
    Math.abs((cam0.right - cam0.left) - 10) < 0.5 &&
    Math.abs((cam0.top - cam0.bottom) - 10) < 0.5;
  const hadExplicitFrustum = adopted && dir.castShadow && !isDefaultOrtho;
  const authoredHalf = hadExplicitFrustum && !dir.isSpotLight
    ? Math.max(cam0.right - cam0.left, cam0.top - cam0.bottom) * 0.5
    : 0;
  const isLargeStaticBox = authoredHalf >= 100 || (renderer && renderer.shadowMap.autoUpdate === false);
  let frustumExpanded = false;
  dir.castShadow = true;
  if (dir.isSpotLight) {
    if (!hadExplicitFrustum) {
      // 聚光的 shadow.camera 是 PerspectiveCamera，没有 left/right/top/bottom；视锥由光锥角决定，
      // 只需给 near/far。写 camera.left = … 无效（静默失败）。
      const span = adopted ? Math.max(50, Math.abs(lightOffset.y) * 1.5) : 50;
      cam0.near = 0.5;
      cam0.far = Math.max(200, dir.distance > 0 ? dir.distance : span * 4);
    }
  } else if (!isLargeStaticBox) {
    // 过小/默认正交盒（如 ±5m / ±27m / ±32m / ±52m）扩展到半宽 >= 75m（150m 盒，前移 0.62×half 后前方覆盖约 121m）。
    // 仅在首次接管未配视锥时按光源高度估算初始跨度，重复调用 setupLighting 保持幂等。
    const heightSpan = !hadExplicitFrustum && adopted ? Math.min(96, Math.abs(lightOffset.y) * 1.5) : 0;
    const span = Math.max(75, authoredHalf, heightSpan);
    if (!hadExplicitFrustum || span > authoredHalf + 0.5) {
      cam0.left = -span; cam0.right = span; cam0.top = span; cam0.bottom = -span;
      frustumExpanded = true;
    }
    const minLightDist = Math.max(lightOffset.length(), span * 2.2);
    lightOffset.normalize().multiplyScalar(minLightDist);
    cam0.near = 0.5;
    cam0.far = Math.max(cam0.far || 0, minLightDist + span * 2.6, 260);
    dir.position.copy(dir.target ? dir.target.position : new THREE.Vector3()).add(lightOffset);
  }
  const hadShadowSetup = hadExplicitFrustum;
  // 主光阴影分辨率跟档位走：PC 上限 2048，移动端上限 1024。
  // Three.js 默认构造的 512 视为未显式配置，按档位升到 mainSize；显式更大的值按档位封顶，
  // 避免 4096×4096（16.7M 纹素）深度 pass 拖垮填充率。
  const mainSize = TIER.mainShadowMapSize;
  const authored = hadShadowSetup ? Math.max(dir.shadow.mapSize.x, dir.shadow.mapSize.y) : 0;
  const size = authored <= 512 ? mainSize : Math.min(authored, mainSize);
  if (dir.shadow.mapSize.x !== size || dir.shadow.mapSize.y !== size) {
    dir.shadow.mapSize.set(size, size);
    // 已经画过一帧时旧贴图还按原尺寸分配着，丢掉让渲染器按新尺寸重建。
    if (dir.shadow.map) { dir.shadow.map.dispose(); dir.shadow.map = null; }
  }
  // 作者只改 shadow.camera 的属性（left/right/top/bottom/near/far）而漏掉重算矩阵时，
  // projectionMatrix 会静默停留在构造默认值（正交 ±5），阴影范围与配置对不上。
  // 这里无条件同步一次：作者已经调过时得到同样的矩阵，属幂等操作。
  dir.shadow.camera.updateProjectionMatrix();
  // castShadow alone does not configure acne prevention. Preserve tuned pairs (including
  // a deliberate zero on one axis); normalBias is half a shadow texel in world units.
  const footprint = dir.isSpotLight
    ? 2 * Math.tan(dir.angle) * Math.max(dir.shadow.camera.near, dir.getWorldPosition(new THREE.Vector3()).distanceTo(dir.target.getWorldPosition(new THREE.Vector3())))
    : Math.max(dir.shadow.camera.right - dir.shadow.camera.left, dir.shadow.camera.top - dir.shadow.camera.bottom);
  const halfTexelBias = footprint / Math.max(1, Math.min(dir.shadow.mapSize.x, dir.shadow.mapSize.y)) * 0.5;
  if (dir.shadow.bias === 0 && dir.shadow.normalBias === 0) {
    dir.shadow.bias = -0.0001;
    dir.shadow.normalBias = halfTexelBias;
  } else if (frustumExpanded && dir.shadow.normalBias > 0 && dir.shadow.normalBias < halfTexelBias) {
    // 阴影盒扩宽后单纹素变大，同步抬高偏小的 normalBias 防止表面自阴影条纹。
    dir.shadow.normalBias = halfTexelBias;
  }
  // Explicit options allow opting out with zero, or retuning without recompiling materials.
  if (Number.isFinite(options.shadowBias)) dir.shadow.bias = options.shadowBias;
  if (Number.isFinite(options.shadowNormalBias)) dir.shadow.normalBias = options.shadowNormalBias;
  // SpotLight 的 target 同样需在场景图里；两种光都有 .target，逻辑通用。
  if (dir.target && !dir.target.parent) scene.add(dir.target);

  // 只有非 adopt 才补环境光/半球光——adopt 时场景已有自己的一套，再加就是叠加过曝。
  if (!adopted) {
    if (!ambient) { ambient = new THREE.AmbientLight(0xffffff, 0.35); scene.add(ambient); }
    if (!hemi) { hemi = new THREE.HemisphereLight(0x88aaff, 0x262634, 0.35); scene.add(hemi); }
  }

  if (renderer) {
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    ensureFallbackEnv(scene, renderer);
  }

  // 首帧透视渲染补扫一次，覆盖 setupLighting 之后才加入场景的网格；暴露 run(r) 供 warmup 在 compileAsync 前主动执行，避免编译后改写 shader 导致双倍编译。
  if (renderer && SHADING_STYLE.profile === "default") {
    const enhanceState = scene.userData.hmLateEnhance || (scene.userData.hmLateEnhance = { installed: false, done: false, run: null });
    enhanceState.run = function (r) {
      if (enhanceState.done) return;
      enhanceState.done = true;
      enhanceSceneMaterials(scene, r || renderer);
    };
    if (!enhanceState.installed) {
      const prevEnhanceRender = scene.onBeforeRender;
      scene.onBeforeRender = function (r, renderScene, camera, renderTarget, material, group) {
        if (!enhanceState.done && camera && camera.isPerspectiveCamera) {
          enhanceState.run(r);
        }
        if (typeof prevEnhanceRender === "function") {
          prevEnhanceRender.call(this, r, renderScene, camera, renderTarget, material, group);
        }
      };
      enhanceState.installed = true;
    }
  }

  /** 动态方向光默认跟随相机（静态大盒或显式 followShadow:false 除外），并保持光照方向与海拔追踪。 */
  const canFollow = !dir.isSpotLight && !isLargeStaticBox && options.followShadow !== false;
  const followEye = new THREE.Vector3();
  const followAhead = new THREE.Vector3();
  const followCenter = new THREE.Vector3();
  const lightBasis = new THREE.Matrix4();
  const lightRight = new THREE.Vector3();
  const lightUp = new THREE.Vector3();
  const lightBack = new THREE.Vector3();
  const originZero = new THREE.Vector3();
  const authoredOffset = new THREE.Vector3();
  const lastLightPos = dir.position.clone();
  const lastTargetPos = dir.target ? dir.target.position.clone() : new THREE.Vector3();
  let groundRefY = lastTargetPos.y;
  function updateShadow(camera) {
    if (!canFollow || !camera) return;
    if (renderer && renderer.shadowMap && renderer.shadowMap.autoUpdate === false) return;
    const shadowCamera = dir.shadow.camera;
    const frustumW = Math.max(2, Math.abs(shadowCamera.right - shadowCamera.left));
    const frustumH = Math.max(2, Math.abs(shadowCamera.top - shadowCamera.bottom));
    const half = Math.max(frustumW, frustumH) * 0.5;
    // Author 在 setupLighting 之后主动调整 dir.position / dir.target 时，采用最新光照方向，
    // 避免每帧把太阳角度静默覆回 setupLighting 时的旧闭包值。
    const targetPos = dir.target ? dir.target.position : lastTargetPos;
    if (
      dir.position.distanceToSquared(lastLightPos) > 1e-4 ||
      targetPos.distanceToSquared(lastTargetPos) > 1e-4
    ) {
      authoredOffset.copy(dir.position).sub(targetPos);
      if (authoredOffset.lengthSq() > 1e-4) {
        lightOffset.copy(authoredOffset);
      }
      if (targetPos.distanceToSquared(lastTargetPos) > 1e-4) {
        groundRefY = targetPos.y;
      }
    }
    const minDist = half * 2.2;
    if (lightOffset.length() < minDist) {
      lightOffset.normalize().multiplyScalar(minDist);
    }
    // 确保阴影相机 far 始终越过目标中心与阴影盒纵深，防止 Author 事后把 far 改小（< lightOffset.length()）
    // 时整个场景落出远裁剪面、导致全场阴影归零。
    const minFar = lightOffset.length() + half * 2.6;
    if (!Number.isFinite(shadowCamera.far) || shadowCamera.far < minFar) {
      shadowCamera.far = minFar;
      shadowCamera.updateProjectionMatrix();
    }
    // 高空斜俯视/RTS 镜头沿视线投到参考地平面，避免阴影盒悬在相机高空错开地面场景；
    // 常规平视/追尾镜头把取景盒中心放在镜头前方 62% 半宽处，前向阴影覆盖可达 ~121m。
    camera.getWorldPosition(followEye);
    camera.getWorldDirection(followAhead);
    if (followAhead.y <= -0.35 && followEye.y > groundRefY + 12) {
      const rayDist = Math.min(
        (groundRefY - followEye.y) / followAhead.y,
        Math.max(260, half * 4),
      );
      followCenter.set(
        followEye.x + followAhead.x * rayDist,
        followEye.y + followAhead.y * rayDist,
        followEye.z + followAhead.z * rayDist,
      );
    } else {
      followAhead.y = 0;
      if (followAhead.lengthSq() > 1e-6) followAhead.normalize().multiplyScalar(half * 0.62);
      followCenter.set(followEye.x + followAhead.x, followEye.y, followEye.z + followAhead.z);
    }
    // 在光照相机正交基 (lightRight, lightUp) 下按阴影贴图纹素对齐防抖动；
    // 避免在世界坐标 (x,y,z) 取整导致斜射光每帧产生亚纹素相位漂移（移动/转视角阴影闪烁）。
    lightBasis.lookAt(lightOffset, originZero, shadowCamera.up);
    lightBasis.extractBasis(lightRight, lightUp, lightBack);
    const zoom = Number.isFinite(shadowCamera.zoom) && shadowCamera.zoom > 1e-6 ? shadowCamera.zoom : 1;
    const texelX = frustumW / (zoom * Math.max(1, dir.shadow.mapSize.x));
    const texelY = frustumH / (zoom * Math.max(1, dir.shadow.mapSize.y));
    const lx = Math.round(followCenter.dot(lightRight) / texelX) * texelX;
    const ly = Math.round(followCenter.dot(lightUp) / texelY) * texelY;
    const lz = followCenter.dot(lightBack);
    followCenter
      .copy(lightRight)
      .multiplyScalar(lx)
      .addScaledVector(lightUp, ly)
      .addScaledVector(lightBack, lz);
    dir.target.position.copy(followCenter);
    dir.position.copy(followCenter).add(lightOffset);
    lastLightPos.copy(dir.position);
    lastTargetPos.copy(dir.target.position);
    // 渲染器已在 onBeforeRender 之前更新过世界矩阵，这里必须自己补，否则本帧阴影仍用旧位置。
    dir.updateMatrixWorld();
    dir.target.updateMatrixWorld();
  }
  /**
   * ★ 平台自动跟随 ★ 跑酷、赛车、开放探索里主体会跑出固定的阴影盒，作者往往不知道要每帧调
   * updateShadow，结果只有出生点附近有阴影。这里挂在 scene.onBeforeRender 上，每次渲染前按当前
   * 透视相机挪一次；正交相机（小地图等）不触发，避免阴影盒在两个相机之间来回跳。
   * 重复调用 setupLighting 只保留最新一次的跟随，不叠加包装。
   */
  if (canFollow) {
    const state = scene.userData.hmShadowFollow || (scene.userData.hmShadowFollow = {});
    if (!state.installed) {
      const previous = scene.onBeforeRender;
      scene.onBeforeRender = function (renderer, renderScene, camera, renderTarget, material, group) {
        if (camera && camera.isPerspectiveCamera && state.follow) state.follow(camera);
        if (typeof previous === "function") previous.call(this, renderer, renderScene, camera, renderTarget, material, group);
      };
      state.installed = true;
    }
    state.follow = updateShadow;
  }
  return { dir: dir, ambient: ambient, hemi: hemi, updateShadow: updateShadow, adopted: adopted };
}

/**
 * 运行期加减灯之后调它一次。
 *
 * 自写 ShaderMaterial 的光源数组长度是编译期常量，灯的数量一变就必须重编译；three 只对自己的
 * 材质自动做这件事。（数量不变、只改 intensity/颜色/位置的话**不用**调，那些是 uniform。）
 */
export function syncSceneLights(scene) {
  scene.traverse(function (object) {
    if (object.isMesh && object.material && object.material.isShaderMaterial && object.material.lights) {
      object.material.needsUpdate = true;
    }
  });
}

/**
 * 表面混合材质：Base/Blend 噪声混合 + 按高度混 + 按坡度混，三平面映射使贴图在任意朝向表面上不拉伸。
 *
 * uvScale 是每米重复次数，初值 = 1 / tilingMeters；可自由调整，不绑定声明值。
 * ★ 它与清单里的 material.uvScale 不是一个数 ★ 后者是「铺满这个表面要重复几次」。
 */
export function createBlendSurfaceMaterial(textures, blendOpts, opts) {
  const maps = textures || {};
  const blend = blendOpts || {};
  const P = Object.assign({}, BLEND_SURFACE_PARAMS, opts || {});
  const prepTex = function (texture) {
    if (texture) {
      texture.wrapS = THREE.RepeatWrapping;
      texture.wrapT = THREE.RepeatWrapping;
      texture.colorSpace = THREE.SRGBColorSpace;
      applyAnisotropy(texture, null);
    }
  };
  prepTex(maps.base); prepTex(maps.blend); prepTex(maps.elevation); prepTex(maps.cliff);
  const pbr = maps.pbr && maps.pbr.normalAtlas && maps.pbr.ormAtlas ? maps.pbr : null;
  const prepPbrAtlas = function (texture) {
    if (texture) {
      texture.wrapS = THREE.ClampToEdgeWrapping;
      texture.wrapT = THREE.ClampToEdgeWrapping;
      texture.colorSpace = THREE.NoColorSpace;
      texture.minFilter = THREE.LinearMipmapLinearFilter;
      texture.magFilter = THREE.LinearFilter;
      applyAnisotropy(texture, null);
    }
  };
  const pbrRectVec = function (slot) {
    if (!slot || !Array.isArray(slot.uvOffset) || !Array.isArray(slot.uvCore)) return new THREE.Vector4(0, 0, 0, 0);
    return new THREE.Vector4(slot.uvOffset[0] || 0, slot.uvOffset[1] || 0, slot.uvCore[0] || 0, slot.uvCore[1] || 0);
  };
  const pbrParamVec = function (slot) {
    if (!slot || !Array.isArray(slot.uvGutter) || !(slot.maxGrad > 0)) return new THREE.Vector4(0, 0, 0, 0);
    return new THREE.Vector4(slot.uvGutter[0] || 0, slot.uvGutter[1] || 0, slot.maxGrad, 1);
  };
  const hasPbrLayer = !!(pbr && (pbr.base || pbr.blend || pbr.elevation || pbr.cliff));
  const pbrTexReady = function (tex) {
    return !!(tex && tex.image && tex.image.width > 0 && tex.image.height > 0);
  };
  if (hasPbrLayer) {
    prepPbrAtlas(pbr.normalAtlas);
    prepPbrAtlas(pbr.ormAtlas);
  }
  const specVal = typeof P.specStrength === "number" ? P.specStrength : 0.12;
  const roughVal = typeof P.surfaceRoughness === "number" ? P.surfaceRoughness : 0.82;
  const wantsBlendPmrem = specVal >= 0.12 || roughVal <= 0.65;
  const blendDefines = wantsBlendPmrem
    ? Object.assign(defaultCubeUvDefines(), { HM_BLEND_PMREM: 1 })
    : defaultCubeUvDefines();
  // 只给实际传入的贴图槽声明 sampler2D，避免空槽位（尤其未传的 elevation/cliff）在真机 16 纹理单元上限下白占槽位。
  if (maps.base) blendDefines.HM_BLEND_MAP_BASE = 1;
  if (maps.blend) blendDefines.HM_BLEND_MAP_BLEND = 1;
  if (maps.elevation) blendDefines.HM_BLEND_MAP_ELEVATION = 1;
  if (maps.cliff) blendDefines.HM_BLEND_MAP_CLIFF = 1;
  if (hasPbrLayer) blendDefines.HM_BLEND_PBR = 1;
  const material = new THREE.ShaderMaterial({
    vertexShader: LIT_VERT,
    fragmentShader: LIT_BLEND_SURFACE_FRAG,
    toneMapped: SHADING_STYLE.toneMapped,
    lights: true,
    fog: true,
    side: P.side !== undefined ? P.side : THREE.FrontSide,
    shadowSide: P.shadowSide !== undefined ? P.shadowSide : THREE.DoubleSide,
    defines: blendDefines,
    uniforms: THREE.UniformsUtils.merge([THREE.UniformsLib.lights, THREE.UniformsLib.fog, {
      ...shadingUniforms(),
      mapBase: { value: null }, mapBlend: { value: null },
      mapElevation: { value: null }, mapCliff: { value: null },
      hasMapBase: { value: !!maps.base }, hasMapBlend: { value: !!maps.blend },
      hasMapElevation: { value: !!maps.elevation }, hasMapCliff: { value: !!maps.cliff },
      hmPmremMap: { value: null },
      hmHasPmrem: { value: false },
      hmEnvIntensity: { value: 1.05 },
      hmPbrNormalAtlas: { value: null },
      hmPbrOrmAtlas: { value: null },
      hmPbrBaseRect: { value: pbrRectVec(hasPbrLayer ? pbr.base : null) },
      hmPbrBaseParam: { value: pbrParamVec(hasPbrLayer ? pbr.base : null) },
      hmPbrBlendRect: { value: pbrRectVec(hasPbrLayer ? pbr.blend : null) },
      hmPbrBlendParam: { value: pbrParamVec(hasPbrLayer ? pbr.blend : null) },
      hmPbrElevRect: { value: pbrRectVec(hasPbrLayer ? pbr.elevation : null) },
      hmPbrElevParam: { value: pbrParamVec(hasPbrLayer ? pbr.elevation : null) },
      hmPbrCliffRect: { value: pbrRectVec(hasPbrLayer ? pbr.cliff : null) },
      hmPbrCliffParam: { value: pbrParamVec(hasPbrLayer ? pbr.cliff : null) },
      hmPbrNormalScale: { value: hasPbrLayer && typeof pbr.normalScale === "number" ? pbr.normalScale : 1.0 },
      hmPbrAoStrength: { value: hasPbrLayer && typeof pbr.aoStrength === "number" ? pbr.aoStrength : 0.9 },
      hmPbrRoughStrength: { value: hasPbrLayer && typeof pbr.roughStrength === "number" ? pbr.roughStrength : 0.9 },
      hmPbrReady: { value: hasPbrLayer && pbrTexReady(pbr.normalAtlas) && pbrTexReady(pbr.ormAtlas) ? 1.0 : 0.0 },
      surfaceRoughness: { value: roughVal },
      specStrength: { value: specVal },
      noiseScale: { value: P.noiseScale },
      noiseContrast: { value: P.noiseContrast },
      noiseOffset: { value: P.noiseOffset },
      uvScale: { value: typeof P.uvScale === "number" && P.uvScale > 0 ? P.uvScale : 1 },
      noiseOctaves: { value: Math.max(1, Math.min(8, Math.round(P.noiseOctaves))) },
      noiseLacunarity: { value: P.noiseLacunarity },
      distortionScale: { value: P.distortionScale },
      enableElevationBlend: { value: blend.enableElevationBlend === true },
      elevationMin: { value: blend.elevationMin === undefined ? P.elevationMin : blend.elevationMin },
      elevationBlendSmooth: { value: Math.max(1e-4, P.elevationBlendSmooth) },
      elevationNoiseStrength: { value: P.elevationNoiseStrength },
      enableCliffBlend: { value: blend.enableCliffBlend === true },
      // ★ 与上一行 elevationMin 同形 ★ 原先只读 P.cliffAngleMin，忽略调用方传的
      // blend.cliffAngleMin。目前 facade 把同一个对象当两个参数传，于是它经 Object.assign
      // 落进 P 里碰巧能用；但按签名 (textures, blendOpts, opts) 分开传时就被静默丢弃——
      // 而 visual.js 是交给 builder 维护的文件，它完全可能那么写。
      cliffAngleMin: {
        value:
          blend.cliffAngleMin === undefined
            ? P.cliffAngleMin
            : blend.cliffAngleMin,
      },
      cliffBlendSmooth: { value: Math.max(1e-4, P.cliffBlendSmooth) },
      cliffNoiseStrength: { value: P.cliffNoiseStrength },
      triplanarSharpness: { value: P.triplanarSharpness },
      fogHeightMax: { value: 1e9 }
    }])
  });
  // uniform 合并后恢复原贴图引用，保持采样与后续贴图更新一致。
  material.uniforms.mapBase.value = maps.base || null;
  material.uniforms.mapBlend.value = maps.blend || null;
  material.uniforms.mapElevation.value = maps.elevation || null;
  material.uniforms.mapCliff.value = maps.cliff || null;
  if (hasPbrLayer) {
    material.uniforms.hmPbrNormalAtlas.value = pbr.normalAtlas;
    material.uniforms.hmPbrOrmAtlas.value = pbr.ormAtlas;
  }
  material.onBeforeCompile = function (shader) {
    // 防止在大量自定义地表 splat 贴图场景下超过 WebGL MAX_TEXTURE_IMAGE_UNITS(16)；
    // 扣除已被 #ifdef 编掉的空模板槽位，先让出 PMREM，再在超预算时降级关闭 PBR 图集（保持 <=16）。
    const defs = this.defines || {};
    let disabledTemplateMaps = 0;
    if (defs.HM_BLEND_MAP_BASE === undefined) disabledTemplateMaps++;
    if (defs.HM_BLEND_MAP_BLEND === undefined) disabledTemplateMaps++;
    if (defs.HM_BLEND_MAP_ELEVATION === undefined) disabledTemplateMaps++;
    if (defs.HM_BLEND_MAP_CLIFF === undefined) disabledTemplateMaps++;
    if (defs.HM_BLEND_PMREM === undefined) disabledTemplateMaps++;
    if (defs.HM_BLEND_PBR === undefined) disabledTemplateMaps += 2;
    const rawSamplerCount = (shader.fragmentShader.match(/\buniform\s+sampler\w*\b/g) || []).length;
    let activeDeclared = rawSamplerCount - disabledTemplateMaps;
    let prefix = "";
    if (defs.HM_BLEND_PMREM !== undefined && activeDeclared >= 12) {
      prefix += "#undef HM_BLEND_PMREM\n";
      activeDeclared -= 1;
    }
    if (defs.HM_BLEND_PBR !== undefined && activeDeclared >= 12) {
      prefix += "#undef HM_BLEND_PBR\n";
      activeDeclared -= 2;
    }
    if (prefix) {
      shader.fragmentShader = prefix + shader.fragmentShader;
    }
  };
  const syncBlendMapDefine = function (defs, key, on) {
    const had = defs[key] !== undefined;
    if (on && !had) { defs[key] = 1; return true; }
    if (!on && had) { delete defs[key]; return true; }
    return false;
  };
  const syncBlendMapDefines = function (mat) {
    const defs = mat.defines || (mat.defines = {});
    const u = mat.uniforms;
    let changed = false;
    if (syncBlendMapDefine(defs, "HM_BLEND_MAP_BASE", !!(u.mapBase && u.mapBase.value))) changed = true;
    if (syncBlendMapDefine(defs, "HM_BLEND_MAP_BLEND", !!(u.mapBlend && u.mapBlend.value))) changed = true;
    if (syncBlendMapDefine(defs, "HM_BLEND_MAP_ELEVATION", !!(u.mapElevation && u.mapElevation.value))) changed = true;
    if (syncBlendMapDefine(defs, "HM_BLEND_MAP_CLIFF", !!(u.mapCliff && u.mapCliff.value))) changed = true;
    const hasPbr = !!(
      u.hmPbrNormalAtlas && u.hmPbrNormalAtlas.value &&
      u.hmPbrOrmAtlas && u.hmPbrOrmAtlas.value &&
      ((u.hmPbrBaseParam && u.hmPbrBaseParam.value.w > 0.5) ||
        (u.hmPbrBlendParam && u.hmPbrBlendParam.value.w > 0.5) ||
        (u.hmPbrElevParam && u.hmPbrElevParam.value.w > 0.5) ||
        (u.hmPbrCliffParam && u.hmPbrCliffParam.value.w > 0.5))
    );
    if (syncBlendMapDefine(defs, "HM_BLEND_PBR", hasPbr)) changed = true;
    if (changed) mat.needsUpdate = true;
  };
  let anisoApplied = false;
  material.onBeforeRender = function (renderer, scene) {
    syncBlendMapDefines(this);
    let changed = syncShadingUniforms(this) === true;
    if (!anisoApplied && renderer) {
      applyAnisotropy(this.uniforms.mapBase.value, renderer);
      applyAnisotropy(this.uniforms.mapBlend.value, renderer);
      applyAnisotropy(this.uniforms.mapElevation.value, renderer);
      applyAnisotropy(this.uniforms.mapCliff.value, renderer);
      applyAnisotropy(this.uniforms.hmPbrNormalAtlas.value, renderer);
      applyAnisotropy(this.uniforms.hmPbrOrmAtlas.value, renderer);
      anisoApplied = true;
    }
    if (this.uniforms.hmPbrReady) {
      const wantPbrReady =
        pbrTexReady(this.uniforms.hmPbrNormalAtlas.value) &&
        pbrTexReady(this.uniforms.hmPbrOrmAtlas.value)
          ? 1.0
          : 0.0;
      if (this.uniforms.hmPbrReady.value !== wantPbrReady) {
        this.uniforms.hmPbrReady.value = wantPbrReady;
        if (wantPbrReady > 0.5 && renderer) {
          applyAnisotropy(this.uniforms.hmPbrNormalAtlas.value, renderer);
          applyAnisotropy(this.uniforms.hmPbrOrmAtlas.value, renderer);
        }
        changed = true;
      }
    }
    const env = environmentSnapshots.get(scene);
    syncSceneShadingMeta(scene);
    const active = !!(env && !env.capturing && env.pmrem);
    if (active) {
      syncPmremDefines(this, env.pmrem);
      if (this.uniforms.hmPmremMap.value !== env.pmrem) {
        this.uniforms.hmPmremMap.value = env.pmrem;
        changed = true;
      }
      if (this.uniforms.hmHasPmrem.value !== true) {
        this.uniforms.hmHasPmrem.value = true;
        changed = true;
      }
      if (this.uniforms.hmEnvIntensity.value !== env.intensity) {
        this.uniforms.hmEnvIntensity.value = env.intensity;
        changed = true;
      }
    } else {
      if (this.uniforms.hmPmremMap.value !== null) {
        this.uniforms.hmPmremMap.value = null;
        changed = true;
      }
      if (this.uniforms.hmHasPmrem.value !== false) {
        this.uniforms.hmHasPmrem.value = false;
        changed = true;
      }
    }
    if (changed) this.uniformsNeedUpdate = true;
  };
  trackFactoryMaterial(material);
  return material;
}
// runtime 续编时可识别旧 visual.js 的 ×10 单位，无须覆盖 Author 已修改的文件。
createBlendSurfaceMaterial.uvScaleUnit = "repeats-per-meter";

/**
 * 渐变天穹。**这是起手式，不是成品** —— 天空与雾是业务的活，拿它当起点改。
 *
 * 天空球是「无穷远方向」的表征：只按视线仰角在雾色与天顶色之间渐变，地平线方向取雾色，
 * 与地面雾自然接壤。有 scene.fog 时直接采用它的颜色，所以先设雾再建天穹能自动对上。
 */
export function createSkyDome(scene, opts) {
  const options = opts || {};
  const hasExplicitZenith = options.zenithColor !== undefined && options.zenithColor !== null;
  const zenith = hasExplicitZenith
    ? new THREE.Color(options.zenithColor)
    : scene && scene.background && scene.background.isColor
      ? scene.background.clone()
      : new THREE.Color(0x4d84c4);
  // 手动复制的是线性工作空间颜色；本材质未启用 fog:true，不会得到 Three 自动更新的雾色。
  // atmosphere 的 sky 模式在原始渐变与贴图之后、颜色输出之前统一合成最远视线处的大气雾。
  const fogColor = scene && scene.fog ? scene.fog.color.clone() : new THREE.Color(0xb4d2e6);
  const radius = options.radius === undefined ? 1500 : options.radius;
  // 独立采样副本，避免改变同一贴图在其他材质中的设置。null 保留原来的渐变天空。
  const map = options.map && options.map.isTexture ? options.map.clone() : null;
  if (map) {
    map.wrapS = THREE.RepeatWrapping;
    map.wrapT = THREE.ClampToEdgeWrapping;
    map.colorSpace = THREE.SRGBColorSpace;
    map.needsUpdate = true;
  }
  const range = options.elevationRange || [0, 90];
  const low = Number.isFinite(range[0]) ? THREE.MathUtils.clamp(range[0], -90, 89.9) : 0;
  const high = Number.isFinite(range[1]) ? THREE.MathUtils.clamp(range[1], low + 0.1, 90) : 90;
  const radians = THREE.MathUtils.degToRad;
  const finite = (value, fallback) => Number.isFinite(value) ? value : fallback;
  // Source-image V coordinates: 0 = bottom, 1 = top. Crop independently of angular coverage.
  const verticalUv = options.verticalUvRange || [0, 1];
  const uvA = THREE.MathUtils.clamp(finite(verticalUv[0], 0), 0, 1);
  const uvB = THREE.MathUtils.clamp(finite(verticalUv[1], 1), 0, 1);
  // 线性 RGB 倍率，不是十六进制颜色；允许 >1 提亮，运行时直接改 uniform。
  const colorMul = options.color_mul || [1, 1, 1];
  const material = new THREE.ShaderMaterial({
    vertexShader: SKY_VERT,
    fragmentShader: SKY_FRAG,
    side: THREE.BackSide,
    depthWrite: false,
    toneMapped: SHADING_STYLE.toneMapped,
    uniforms: {
      skyMap: { value: map },
      hasSkyMap: { value: false },
      skyRotation: { value: finite(options.rotation, 0) },
      skyRepeat: { value: Math.max(1, Math.floor(finite(options.repeat, 1))) },
      skyElevationRange: { value: new THREE.Vector2(radians(low), radians(high)) },
      skyVerticalUvRange: { value: new THREE.Vector2(Math.min(uvA, uvB), Math.max(uvA, uvB)) },
      skyEdgeFade: { value: radians(THREE.MathUtils.clamp(finite(options.edgeFade, 3), 0, (high - low) / 2)) },
      skySeamBlend: { value: THREE.MathUtils.clamp(finite(options.seamBlend, 0.02), 0, 0.25) },
      skyIntensity: { value: Math.max(0, finite(options.intensity, 1)) },
      skyExplicitZenith: { value: hasExplicitZenith ? 1 : 0 },
      color_mul: { value: new THREE.Vector3(...[0, 1, 2].map(i => Math.max(0, finite(colorMul[i], 1)))) },
      zenithColor: { value: zenith },
      fogColor: { value: fogColor }
    }
  });
  material.userData.atmosphere = "sky";
  if (map) material.addEventListener('dispose', () => map.dispose());
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(radius, 32, 24), material);
  // 加载尚未完成或失败时保持渐变；延迟解码成功后自动启用图片。
  mesh.onBeforeRender = function () {
    const ready = !!(map && map.image && map.image.width > 0 && map.image.height > 0);
    if (ready && !material.uniforms.hasSkyMap.value) map.needsUpdate = true;
    material.uniforms.skyMap.value = ready ? map : null;
    material.uniforms.hasSkyMap.value = ready;
  };
  // 不透明物体（0）与植被 Z-Prepass/着色彩道（1/2）之后、半透明队列之前绘制：
  // 顶点将 z 钉在远裁剪面 w 上，配合 depthTest=true/depthWrite=false 让硬件 Early-Z 跳过被遮挡天空像素。
  // 永远不参与拾取：它只是背景，进 raycast 会把 attachTo 和业务的点选全打偏。
  mesh.renderOrder = 3;
  mesh.raycast = function () {};
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  mesh.frustumCulled = false;
  if (scene) {
    syncSceneShadingMeta(scene);
    scene.add(mesh);
  }
  return mesh;
}
