import * as THREE from "three";
import { MeshoptDecoder } from "three/addons/libs/meshopt_decoder.module.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { clone as cloneSkinned } from "three/addons/utils/SkeletonUtils.js";
import * as sceneVisual from "../../src/visual.js";
// src/visual.js 是可编辑的静态依赖；修改后需验证导入和 shader 编译。
import {
  applyLitMaterial,
  createBlendSurfaceMaterial as buildBlendSurface,
  createSkyDome,
  setupLighting,
  syncSceneLights,
} from "../../src/visual.js";
import {
  factoryFact,
  markFactorySurfaceUsed,
  trackFactoryMaterial,
  trackFactoryObject,
  trackFactoryTexture,
} from "../factory-usage.js";
import { scanAssetScene } from "./asset-diagnostics.js";

const ASSET_RUNTIME_URL = new URL("../asset-runtime.js", import.meta.url);
let manifest = null;
const diagnostics = Object.create(null);
// 只记录正式请求过，不要求已经加载、挂场景或仍然可见。
const requestedAssetIds = Object.create(null);
// 业务要过、但声明里没有的资产名 → 要了几次。这是「声明了却从未实例化」那条判据的**对偶**：
// 那一条抓「声明了没用」，这一条抓「用了没声明」，而后者此前完全不可观测（未知 id 抛的错
// 被业务自己的 try/catch 吞掉，服务端看不到）。
const unknownSlots = Object.create(null);
// assets.create() 交出去的外层根。用于把场景里的 mesh 分成「经 slot 登记的」与「业务自己
// 建的」两类：契约绕过只能靠运行时归属判定发现，不能靠扫源码猜。
// WeakSet 而非 Set：业务 spawn/despawn 大量实例时强引用会阻止回收，把诊断变成内存泄漏。
const registeredRoots = new WeakSet();
// 登记根 → 它是哪个 slot 交出去的。三角形归属靠它把「这批面数属于谁」答成 slotId 而不是
// 猜 object.name——名字是业务随手起的（甚至为空），而 slotId 是声明侧的稳定标识。
// 同 registeredRoots 用弱引用：业务 spawn/despawn 时不能拦住回收。
const rootSlotIds = new WeakMap();
const deliveredModelIdentities = new WeakMap();
const createdCharacterNormalizations = new WeakMap();
const attachmentLoads = Object.create(null);
function noteAttachmentAttempt(characterId, slotID, contact, bound, error) {
  if (typeof slotID !== "string" || !slotID) return;
  const targets = [];
  if (characterId && manifest?.slots?.[characterId]?.rig) {
    const rig = manifest.slots[characterId].rig;
    const matched = (rig.attachments || []).filter(
      (b) => b.slotID === slotID && (!contact || b.contact === contact),
    );
    if (matched.length === 1)
      targets.push(characterId + ":" + matched[0].contact);
    else if (contact === "grip_left" || contact === "grip_right")
      targets.push(characterId + ":" + contact);
  } else if (!characterId && manifest?.slots) {
    for (const [id, slot] of Object.entries(manifest.slots)) {
      for (const b of slot?.rig?.attachments || []) {
        if (b.slotID === slotID && (!contact || b.contact === contact))
          targets.push(id + ":" + b.contact);
      }
    }
  }
  for (const key of targets) {
    const prev = attachmentLoads[key] || {
      boundCount: 0,
      failedCount: 0,
      error: null,
    };
    if (bound) prev.boundCount += 1;
    else {
      prev.failedCount += 1;
      if (error) prev.error = error;
    }
    attachmentLoads[key] = prev;
  }
}
let attachmentRuntime = null;
let attachmentRuntimeLoad = null;
function loadAttachmentRuntime() {
  attachmentRuntimeLoad ||= import(
    new URL("runtime/asset-attachments.js", new URL("../", ASSET_RUNTIME_URL))
      .href
  )
    .then((module) => {
      attachmentRuntime = module;
      return module;
    })
    .catch((error) => {
      attachmentRuntimeLoad = null;
      throw error;
    });
  return attachmentRuntimeLoad;
}
function sameAttachmentNormalization(a, b) {
  return (
    !!a &&
    !!b &&
    (a.rotationX || 0) === (b.rotationX || 0) &&
    a.rotationY === b.rotationY &&
    ["scale", "offset"].every(
      (key) =>
        Array.isArray(a[key]) &&
        Array.isArray(b[key]) &&
        a[key].length === 3 &&
        b[key].length === 3 &&
        a[key].every((n, i) => n === b[key][i]),
    )
  );
}
function characterNormalization(slot) {
  const rig = slot.rig,
    transform = slot.generated?.transform;
  const bindHeight = Number(rig?.bindHeight);
  return JSON.stringify({
    height: slot.bounds.height,
    origin: slot.origin,
    bindHeight: Number.isFinite(bindHeight) && bindHeight > 0 ? bindHeight : 0,
    rotationX: transform?.rotationX || 0,
    rotationY: transform?.rotationY || 0,
    clips: Array.isArray(rig?.clips) ? rig.clips : null,
  });
}

/** Internal provenance check shared by grip binding and Character motion calibration. */
export function isCurrentRiggedInstance(root) {
  const slot = manifest?.slots?.[rootSlotIds.get(root)];
  const rig = slot?.rig;
  const proof = deliveredModelIdentities.get(root);
  return Boolean(
    rig?.status === "ready" &&
      proof &&
      proof.resource === rig.resource &&
      proof.sha256 === rig.sha256 &&
      createdCharacterNormalizations.get(root) === characterNormalization(slot),
  );
}

// Ownership is recorded where resources are allocated, never inferred at disposal
// from a material still visible on a mesh. Cached GLTF/foliage and procedural
// factories can share resources; only known instance allocations belong here.
const instanceResources = new WeakMap();
function ownResources(root, resources) {
  let owned = instanceResources.get(root);
  if (!owned) {
    owned = new Set();
    instanceResources.set(root, owned);
  }
  for (const resource of resources) if (resource) owned.add(resource);
}

function objectResources(root) {
  const resources = new Set();
  root.traverse((node) => {
    if (node.isSkinnedMesh && node.skeleton) resources.add(node.skeleton);
    if (!node.isMesh) return;
    if (node.geometry) resources.add(node.geometry);
    for (const item of [
      node.material,
      node.customDepthMaterial,
      node.customDistanceMaterial,
    ])
      for (const material of Array.isArray(item) ? item : [item])
        if (material) resources.add(material);
  });
  return resources;
}

function transferOwnedResources(fromRoot, toRoot) {
  if (!fromRoot || !toRoot) return;
  fromRoot.traverse((node) => {
    const owned = instanceResources.get(node);
    if (!owned) return;
    ownResources(toRoot, owned);
    instanceResources.delete(node);
  });
}

function parsePlacementMatrix(item) {
  const pos = item && item.position;
  let px = 0,
    py = 0,
    pz = 0;
  if (Array.isArray(pos)) {
    px = Number(pos[0]) || 0;
    py = Number(pos[1]) || 0;
    pz = Number(pos[2]) || 0;
  } else if (pos && typeof pos === "object") {
    px = Number(pos.x) || 0;
    py = Number(pos.y) || 0;
    pz = Number(pos.z) || 0;
  }

  const quat = new THREE.Quaternion();
  const q = item && item.quaternion;
  const r = item && item.rotation;
  if (Array.isArray(q) && q.length >= 4) {
    quat.set(
      Number(q[0]) || 0,
      Number(q[1]) || 0,
      Number(q[2]) || 0,
      Number.isFinite(Number(q[3])) ? Number(q[3]) : 1,
    );
  } else if (q && typeof q === "object" && Number.isFinite(Number(q.w))) {
    quat.set(Number(q.x) || 0, Number(q.y) || 0, Number(q.z) || 0, Number(q.w));
  } else if (Array.isArray(r) && r.length >= 3) {
    quat.setFromEuler(
      new THREE.Euler(Number(r[0]) || 0, Number(r[1]) || 0, Number(r[2]) || 0),
    );
  } else if (r && typeof r === "object") {
    quat.setFromEuler(
      new THREE.Euler(Number(r.x) || 0, Number(r.y) || 0, Number(r.z) || 0),
    );
  } else if (item && Number.isFinite(Number(item.rotationY))) {
    quat.setFromEuler(new THREE.Euler(0, Number(item.rotationY), 0));
  }

  let sx = 1,
    sy = 1,
    sz = 1;
  const sc = item && item.scale;
  if (typeof sc === "number" && Number.isFinite(sc)) {
    sx = sy = sz = sc;
  } else if (Array.isArray(sc) && sc.length >= 3) {
    sx = Number.isFinite(Number(sc[0])) ? Number(sc[0]) : 1;
    sy = Number.isFinite(Number(sc[1])) ? Number(sc[1]) : 1;
    sz = Number.isFinite(Number(sc[2])) ? Number(sc[2]) : 1;
  } else if (sc && typeof sc === "object") {
    sx = Number.isFinite(Number(sc.x)) ? Number(sc.x) : 1;
    sy = Number.isFinite(Number(sc.y)) ? Number(sc.y) : 1;
    sz = Number.isFinite(Number(sc.z)) ? Number(sc.z) : 1;
  }

  const mat = new THREE.Matrix4().compose(
    new THREE.Vector3(px, py, pz),
    quat,
    new THREE.Vector3(sx, sy, sz),
  );
  const maxScale = Math.max(Math.abs(sx), Math.abs(sy), Math.abs(sz), 1e-3);
  return { mat, maxScale };
}

function collectTierMeshes(tier) {
  const list = [];
  tier.traverse((node) => {
    if (!node.isMesh || !node.geometry) return;
    const g = node.geometry;
    const vCount = g.index
      ? g.index.count
      : g.attributes && g.attributes.position
        ? g.attributes.position.count
        : 0;
    list.push({
      geometry: g,
      material: node.material,
      localMat: node.matrixWorld.clone(),
      castShadow: node.castShadow === true,
      receiveShadow: node.receiveShadow === true,
      customDepthMaterial: node.customDepthMaterial || null,
      customDistanceMaterial: node.customDistanceMaterial || null,
      triangles: Math.floor(vCount / 3),
    });
  });
  return list;
}

function extractPrototypeTiers(proto) {
  const lodEntry = lodEntries.get(proto);
  if (lodEntry && Array.isArray(lodEntry.tiers) && lodEntry.tiers.length > 0) {
    unregisterLodInstance(proto);
    const tiers = lodEntry.tiers;
    for (let i = 0; i < tiers.length; i += 1) tiers[i].visible = true;
    proto.updateMatrixWorld(true);
    const tierMeshes = tiers.map((tier) => collectTierMeshes(tier));
    for (let i = 0; i < tiers.length; i += 1) tiers[i].visible = i === 0;
    return {
      tiers,
      tierMeshes,
      isFoliage: lodEntry.isFoliage,
      baseRadius: lodEntry.baseRadius,
      baseCenter: lodEntry.baseCenter.clone(),
    };
  }
  proto.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(proto);
  const sphere = box.getBoundingSphere(new THREE.Sphere());
  const baseRadius =
    Number.isFinite(sphere.radius) && sphere.radius > 0 ? sphere.radius : 1;
  const baseCenter = Number.isFinite(sphere.center.x)
    ? sphere.center.clone()
    : new THREE.Vector3();
  let isFoliage = false;
  proto.traverse((node) => {
    if (node.userData && node.userData.foliage) isFoliage = true;
  });
  return {
    tiers: [proto],
    tierMeshes: [collectTierMeshes(proto)],
    isFoliage,
    baseRadius,
    baseCenter,
  };
}

async function resolveSlotObject(id, slot, variantId, variant, seed, options) {
  const errors = [];
  try {
    const parted = await createParted(slot, variantId, id);
    if (parted) return { layer: "generated-parts", object: parted, errors };
  } catch (error) {
    errors.push(
      "parts: " + (error instanceof Error ? error.message : String(error)),
    );
  }
  // 绑骨线排在静态 GLB **之前**：它是同一份网格的增强版，两者都 ready 时当然要动的那个。
  // 动作未就绪或加载失败时保留几何占位；终态的自然姿势静态降级仍可交付。
  // 变体不走绑骨：rig 记账在 slot 级，变体各有自己的 generated 而没有自己的 rig。
  if (!variantId) {
    try {
      const rigged = await createRigged(slot, id);
      if (rigged) return { layer: "rigged", object: rigged, errors };
    } catch (error) {
      errors.push(
        "rigged: " + (error instanceof Error ? error.message : String(error)),
      );
    }
  }
  try {
    const generated = await createGenerated(
      slot,
      variant ? variant.generated : slot.generated,
    );
    if (generated) {
      applySurfaceMaterial(generated, slot, id);
      return { layer: "generated", object: generated, errors };
    }
  } catch (error) {
    errors.push(
      "generated: " + (error instanceof Error ? error.message : String(error)),
    );
  }
  if (slot.variantCount > 1) {
    for (const alternate of slot.variants || []) {
      if (alternate.id === variantId) continue;
      try {
        const generated = await createGenerated(slot, alternate.generated);
        if (!generated) continue;
        errors.push(
          "variant " + variantId + " unavailable; using " + alternate.id,
        );
        applySurfaceMaterial(generated, slot, id);
        return { layer: "generated", object: generated, errors };
      } catch (error) {
        errors.push(
          "variant " +
            alternate.id +
            ": " +
            (error instanceof Error ? error.message : String(error)),
        );
      }
    }
  }
  // 植被线排在程序化之前、生成模型之后：它的产物就是最终画面，而任何一步失败都该落到
  // Author 的白盒上（降级要有台阶，不能直接掉到 emergency 图元）。
  try {
    const foliage = await createFoliage(slot, seed);
    if (foliage) return { layer: "foliage", object: foliage, errors };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const materialFailure =
      /^(foliage material integration:|foliage wind:|makeCutout)/.test(reason);
    errors.push(
      "foliage: " +
        reason +
        (materialFailure
          ? " Material integration failed; the produced foliage geometry and textures remain reusable. Repair the rendering shader hooks; do not regenerate this foliage asset."
          : ""),
    );
  }
  try {
    const delivered = await createFactoryProcedural(id, slot, options);
    if (delivered)
      return { layer: "procedural-model", object: delivered, errors };
  } catch (error) {
    errors.push(
      "procedural model: " +
        (error instanceof Error ? error.message : String(error)),
    );
  }
  try {
    const procedural = await createProcedural(slot);
    applySurfaceMaterial(procedural, slot, id);
    return { layer: "procedural", object: procedural, errors };
  } catch (error) {
    errors.push(
      "procedural: " + (error instanceof Error ? error.message : String(error)),
    );
  }
  return { layer: "emergency", object: buildEmergency(slot), errors };
}

/** Internal lifecycle seam. Does not dispose cached resources or detach the root. */
export function releaseAssetInstance(root) {
  try {
    animationRuntime?.disposeAnimated?.(root);
  } catch {}
  const resources = new Set();
  root?.traverse((node) => {
    deliveredModelIdentities.delete(node);
    createdCharacterNormalizations.delete(node);
    const owned = instanceResources.get(node);
    if (!owned) return;
    instanceResources.delete(node);
    for (const resource of owned) resources.add(resource);
  });
  const errors = [];
  for (const resource of resources) {
    try {
      resource.dispose();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length)
    throw new AggregateError(errors, "Asset instance disposal failed");
  return resources.size > 0;
}

function cloneLitScene(source, label, configure) {
  const cached = objectResources(assertObject3D(source, label));
  const inner = cloneSkinned(source);
  try {
    try {
      configure?.(inner);
      applyLitMaterial(inner);
    } finally {
      // SkeletonUtils creates independent skeletons while geometry and source
      // materials are cached. Editable visual.js can preserve existing materials.
      ownResources(
        inner,
        [...objectResources(inner)].filter((resource) => !cached.has(resource)),
      );
    }
    return inner;
  } catch (error) {
    releaseAssetInstance(inner);
    throw error;
  }
}
// ★ surface 槽位的「用没用」只能这样记 ★ 贴图的用法是取料贴到业务自己的几何上，那个 mesh
// 永远不在登记根之下——只按场景图归属判的话，**每一个贴图槽位都会被恒定报成「还没摆进场景」**，
// 于是那条提醒每张截图都在拿真实情况当噪声刷。这里记的是「公开取料接口被调过」：
// 一次都没取过的贴图，画面上确实不可能有它。字符串 id 不需要弱引用。
const consumedSurfaceIds = Object.create(null);
const surfaceLoads = Object.create(null);
function noteSurfaceUse(slotId) {
  if (typeof slotId === "string" && slotId) consumedSurfaceIds[slotId] = true;
}
// 找场景根需要一个能遍历的锚点，而 WeakSet 不可枚举。只留最近若干个弱引用即可——
// 任一仍挂在场景里的登记根都能走到同一个场景根。
const anchorRefs = [];
const MAX_ANCHOR_REFS = 32;
// 三角形归属只报前几名。全量列表对 Author 没用（一局几百个 mesh），而「谁最大」是可执行的。
const MAX_TRIANGLE_OWNERS = 5;
// 平台交付的静态模型经过 meshopt 压缩；解码器对未压缩 GLB 无影响。
const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
// resource → 已加载 { scene, animations } 的 Promise。同一 GLB 只下载解析一次，
// 每个实例是 scene 的克隆；clips 整个 slot 共用一份（它们是只读数据，mixer 才是每实例一个）。
const loadedGlb = new Map();
// slotId/layer → 已解码的 THREE.Texture。同一张图只下载解码一次；对外一律交 clone，
// 否则业务改了 repeat 就会把平台自己那份（applySurfaceMaterial 正在用的）一起改掉。
const loadedTexture = new Map();
// 共享地表 PBR 图集（Normal / ORM），整局最多 2 张；只读共享，不随单实例 dispose 销毁。
const loadedPbrAtlas = new Map();
const pbrAtlasLoads = Object.create(null);
// 规格路径@sha256 → 已建好的植被内层 + 它的克隆函数。同一株植物只 fetch 规格、解码贴图、
// 建几何一次，每个实例是克隆（几何与材质按引用共享）。理由见 loadFoliage。
const loadedFoliage = new Map();
// 每个 (spec@sha256|renderer) 最多烘焙 8 个独立 seed 的 LOD2 Impostor，防止手写循环传几百个独立 seed 耗尽显存。
const MAX_FOLIAGE_IMPOSTOR_BAKES_PER_ASSET = 8;
const foliageImpostorBakeCounts = new Map();
// Resource preparation is independent of instance seeds; do not build a default plant during preload.
const loadedFoliageResources = new Map();
// 程序化模型的 albedo 贴图 URL → 已解码 THREE.Texture 的 Promise；对外返回独立 clone，
// 避免同一槽位实例化多次时反复下载解码，且单实例 dispose 不会破坏共享原图。
const loadedProceduralAlbedo = new Map();
// 资产就绪计数。assets.create() 是异步的（GLB 要下载+解析），而取证只等 load 事件就截图，
// 于是每次成功的付费升级都被拍成白盒、诊断里空无一物，门禁反过来报「slot 从未实例化」。
// 这里只**计数与计时**，不定义「多久算安静」——阈值属于取证侧。
let createsStarted = 0;
let createsSettled = 0;
let createsPending = 0;
// 最近一次「有事发生」的时刻：init 完成、create 开始、create 落定都算。
// 需要它是因为「pending === 0」在首个 create 发出前也成立，单看它会误判成已就绪。
let lastAssetActivityAt = 0;

/** runtime/asset-animation.js 的惰性加载句柄，用于转发 setState / playOnce / isAnimated / clipsOf。 */
let animationRuntime = null;

/** runtime/asset-foliage.js 的惰性加载句柄，用于转发植被调色 API。 */
let foliageRuntime = null;
// Assembly injects the existing shared FOLIAGE_WIND_DEFAULTS here.
const windOptions = {"strength":1,"speed":3,"noiseScale":0.25,"direction":[1,0.3]};

function markAssetActivity() {
  lastAssetActivityAt = Date.now();
}

// 清单加载的共享句柄：init 可能被并发调用，只发一次 fetch。
let manifestLoad = null;
let manifestFailed = false;
let assetReadySignalExposed = false;
// 资产就绪信号。**只报事实，不下判断**：清单是否到手、在飞数量、已落定数量、声明总数、
// 距上次活动多久。「安静多久算就绪」是宿主 bridge 与取证侧的阈值，不写在这里。
function exposeAssetReadySignal() {
  if (assetReadySignalExposed || typeof window === "undefined") return;
  assetReadySignalExposed = true;
  try {
    Object.defineProperty(window, "__HM_ASSET_READY__", {
      configurable: false,
      enumerable: true,
      get: () =>
        Object.freeze({
          initialized: manifest !== null,
          // 清单加载失败：资产链路不会再有进展，判据按已落定处理。
          failed: manifestFailed,
          // manifest 里声明了几个 slot：为 0 时「一个都没 create」是正常终态而非还没开始。
          slotCount:
            manifest && manifest.slots ? Object.keys(manifest.slots).length : 0,
          started: createsStarted,
          settled: createsSettled,
          pending: createsPending,
          idleMs: Date.now() - lastAssetActivityAt,
        }),
    });
  } catch {} // 观测出口不可写不能阻断游戏初始化。
}

function buildGeometry(primitive, bounds) {
  const w = bounds.width;
  const h = bounds.height;
  const d = bounds.depth;
  switch (primitive) {
    case "plane":
      return new THREE.PlaneGeometry(w, d);
    case "sphere":
      return new THREE.SphereGeometry(Math.max(w, h, d) / 2, 16, 12);
    case "cone":
      return new THREE.ConeGeometry(Math.max(w, d) / 2, h, 16);
    case "cylinder":
      return new THREE.CylinderGeometry(
        Math.max(w, d) / 2,
        Math.max(w, d) / 2,
        h,
        16,
      );
    default:
      return new THREE.BoxGeometry(w, h, d);
  }
}

// 三态统一的双层出口：外层空 Group 保持单位变换、交业务每帧写 position/rotation/scale；
// 归一化（scale/rotationY/贴地 offset）全部落在内层（outer.children[0]）上，业务写外层
// 不再覆盖内层。
// 复制一律走 SkeletonUtils.clone：Object3D 自带的递归 clone 复制节点但不重建 skeleton
// 绑定，GLB 带 SkinnedMesh 时克隆体会全部塌到同一副骨架上。业务需要多个实例就多次
// assets.create()，不要自己复制。
function wrapForBusiness(inner) {
  const outer = new THREE.Group();
  outer.add(inner);
  return outer;
}

function buildEmergency(slot) {
  const fallback = slot.emergency || {};
  const bounds = slot.bounds || { width: 1, height: 1, depth: 1 };
  const primitive = fallback.primitive || "box";
  const material = new THREE.MeshStandardMaterial({
    color: new THREE.Color(fallback.color || "#c8ccd4"),
    roughness: 0.85,
    metalness: 0.05,
  });
  const mesh = new THREE.Mesh(buildGeometry(primitive, bounds), material);
  ownResources(mesh, [mesh.geometry, material]);
  if (primitive === "plane") mesh.rotation.x = -Math.PI / 2;
  const inner = new THREE.Group();
  inner.add(mesh);
  alignOrigin(inner, slot.origin);
  return wrapForBusiness(inner);
}

function surfaceUvScale(tilingMeters) {
  // 旧项目保留旧 visual.js/shader；仅换算默认值，显式 uvScale 仍遵循该项目的 shader。
  return (
    (buildBlendSurface.uvScaleUnit === "repeats-per-meter" ? 1 : 10) /
    tilingMeters
  );
}

function applySurfaceMaterial(object, slot, slotId) {
  const materialSpec = slot && slot.material;
  if (!materialSpec) return;
  try {
    // ★ 三平面采样吃**每米重复次数**，不是清单里的 uvScale ★ 后者是「铺满这个表面要重复几次」，
    // 与表面多大绑在一起；lit 混合按物理米数采样，所以要用平铺尺度反推。
    const tilingMeters = surfaceTilingMeters(slot);
    const baseTex = surfaceTexture(slot, slotId, "base");
    const blendTex = surfaceTexture(slot, slotId, "blend");
    const pbr = surfacePbrConfig(slotId, null);
    const textures = pbr
      ? { base: baseTex, blend: blendTex, pbr: pbr }
      : { base: baseTex, blend: blendTex };
    ownResources(object, [baseTex, blendTex]);
    const material = buildBlendSurface(
      textures,
      null,
      tilingMeters > 0 ? { uvScale: surfaceUvScale(tilingMeters) } : null,
    );
    ownResources(object, [material]);
    object.traverse((node) => {
      if (!node.isMesh) return;
      node.material = material;
      // 表面既接阴影也投阴影：一块地面不接阴影，画面上所有东西都像浮着。
      node.castShadow = true;
      node.receiveShadow = true;
    });
  } catch (error) {
    releaseAssetInstance(object);
    throw error;
  }
}

/**
 * 这个 surface 槽位「一次平铺覆盖多少米」。
 *
 * 声明方给的本来就是物理尺度（tilingMeters），但它在 buildAssetManifestFromDeclarations 里
 * 被 deriveSurfaceUvScale 换算成 uvScale（= max(width, depth) / tilingMeters）之后就丢了，
 * manifest 里只剩这个无量纲的重复次数。所以按同一个公式反推回物理尺度——uvScale 落盘时
 * 四舍五入到 0.01，反推误差在 1% 量级，对「每米重复几次」无感。
 *
 * 反推而不是给 manifest 加字段：加必填字段要牵动严格校验、续编记账继承与既有测试，
 * 而这里要的精度根本用不上那个代价。
 *
 * 返回 null = 没有贴图，或 bounds 退化（竖直面片常把 depth 写成 0）。
 */
function surfaceTilingMeters(slot) {
  const material = slot.material;
  if (!material) return null;
  // 权威值：清单里直接落的物理平铺尺度。
  if (material.tilingMeters > 0) return material.tilingMeters;
  // 旧清单只有无量纲的 uvScale，按当初的公式反推（bounds 在这个来回里是约掉的）。
  if (!(material.uvScale > 0)) return null;
  const bounds = slot.bounds || { width: 0, height: 0, depth: 0 };
  const span = Math.max(bounds.width, bounds.depth);
  if (!(span > 0)) return null;
  return span / material.uvScale;
}

function surfaceTexture(slot, slotId, layer) {
  const material = slot.material;
  if (!material) return null;
  const path = layer === "blend" ? material.blend : material.base;
  // null = 那一层还没生产出来。真资产是陆续到位的，这不是错误。
  if (!path) return null;
  const cacheKey = slotId + "/" + layer;
  if (!loadedTexture.has(cacheKey)) {
    surfaceLoads[cacheKey] = { loaded: false };
    const texture = new THREE.TextureLoader().load(
      new URL("../" + path, ASSET_RUNTIME_URL).href,
      () => {
        surfaceLoads[cacheKey] = { loaded: true };
        try {
          const fact = factoryFact("surface", slotId, layer, path);
          if (fact) fact.loaded = true;
        } catch {}
      },
      undefined,
      () => {
        surfaceLoads[cacheKey] = {
          loaded: false,
          error: "texture_load_failed",
        };
        try {
          const fact = factoryFact("surface", slotId, layer, path);
          if (fact) fact.error = "texture_load_failed";
        } catch {}
      },
    );
    texture.wrapS = THREE.RepeatWrapping;
    texture.wrapT = THREE.RepeatWrapping;
    // 缓存保留原始通道；颜色/数据用途在独立副本上指定，不改变旧 textureOf 的采样语义。
    loadedTexture.set(cacheKey, texture);
  }
  // clone 共享图片 source，而 repeat/offset 独立。颜色空间/采样参数不同可能产生独立 GPU 纹理。
  const copy = loadedTexture.get(cacheKey).clone();
  try {
    trackFactoryTexture(copy, slotId, layer, path);
  } catch {}
  return copy;
}

function loadPbrAtlasTexture(path) {
  if (!path) return null;
  if (!loadedPbrAtlas.has(path)) {
    pbrAtlasLoads[path] = { loaded: false };
    const texture = new THREE.TextureLoader().load(
      new URL("../" + path, ASSET_RUNTIME_URL).href,
      () => {
        pbrAtlasLoads[path] = { loaded: true };
      },
      undefined,
      () => {
        pbrAtlasLoads[path] = {
          loaded: false,
          error: "pbr_atlas_load_failed",
        };
      },
    );
    texture.wrapS = THREE.ClampToEdgeWrapping;
    texture.wrapT = THREE.ClampToEdgeWrapping;
    texture.colorSpace = THREE.NoColorSpace;
    texture.minFilter = THREE.LinearMipmapLinearFilter;
    texture.magFilter = THREE.LinearFilter;
    loadedPbrAtlas.set(path, texture);
  }
  return loadedPbrAtlas.get(path);
}

function surfacePbrConfig(baseSlotId, blendSlotId) {
  const atlas = manifest && manifest.surfacePbr;
  if (!atlas || !atlas.normalAtlas || !atlas.ormAtlas || !atlas.slots) {
    return null;
  }
  const baseRect =
    typeof baseSlotId === "string" ? atlas.slots[baseSlotId] || null : null;
  const blendRect =
    typeof blendSlotId === "string" ? atlas.slots[blendSlotId] || null : null;
  if (!baseRect && !blendRect) return null;
  const normalAtlas = loadPbrAtlasTexture(atlas.normalAtlas);
  const ormAtlas = loadPbrAtlasTexture(atlas.ormAtlas);
  if (!normalAtlas || !ormAtlas) return null;
  return {
    normalAtlas: normalAtlas,
    ormAtlas: ormAtlas,
    base: baseRect,
    blend: blendRect,
  };
}

function alignOrigin(object, origin) {
  object.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(object);
  if (box.isEmpty()) return;
  const center = box.getCenter(new THREE.Vector3());
  const y =
    origin === "bottom-center"
      ? box.min.y
      : origin === "top-center"
        ? box.max.y
        : center.y;
  object.position.add(new THREE.Vector3(-center.x, -y, -center.z));
  object.updateMatrixWorld(true);
}

function applyGeneratedTransform(object, transform) {
  const value = transform || {
    scale: [1, 1, 1],
    rotationY: 0,
    offset: [0, 0, 0],
  };
  // 使用生产期提供的 Three.js 缩放三元组，不再二次推导。
  object.scale.set(value.scale[0], value.scale[1], value.scale[2]);
  // ★ 两个角度的施加顺序是契约，别改成先 X 后 Y ★ 默认 Euler order 是 "XYZ"，在 z=0 时那个
  // 矩阵展开正好是 R = Rx·Ry，也就是**先绕 Y 再绕 X**——平台按这个顺序推导出 scale 与 offset，
  // 换个顺序在 90° 上差的不是小数而是整根轴（物件会躺下去、还埋进地里）。
  // rotationX 只在轴向重排选了 x-90 时非 0；旧清单没有这个键，缺省 0 即「没有重排」。
  object.rotation.set(value.rotationX || 0, value.rotationY, 0);
  object.position.set(value.offset[0], value.offset[1], value.offset[2]);
  object.updateMatrixWorld(true);
}

function assertObject3D(value, source) {
  if (!value || value.isObject3D !== true)
    throw new Error(source + " 未返回 THREE.Object3D");
  return value;
}

function loadGlb(resource, sha256) {
  const url = new URL("../" + resource, ASSET_RUNTIME_URL);
  // Delivered rigs keep a stable path; content identity invalidates both caches.
  if (typeof sha256 === "string" && /^[a-f0-9]{64}$/.test(sha256)) {
    url.searchParams.set("sha256", sha256);
  }
  const key = url.href;
  if (!loadedGlb.has(key)) {
    loadedGlb.set(
      key,
      new Promise((resolve, reject) => {
        // ★ animations 与 scenes 必须一起留下 ★ animations 用于绑骨角色；
        // scenes 承载静态模型离线派生的多级 LOD（scenes[0]=LOD0 默认完整网格，scenes[1..N]=LOD1..N）。
        loader.load(
          url.href,
          (gltf) => {
            resolve({
              scene: gltf.scene,
              scenes:
                Array.isArray(gltf.scenes) && gltf.scenes.length > 0
                  ? gltf.scenes
                  : [gltf.scene],
              animations: gltf.animations || [],
              parser: gltf.parser,
            });
          },
          undefined,
          reject,
        );
      }),
    );
  }
  return loadedGlb.get(key);
}

const LOD_RENDER_TIER = (() => {
  const forced =
    typeof location === "object" && location
      ? new URLSearchParams(location.search || "").get("mode")
      : null;
  if (forced === "mobile" || forced === "pc") return forced;
  return typeof matchMedia === "function" &&
    matchMedia("(pointer: coarse)").matches
    ? "mobile"
    : "pc";
})();

// 静态多级 LOD 实例弱引用注册表：WeakMap 将 entry 生命周期绑定到 outer，
// 业务 despawn 并丢弃 outer 后 entry 与 WeakRef 自动回收，既不早收也不泄漏。
const lodEntries = new WeakMap();
const lodRegistry = [];
const instancedLodEntries = new WeakMap();
const instancedLodRegistry = [];
const hookedLodScenes = new WeakSet();
let lodScratch = null;
function getLodScratch() {
  if (!lodScratch) {
    lodScratch = {
      camPos: new THREE.Vector3(),
      worldCenter: new THREE.Vector3(),
      scaleX: new THREE.Vector3(),
      scaleY: new THREE.Vector3(),
      scaleZ: new THREE.Vector3(),
      instCamDir: new THREE.Vector3(),
      instProjScreen: new THREE.Matrix4(),
      instFrustum: new THREE.Frustum(),
      instSphere: new THREE.Sphere(),
      instTmpMat: new THREE.Matrix4(),
      instWorldCenter: new THREE.Vector3(),
      instWorldMat: new THREE.Matrix4(),
    };
  }
  return lodScratch;
}

function extractLodScenes(loaded) {
  const scenes = loaded && Array.isArray(loaded.scenes) ? loaded.scenes : null;
  if (!scenes || scenes.length <= 1) return null;
  const tagged = scenes
    .filter(
      (scene) =>
        scene &&
        scene.userData &&
        scene.userData.hmLod &&
        typeof scene.userData.hmLod.level === "number",
    )
    .sort((a, b) => a.userData.hmLod.level - b.userData.hmLod.level);
  if (tagged.length <= 1 || tagged[0] !== loaded.scene) return null;
  return tagged;
}

function computeLodFovScale(camera) {
  const fov = camera && typeof camera.fov === "number" ? camera.fov : 60;
  if (!Number.isFinite(fov) || fov <= 1 || fov >= 175) return 1.0;
  const zoom =
    camera &&
    typeof camera.zoom === "number" &&
    Number.isFinite(camera.zoom) &&
    camera.zoom > 0
      ? camera.zoom
      : 1.0;
  // 以 60° 垂直视角为基准按屏幕投影占比归一：覆盖常规长焦（36°–45°）与 RTS/等距俯视
  // 窄视角长焦（15°–25°），按 tan(30°)*zoom/tan(fov/2) 等比拉远切档与阴影剔除距离，
  // 避免高空长焦下画面内建筑/树冠过早切档破碎或阴影被误杀。
  const raw = (Math.tan(Math.PI / 6) * zoom) / Math.tan((fov * Math.PI) / 360);
  return Math.max(0.75, Math.min(5.0, raw));
}

function shadowCullDistanceFor(isFoliage, worldRadius, fovScale = 1.0) {
  const tierScale = (LOD_RENDER_TIER === "mobile" ? 0.65 : 1.0) * fovScale;
  return (
    Math.max(isFoliage ? 42 : 60, (isFoliage ? 9.5 : 18.0) * worldRadius) *
    tierScale
  );
}

function lodThresholdsFor(levelCount, worldRadius, fovScale = 1.0) {
  const tierScale = (LOD_RENDER_TIER === "mobile" ? 0.65 : 1.0) * fovScale;
  if (levelCount >= 4) {
    return [
      Math.max(12, 4.5 * worldRadius) * tierScale,
      Math.max(28, 9.5 * worldRadius) * tierScale,
      Math.max(55, 18.0 * worldRadius) * tierScale,
    ];
  }
  if (levelCount === 3) {
    return [
      Math.max(14, 5.0 * worldRadius) * tierScale,
      Math.max(40, 14.0 * worldRadius) * tierScale,
    ];
  }
  return [Math.max(20, 7.0 * worldRadius) * tierScale];
}

function foliageLodThresholdsFor(levelCount, worldRadius, fovScale = 1.0) {
  // 保中景轻量 LOD1、把 8 面烘焙 Impostor (LOD2) 推到真正远景（树高 <= ~6% 屏高），
  // 避免 RTS 高俯角与移动端把可玩区域内的树木过早打成模糊面片。
  const tierScale = (LOD_RENDER_TIER === "mobile" ? 0.72 : 1.0) * fovScale;
  if (levelCount >= 3) {
    return [
      Math.max(28, 8.0 * worldRadius) * tierScale,
      Math.max(76, 22.0 * worldRadius) * tierScale,
    ];
  }
  return [Math.max(32, 9.0 * worldRadius) * tierScale];
}

function resolveLodThresholds(entry, levelCount, worldRadius, fovScale) {
  const auto = entry.isFoliage
    ? foliageLodThresholdsFor(levelCount, worldRadius, fovScale)
    : lodThresholdsFor(levelCount, worldRadius, fovScale);
  const custom = entry.customThresholds;
  if (!custom) return auto;
  // Author 传入的 lodDistances 视为 60° 基准米数：统一按 fovScale 缩放，且不低于平台自动安全下限。
  // 这样允许拉远保高模，但阻止在 32°–45° 窄视角/RTS 俯视下手写激进距离把中景树压进 LOD2。
  const out = new Array(auto.length);
  for (let i = 0; i < auto.length; i += 1) {
    if (i < custom.length) {
      out[i] = Math.max(auto[i], custom[i] * fovScale);
    } else {
      const autoGap = i > 0 ? Math.max(0, auto[i] - auto[i - 1]) : 0;
      out[i] = Math.max(auto[i], (i > 0 ? out[i - 1] : 0) + autoGap);
    }
    if (i > 0 && out[i] < out[i - 1]) out[i] = out[i - 1];
  }
  return out;
}

function unregisterLodInstance(outer) {
  const entry = lodEntries.get(outer);
  if (!entry) return;
  lodEntries.delete(outer);
  entry.outer = null;
}

function findRootSceneOf(object) {
  let current = object;
  while (current && current.parent) current = current.parent;
  return current && current.isScene ? current : null;
}

function isLodIgnoredCamera(camera) {
  if (!camera || camera.isPerspectiveCamera !== true) return true;
  if (camera.userData) {
    if (camera.userData.__hmIgnoreLod === true) return true;
    if (camera.userData.hmInternalCamera === true) return true;
  }
  if (
    camera.parent &&
    (camera.parent.isCubeCamera === true || camera.parent.type === "CubeCamera")
  ) {
    return true;
  }
  // 跳过斜裁剪平面反射镜像相机（Lengyel oblique near-plane 会改写投影矩阵第 3 行 pe[2]/pe[6]）。
  const pe = camera.projectionMatrix && camera.projectionMatrix.elements;
  if (pe && (Math.abs(pe[2]) > 1e-4 || Math.abs(pe[6]) > 1e-4)) return true;
  return false;
}

function updateInstancedLodEntry(entry, renderScene, camera, force) {
  if (!entry || !entry.container) return;
  const container = entry.container;
  if (!force) {
    if (!container.visible || !container.parent) return;
    if (renderScene && findRootSceneOf(container) !== renderScene) return;
  }
  if (
    (renderScene &&
      renderScene.userData &&
      renderScene.userData.__hmWarmupActive === true) ||
    isLodIgnoredCamera(camera)
  ) {
    return;
  }

  const sc = getLodScratch();
  const lodCamPos = sc.camPos;
  const instLodCamDir = sc.instCamDir;
  const instLodProjScreen = sc.instProjScreen;
  const instLodFrustum = sc.instFrustum;
  const instLodSphere = sc.instSphere;
  const instLodTmpMat = sc.instTmpMat;
  const instLodWorldCenter = sc.instWorldCenter;
  const instLodWorldMat = sc.instWorldMat;
  const lodScaleX = sc.scaleX;
  const lodScaleY = sc.scaleY;
  const lodScaleZ = sc.scaleZ;
  camera.getWorldPosition(lodCamPos);
  camera.getWorldDirection(instLodCamDir);
  container.updateWorldMatrix(true, false);
  const cMat = container.matrixWorld;
  const cElems = cMat.elements;
  let containerChanged = !entry.hasUpdated;
  if (!containerChanged) {
    for (let k = 0; k < 16; k += 1) {
      if (Math.abs(cElems[k] - entry.lastContainerElems[k]) > 1e-4) {
        containerChanged = true;
        break;
      }
    }
  }
  const fovScale = computeLodFovScale(camera);
  if (!force && !containerChanged) {
    const dx = lodCamPos.x - entry.lastCamX;
    const dy = lodCamPos.y - entry.lastCamY;
    const dz = lodCamPos.z - entry.lastCamZ;
    const distSq = dx * dx + dy * dy + dz * dz;
    const dirDot =
      instLodCamDir.x * entry.lastDirX +
      instLodCamDir.y * entry.lastDirY +
      instLodCamDir.z * entry.lastDirZ;
    const fovDiff = Math.abs(fovScale - (entry.lastFovScale || 1));
    if (distSq < 0.0625 && dirDot > 0.998 && fovDiff < 0.01) return;
  }

  entry.lastCamX = lodCamPos.x;
  entry.lastCamY = lodCamPos.y;
  entry.lastCamZ = lodCamPos.z;
  entry.lastDirX = instLodCamDir.x;
  entry.lastDirY = instLodCamDir.y;
  entry.lastDirZ = instLodCamDir.z;
  entry.lastFovScale = fovScale;
  for (let k = 0; k < 16; k += 1) entry.lastContainerElems[k] = cElems[k];
  entry.hasUpdated = true;

  const useFrustum = entry.frustumCulled;
  if (useFrustum) {
    camera.updateMatrixWorld();
    instLodProjScreen.multiplyMatrices(
      camera.projectionMatrix,
      camera.matrixWorldInverse,
    );
    instLodFrustum.setFromProjectionMatrix(instLodProjScreen);
  }

  cMat.extractBasis(lodScaleX, lodScaleY, lodScaleZ);
  const containerMaxScale = Math.max(
    lodScaleX.length(),
    lodScaleY.length(),
    lodScaleZ.length(),
    1e-3,
  );
  const tierScale = LOD_RENDER_TIER === "mobile" ? 0.65 : 1.0;

  for (let b = 0; b < entry.buckets.length; b += 1) {
    entry.buckets[b].items.length = 0;
  }
  const countsPerLevel = new Array(entry.levelCount).fill(0);
  let visibleInstances = 0;

  const instances = entry.instances;
  const levelCount = entry.levelCount;
  for (let i = 0; i < instances.length; i += 1) {
    const inst = instances[i];
    instLodWorldMat.multiplyMatrices(cMat, inst.mat);
    instLodWorldCenter.copy(inst.baseCenter).applyMatrix4(instLodWorldMat);
    const worldRadius = Math.max(
      0.5,
      inst.baseRadius * inst.maxScale * containerMaxScale,
    );
    const dist = instLodWorldCenter.distanceTo(lodCamPos);

    if (useFrustum) {
      // 保留近距视锥外实例，防止镜头边缘旁的高树投影突然消失（按 fovScale 同步长焦视距）。
      const shadowKeep = Math.max(24, 5.0 * worldRadius) * tierScale * fovScale;
      if (dist > shadowKeep) {
        instLodSphere.set(instLodWorldCenter, worldRadius * 1.35);
        if (!instLodFrustum.intersectsSphere(instLodSphere)) {
          continue;
        }
      }
    }

    let nextLevel = 0;
    if (levelCount > 1) {
      const thresholds = resolveLodThresholds(
        entry,
        levelCount,
        worldRadius,
        fovScale,
      );
      nextLevel = inst.activeLevel < 0 ? 0 : inst.activeLevel;
      if (inst.activeLevel < 0) {
        while (nextLevel < levelCount - 1 && dist > thresholds[nextLevel]) {
          nextLevel += 1;
        }
      } else {
        while (
          nextLevel < levelCount - 1 &&
          dist > thresholds[nextLevel] * 1.05
        ) {
          nextLevel += 1;
        }
        while (nextLevel > 0 && dist < thresholds[nextLevel - 1] * 0.95) {
          nextLevel -= 1;
        }
      }
      inst.activeLevel = nextLevel;
    }

    let bucket;
    if (entry.farShadowOffBucket && nextLevel === levelCount - 1) {
      const shadowCutoff = shadowCullDistanceFor(
        entry.isFoliage,
        worldRadius,
        fovScale,
      );
      if (inst.shadowOff === undefined) {
        inst.shadowOff = dist > shadowCutoff;
      } else if (!inst.shadowOff && dist > shadowCutoff * 1.08) {
        inst.shadowOff = true;
      } else if (inst.shadowOff && dist < shadowCutoff * 0.92) {
        inst.shadowOff = false;
      }
      const bucketProtoIdx = entry.collapseFarSeed ? 0 : inst.protoIndex;
      bucket = inst.shadowOff
        ? entry.farShadowOffBucket
        : entry.bucketGrid[bucketProtoIdx][nextLevel];
    } else {
      if (entry.farShadowOffBucket) inst.shadowOff = false;
      const bucketProtoIdx =
        entry.collapseFarSeed && nextLevel === levelCount - 1
          ? 0
          : inst.protoIndex;
      bucket = entry.bucketGrid[bucketProtoIdx][nextLevel];
    }
    bucket.items.push(inst);
    countsPerLevel[nextLevel] += 1;
    visibleInstances += 1;
  }

  let activeTriangles = 0;
  let castingShadowCount = 0;
  for (let b = 0; b < entry.buckets.length; b += 1) {
    const bucket = entry.buckets[b];
    const items = bucket.items;
    const cnt = items.length;
    let bucketCastsShadow = false;
    let sameAsLast = false;
    if (cnt > 0) {
      if (
        !force &&
        bucket.lastItems !== null &&
        bucket.lastItems.length === cnt
      ) {
        sameAsLast = true;
        const prev = bucket.lastItems;
        for (let k = 0; k < cnt; k += 1) {
          if (prev[k] !== items[k]) {
            sameAsLast = false;
            break;
          }
        }
      }
      if (!sameAsLast) {
        if (!bucket.lastItems) bucket.lastItems = new Array(cnt);
        else bucket.lastItems.length = cnt;
        for (let k = 0; k < cnt; k += 1) bucket.lastItems[k] = items[k];
      }
    }
    for (let m = 0; m < bucket.meshes.length; m += 1) {
      const rec = bucket.meshes[m];
      const im = rec.im;
      im.count = cnt;
      im.visible = cnt > 0;
      if (cnt > 0) {
        if (!sameAsLast) {
          for (let k = 0; k < cnt; k += 1) {
            instLodTmpMat.copy(items[k].mat).multiply(rec.localMat);
            im.setMatrixAt(k, instLodTmpMat);
          }
          if (
            typeof im.instanceMatrix.clearUpdateRanges === "function" &&
            typeof im.instanceMatrix.addUpdateRange === "function"
          ) {
            im.instanceMatrix.clearUpdateRanges();
            im.instanceMatrix.addUpdateRange(0, cnt * 16);
          }
          im.instanceMatrix.needsUpdate = true;
        }
        activeTriangles += rec.triangles * cnt;
        if (im.castShadow) bucketCastsShadow = true;
      }
    }
    if (cnt > 0 && bucketCastsShadow) castingShadowCount += cnt;
  }

  entry.updatedCount += 1;
  entry.state.visibleInstances = visibleInstances;
  entry.state.countsPerLevel = countsPerLevel;
  entry.state.activeTriangles = activeTriangles;
  entry.state.castingShadowCount = castingShadowCount;
  entry.state.updatedCount = entry.updatedCount;
}

function updateSceneLods(renderScene, camera) {
  if (
    !renderScene ||
    (renderScene.userData && renderScene.userData.__hmWarmupActive === true) ||
    isLodIgnoredCamera(camera)
  ) {
    return;
  }
  const sc = getLodScratch();
  const lodCamPos = sc.camPos;
  const lodWorldCenter = sc.worldCenter;
  const lodScaleX = sc.scaleX;
  const lodScaleY = sc.scaleY;
  const lodScaleZ = sc.scaleZ;
  camera.getWorldPosition(lodCamPos);
  if (renderScene.userData) {
    let camMeta = renderScene.userData.__hmCameraPos;
    if (!camMeta) {
      camMeta = { x: 0, y: 0, z: 0, at: 0 };
      renderScene.userData.__hmCameraPos = camMeta;
    }
    camMeta.x = lodCamPos.x;
    camMeta.y = lodCamPos.y;
    camMeta.z = lodCamPos.z;
    camMeta.at =
      typeof performance === "object" && performance.now
        ? performance.now()
        : Date.now();
  }
  const fovScale = computeLodFovScale(camera);
  for (let i = lodRegistry.length - 1; i >= 0; i -= 1) {
    const entry = lodRegistry[i].deref();
    if (!entry || !entry.outer) {
      lodRegistry.splice(i, 1);
      continue;
    }
    const outer = entry.outer;
    if (!outer.visible || !outer.parent) continue;
    if (findRootSceneOf(outer) !== renderScene) continue;

    lodWorldCenter.copy(entry.baseCenter).applyMatrix4(entry.inner.matrixWorld);
    entry.inner.matrixWorld.extractBasis(lodScaleX, lodScaleY, lodScaleZ);
    const maxScale = Math.max(
      lodScaleX.length(),
      lodScaleY.length(),
      lodScaleZ.length(),
      1e-3,
    );
    const worldRadius = Math.max(0.5, entry.baseRadius * maxScale);
    const dist = lodWorldCenter.distanceTo(lodCamPos);
    entry.state.lastDistance = dist;

    const forced = outer.userData ? outer.userData.hmLodForceLevel : undefined;
    const isForced =
      typeof forced === "number" &&
      Number.isInteger(forced) &&
      forced >= 0 &&
      forced < entry.tiers.length;
    let nextLevel = entry.activeLevel;
    if (isForced) {
      nextLevel = forced;
    } else {
      const thresholds = resolveLodThresholds(
        entry,
        entry.tiers.length,
        worldRadius,
        fovScale,
      );
      while (
        nextLevel < entry.tiers.length - 1 &&
        dist > thresholds[nextLevel] * 1.06
      ) {
        nextLevel += 1;
      }
      while (nextLevel > 0 && dist < thresholds[nextLevel - 1] * 0.94) {
        nextLevel -= 1;
      }
    }

    if (nextLevel !== entry.activeLevel || !entry.tiers[nextLevel].visible) {
      for (let t = 0; t < entry.tiers.length; t += 1) {
        entry.tiers[t].visible = t === nextLevel;
      }
      const nextTier = entry.tiers[nextLevel];
      nextTier.updateMatrixWorld(true);
      if (nextLevel !== entry.activeLevel) {
        entry.activeLevel = nextLevel;
        entry.switchedCount += 1;
        entry.state.activeLevel = nextLevel;
        entry.state.switchedCount = entry.switchedCount;
      }
    }

    // 远距投影自动剔除（缓存状态，仅跨阈值时切换，尊重原始 castShadow 设置）。
    if (
      !isForced &&
      !(outer.userData && outer.userData.hmDisableShadowCull === true)
    ) {
      const shadowCutoff = shadowCullDistanceFor(
        entry.isFoliage,
        worldRadius,
        fovScale,
      );
      if (entry.castingShadow && dist > shadowCutoff * 1.08) {
        entry.castingShadow = false;
        entry.state.castingShadow = false;
        for (let m = 0; m < entry.meshes.length; m += 1) {
          entry.meshes[m].mesh.castShadow = false;
        }
      } else if (!entry.castingShadow && dist < shadowCutoff * 0.92) {
        entry.castingShadow = true;
        entry.state.castingShadow = true;
        for (let m = 0; m < entry.meshes.length; m += 1) {
          entry.meshes[m].mesh.castShadow = entry.meshes[m].origCastShadow;
        }
      }
    }
  }

  for (let i = instancedLodRegistry.length - 1; i >= 0; i -= 1) {
    const instEntry = instancedLodRegistry[i].deref();
    if (!instEntry || !instEntry.container) {
      instancedLodRegistry.splice(i, 1);
      continue;
    }
    updateInstancedLodEntry(instEntry, renderScene, camera, false);
  }
}

function installLazyLodHook(mesh) {
  if (!mesh) return;
  const prevBefore = mesh.onBeforeRender;
  let fired = false;
  const lazyHook = function (renderer, renderScene, camera) {
    rememberRenderer(renderer);
    if (!fired && renderScene && renderScene.isScene) {
      fired = true;
      if (mesh.onBeforeRender === lazyHook) {
        mesh.onBeforeRender = prevBefore;
      }
      if (!hookedLodScenes.has(renderScene)) {
        installSceneLodHook(renderScene);
        updateSceneLods(renderScene, camera);
      }
    }
    if (typeof prevBefore === "function") {
      prevBefore.apply(this, arguments);
    }
  };
  mesh.onBeforeRender = lazyHook;
}

function installSceneLodHook(scene) {
  if (!scene || !scene.isScene || hookedLodScenes.has(scene)) return;
  hookedLodScenes.add(scene);
  const previous = scene.onBeforeRender;
  scene.onBeforeRender = function (
    renderer,
    renderScene,
    camera,
    renderTarget,
    material,
    group,
  ) {
    rememberRenderer(renderer);
    updateSceneLods(renderScene, camera);
    if (typeof previous === "function") {
      previous.call(
        this,
        renderer,
        renderScene,
        camera,
        renderTarget,
        material,
        group,
      );
    }
  };
}

function registerLodInstance(outer, inner, tiers, options) {
  const baseBox = new THREE.Box3().setFromObject(tiers[0]);
  const baseSphere = baseBox.getBoundingSphere(new THREE.Sphere());
  const baseRadius =
    Number.isFinite(baseSphere.radius) && baseSphere.radius > 0
      ? baseSphere.radius
      : 1;
  const baseCenter = Number.isFinite(baseSphere.center.x)
    ? baseSphere.center.clone()
    : new THREE.Vector3();
  const meshes = [];
  let firstMesh = null;
  for (let i = 0; i < tiers.length; i += 1) {
    tiers[i].traverse((node) => {
      if (node.isMesh) {
        if (!firstMesh && i === 0) firstMesh = node;
        meshes.push({ mesh: node, origCastShadow: node.castShadow === true });
      }
    });
  }
  const trianglesPerLevel = tiers.map(
    (tier) => tier.userData?.hmLod?.triangles ?? null,
  );
  const modesPerLevel = tiers.map((tier) => tier.userData?.hmLod?.mode ?? null);
  const isFoliage = Boolean(options && options.isFoliage);
  const state = {
    levels: tiers.length,
    activeLevel: 0,
    trianglesPerLevel,
    modesPerLevel,
    isFoliage,
    baseRadius,
    lastDistance: null,
    switchedCount: 0,
    castingShadow: true,
  };
  outer.userData.hmLodState = state;
  const entry = {
    outer,
    inner,
    tiers,
    meshes,
    baseRadius,
    baseCenter,
    isFoliage,
    customThresholds:
      options && Array.isArray(options.customThresholds)
        ? options.customThresholds
        : null,
    activeLevel: 0,
    switchedCount: 0,
    castingShadow: true,
    state,
  };
  lodEntries.set(outer, entry);
  lodRegistry.push(new WeakRef(entry));
  // 若游戏未调用 setupLighting/syncSceneLights，首帧渲染时自动惰性挂接所在 Scene 的 onBeforeRender。
  installLazyLodHook(firstMesh);
  if (sceneRef && sceneRef.isScene) {
    installSceneLodHook(sceneRef);
  }
}

// 角色网格先完成只供生产线绑骨使用；动作未交付时画面仍使用原槽位的几何占位。
// 终态的自然姿势降级继续可用，已知 T-pose 原件不能在动画加载失败后漏出。
function canDeliverGenerated(slot, generated) {
  const rig = slot.rig;
  if (!rig) return true;
  if (!rig.outcome || rig.outcome === "rigged") return false;
  if (generated && generated.tposeDesign === true) return false;
  return rig.outcome !== "tpose_static" || rig.staticFallback === true;
}

async function createGenerated(slot, generated) {
  if (!canDeliverGenerated(slot, generated)) return null;
  if (!generated || generated.status !== "ready" || !generated.resource)
    return null;
  // 克隆缓存的节点树与骨架，避免多个实例共享同一个 Object3D 或骨架。
  // 加载传入的 generated：它可能来自变体或部件，而不是主槽位。
  const loaded = await loadGlb(generated.resource, generated.sha256);
  const lodScenes = extractLodScenes(loaded);
  let inner;
  let lodTiers = null;
  if (lodScenes) {
    inner = new THREE.Group();
    inner.name = "hm_lod_inner";
    lodTiers = [];
    try {
      for (let i = 0; i < lodScenes.length; i += 1) {
        const tier = cloneLitScene(
          lodScenes[i],
          "generated asset LOD_" + i,
          (object) => applyGeneratedTransform(object, generated.transform),
        );
        tier.userData.hmLodLevel = i;
        if (lodScenes[i].userData && lodScenes[i].userData.hmLod) {
          tier.userData.hmLod = lodScenes[i].userData.hmLod;
        }
        tier.visible = i === 0;
        inner.add(tier);
        lodTiers.push(tier);
      }
    } catch (error) {
      releaseAssetInstance(inner);
      throw error;
    }
  } else {
    // 归一化写在克隆出来的 GLB scene 本身（内层）：applyGeneratedTransform 是部分覆盖
    // （只设 scale/rotation.y/position，不动 rotation.x/z），保持内层世界变换与旧行为一致。
    // ★ 统一套 lit 材质 ★ GLB 自带的 MeshStandardMaterial 与表面那套 lit 混合对光的响应不同，
    // 同一盏灯下资产和地面会像两个世界。贴图/法线/ORM 都透传，所以观感不丢，换的只是光照口径。
    // 顺带把 castShadow/receiveShadow 开上——GLB 里这两个默认是 false。
    inner = cloneLitScene(loaded.scene, "generated asset", (object) =>
      applyGeneratedTransform(object, generated.transform),
    );
  }
  const outer = wrapForBusiness(inner);
  outer.userData.factoryResource = generated.resource;
  outer.userData.factorySha256 = generated.sha256;
  outer.userData.factoryTransform = generated.transform;
  if (lodTiers) {
    registerLodInstance(outer, inner, lodTiers);
  }
  return outer;
}

function applyPartTransform(node, part) {
  const attach = part.attach || {};
  const position = attach.position || [0, 0, 0];
  const quaternion = attach.quaternion || [0, 0, 0, 1];
  const scale = attach.scale || [1, 1, 1];
  node.name = part.name;
  const pivot = part.pivot || [0, 0, 0];
  if (node.children[0])
    node.children[0].position.add(
      new THREE.Vector3(pivot[0], pivot[1], pivot[2]),
    );
  node.position.set(position[0], position[1], position[2]);
  node.quaternion.set(
    quaternion[0],
    quaternion[1],
    quaternion[2],
    quaternion[3],
  );
  node.scale.set(scale[0], scale[1], scale[2]);
}

async function createParted(slot, variant, id) {
  if (!Array.isArray(slot.parts) || slot.parts.length === 0) return null;
  const root = new THREE.Group();
  try {
    for (const part of slot.parts) {
      const node = await createGenerated(slot, part.generated);
      if (!node) continue;
      root.add(node);
      applyPartTransform(node, part);
      try {
        trackFactoryObject(
          node,
          "model",
          id,
          part.name,
          part.generated.resource,
        );
      } catch {}
    }
    if (!root.children.length) return null;
    /** 按宿主 origin 对整个组合体落位；部件 origin 仅决定各自旋转中心。
     * 使用当前装配结果的真实包围盒，内层归一化，外层保留给业务变换。 */
    alignOrigin(root, slot.origin);
    return wrapForBusiness(root);
  } catch (error) {
    releaseAssetInstance(root);
    throw error;
  }
}

function extractManifestClothProfile(rig) {
  const cloth = rig?.cloth;
  if (!cloth || typeof cloth !== "object" || Array.isArray(cloth)) return null;
  if (cloth.modelSha256 && rig?.sha256 && cloth.modelSha256 !== rig.sha256) {
    return null;
  }
  const out = {};
  if (typeof cloth.enabled === "boolean") out.enabled = cloth.enabled;
  if (typeof cloth.fabric === "string") out.fabric = cloth.fabric;
  if (
    cloth.roleOverrides &&
    typeof cloth.roleOverrides === "object" &&
    !Array.isArray(cloth.roleOverrides)
  ) {
    out.roleOverrides = { ...cloth.roleOverrides };
  }
  if (Number.isFinite(cloth.gravityScale))
    out.gravityScale = cloth.gravityScale;
  if (Number.isFinite(cloth.mass)) out.mass = cloth.mass;
  if (Number.isFinite(cloth.adhesion)) out.adhesion = cloth.adhesion;
  return Object.keys(out).length ? Object.freeze(out) : null;
}

/** 加载动画 GLB，按绑定高度等比缩放，再由动画运行时施加每个 clip 的贴地抬升。
 * 动画模块惰性加载，缺失只使角色降级。不要套静态网格的逐轴缩放或绑定姿态 AABB。 */
async function createRigged(slot, id) {
  // Hold the applied normalization stable across loading; later manifest updates must not reinterpret this instance.
  slot = {
    ...slot,
    bounds: { ...slot.bounds },
    generated: slot.generated
      ? {
          ...slot.generated,
          transform: slot.generated.transform
            ? { ...slot.generated.transform }
            : undefined,
        }
      : undefined,
    rig: slot.rig
      ? {
          ...slot.rig,
          clips: Array.isArray(slot.rig.clips)
            ? [...slot.rig.clips]
            : slot.rig.clips,
          groundLifts: { ...slot.rig.groundLifts },
        }
      : undefined,
  };

  const rig = slot.rig;
  if (!rig || rig.status !== "ready" || !rig.resource) return null;
  const clothProfile = extractManifestClothProfile(rig);
  const normalization = characterNormalization(slot);
  const loaded = await loadGlb(rig.resource, rig.sha256);
  const loadedClips = Array.isArray(loaded.animations) ? loaded.animations : [];
  // An explicit empty clip list is an honest model-only delivery. Keep the
  // character visible without registering unverified or nonexistent actions.
  if (
    loadedClips.length === 0 ||
    (Array.isArray(rig.clips) && rig.clips.length === 0)
  ) {
    const inner = cloneLitScene(loaded.scene, "model-only character");
    const holder = new THREE.Group();
    const oriented =
      slot.generated && slot.generated.transform
        ? slot.generated.transform
        : null;
    holder.rotation.set(
      oriented && oriented.rotationX ? oriented.rotationX : 0,
      oriented && oriented.rotationY ? oriented.rotationY : 0,
      0,
    );
    holder.add(inner);
    holder.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(holder);
    const height = box.max.y - box.min.y;
    // Qualified grip transforms use the same recorded bind height as animated delivery.
    // Historical model-only characters without that measurement remain visible via the previous AABB fallback.
    const measuredHeight = Number(rig.bindHeight);
    const normalizationHeight =
      Number.isFinite(measuredHeight) && measuredHeight > 0
        ? measuredHeight
        : height;
    if (
      Number.isFinite(normalizationHeight) &&
      normalizationHeight > 0 &&
      slot.bounds.height > 0
    )
      holder.scale.setScalar(slot.bounds.height / normalizationHeight);
    alignOrigin(holder, slot.origin);
    const outer = wrapForBusiness(holder);
    outer.userData.factoryResource = rig.resource;
    outer.userData.factorySha256 = rig.sha256;
    if (clothProfile) outer.userData.hmClothProfile = clothProfile;
    createdCharacterNormalizations.set(outer, normalization);
    return outer;
  }
  /**
   * ★ 只交付清单里那批 clip，GLB 里多出来的不能交给业务 ★
   *
   * `rig.clips` 是生产期**量到抬升量**的那批（事实），而 GLB 里可能还有别的——量测阶段量不到
   * 抬升量的那些会被排除出交付（见 `rig/produce.ts` 的 usableClipsOf）。
   *
   * 不过滤的后果不是「多几个可选动作」，是**角色沉下去**：`groundLifts` 里没有它们，而动画
   * 运行时查不到就按 0 抬升（`asset-animation.ts` 的 `lifts[key] || 0`），于是那个 clip 一播
   * 角色半截插进地面——正是「量不到就不交付」这条纪律要防的事。顺带 `clipsOf(obj)` 也才如实
   * 反映能用的动作，业务据它分支才有意义。
   *
   * 清单没给 `clips` 时（旧清单/还没量）退回全部：那是「不知道」，不是「都不能用」。
   */
  const usable = Array.isArray(rig.clips) ? rig.clips : null;
  const clips = usable
    ? loadedClips.filter((clip) => usable.indexOf(clip.name) >= 0)
    : loadedClips;
  // Only the faithful solver's own GLB provenance opts out of runtime corrections.
  // Route descriptions cannot prove how a delivered animation was produced.
  const definitions =
    loaded.parser && loaded.parser.json && loaded.parser.json.animations;
  const faithfulClips = loadedClips
    .filter((clip, index) => {
      const definition = Array.isArray(definitions) ? definitions[index] : null;
      const record =
        definition && definition.extras && definition.extras.hmMotionRetarget;
      return (
        definition &&
        definition.name === clip.name &&
        record &&
        (record.version === "faithful-mapping-v3" ||
          record.version === "faithful-mapping-v4" ||
          record.version === "faithful-mapping-v5" ||
          record.version === "faithful-mapping-v6" ||
          record.version === "quadruped-v4.1-native" ||
          record.version === "quadruped-dsl-v1") &&
        Number.isInteger(record.fps) &&
        record.fps >= 1 &&
        record.fps <= 120 &&
        typeof record.loop === "boolean" &&
        record.processing === null &&
        (record.durationSeconds === undefined ||
          (Number.isFinite(record.durationSeconds) &&
            record.durationSeconds > 0 &&
            record.durationSeconds <= 30)) &&
        typeof record.sourceSha256 === "string" &&
        /^[a-f0-9]{64}$/.test(record.sourceSha256) &&
        typeof record.targetBindFingerprint === "string" &&
        /^[a-f0-9]{64}$/.test(record.targetBindFingerprint)
      );
    })
    .map((clip) => clip.name);
  if (clips.length === 0)
    throw new Error(
      "绑骨产物里的 clip 与清单记录对不上：" +
        rig.resource +
        "（GLB 有 " +
        loadedClips.map((clip) => clip.name).join("、") +
        "，清单要 " +
        (usable || []).join("、") +
        "）",
    );

  const projectRoot = new URL("../", ASSET_RUNTIME_URL);
  const module = await import(
    new URL("runtime/asset-animation.js", projectRoot).href
  );
  if (typeof module.registerAnimated !== "function")
    throw new Error("动画运行时缺少 registerAnimated 导出");
  // 门面要转发的就是这一份句柄（业务拿不到这个模块的 URL，只拿得到 assets）。
  animationRuntime = module;

  // Allocate instance GPU resources only after the delivered clips and adapter
  // are usable; a failed rig can then fall back without leaking a partial clone.
  const inner = cloneLitScene(loaded.scene, "rigged asset");
  inner.traverse((node) => {
    if (node.isSkinnedMesh) node.frustumCulled = false;
  });

  // 等比缩放：声明高度 ÷ 生产期量出的绑定高度。量不到时按 1（不缩），而不是猜一个数。
  const measuredBindHeight = Number(rig.bindHeight);
  const bindHeight =
    Number.isFinite(measuredBindHeight) && measuredBindHeight > 0
      ? measuredBindHeight
      : 0;
  const scale = bindHeight > 0 ? slot.bounds.height / bindHeight : 1;
  const holder = new THREE.Group();
  holder.scale.set(scale, scale, scale);
  /** 绑骨模型沿用静态产物的朝向映射，只取旋转，不沿用其缩放和偏移。
   * 旋转施加到 holder，骨骼保持由 clip 驱动；使用相同的 Euler XYZ 顺序。
   * 四足原生重定向（quadruped-v4.1-native）与四足 DSL（quadruped-dsl-v1）均在
   * hmMotionRetarget.forwardYaw 记录骨架实测朝向补偿（转至 +Z），再叠加声明 forward
   * 轴对应的偏航角，以修正 Tripo 四足任意生成偏航。 */
  let quadrupedForwardYaw = null;
  if (Array.isArray(definitions)) {
    for (let i = 0; i < definitions.length; i++) {
      const rec =
        definitions[i] &&
        definitions[i].extras &&
        definitions[i].extras.hmMotionRetarget;
      if (
        rec &&
        (rec.version === "quadruped-v4.1-native" ||
          rec.version === "quadruped-dsl-v1") &&
        typeof rec.forwardYaw === "number" &&
        Number.isFinite(rec.forwardYaw)
      ) {
        quadrupedForwardYaw = rec.forwardYaw;
        break;
      }
    }
  }
  const oriented =
    slot.generated && slot.generated.transform
      ? slot.generated.transform
      : null;
  if (quadrupedForwardYaw !== null) {
    const targetForwardYaw =
      { "+z": 0, "-z": Math.PI, "+x": Math.PI / 2, "-x": -Math.PI / 2 }[
        slot.forward || "+z"
      ] || 0;
    holder.rotation.set(0, quadrupedForwardYaw + targetForwardYaw, 0);
  } else {
    holder.rotation.set(
      oriented && oriented.rotationX ? oriented.rotationX : 0,
      oriented && oriented.rotationY ? oriented.rotationY : 0,
      0,
    );
  }
  holder.add(inner);
  const outer = wrapForBusiness(holder);
  outer.userData.factoryResource = rig.resource;
  outer.userData.factorySha256 = rig.sha256;
  if (clothProfile) outer.userData.hmClothProfile = clothProfile;
  createdCharacterNormalizations.set(outer, normalization);
  // 原点：抬升量已经把最低点抬到 holder 的 y=0，也就是 bottom-center 的语义。
  // 另外两档在它之上做一次纯位移——这里不需要量任何东西，声明高度已经给了。
  //
  // ★ 交给动画运行时当基准，不在这里写 position ★ 每次切 clip 都要重写 holder.position.y
  // （抬升量随 clip 变），在这里先写一次会被第一次切 clip 抹掉。
  const baseY =
    slot.origin === "center"
      ? -slot.bounds.height / 2
      : slot.origin === "top-center"
        ? -slot.bounds.height
        : 0;
  try {
    module.registerAnimated(outer, holder, inner, clips, {
      slotId: id,
      resource: rig.resource,
      height: slot.bounds.height,
      scale: scale,
      baseY: baseY,
      groundLifts: rig.groundLifts || {},
      faithfulClips: faithfulClips,
      clothModuleUrl: new URL("runtime/character-cloth.js", projectRoot).href,
      clothConfig: clothProfile,
    });
  } catch (error) {
    releaseAssetInstance(outer);
    throw error;
  }
  return outer;
}

/**
 * 植被线：读规格文件 → 交给平台的植被构建器。
 *
 * ★ 惰性 import ★ 顶部静态 import 会让 `runtime/asset-foliage.js` 缺失时**整个运行时**挂掉
 * （每个槽位都失败），而它缺失时只该影响植被槽位。历史 run 的工作区里没有这个文件，
 * 而工作区是 seed 回来的。
 *
 * ★ 规格是数据 ★ 卡片参数、树干段列表、实测比例都在生产期算好落盘，这里一个几何决策都不做。
 * 所以「换上一株真植物」= 写字节 + 改清单，零 LLM 回合，与 GLB 那条线同一个接缝。
 */
/** 缓存植被规格、贴图和几何，各实例克隆复用。
 * 缓存键包含规格哈希与 seed，确保重新生产后不会复用旧内容。 */
function prepareFoliageResources(asset) {
  const key = asset.spec + "@" + (asset.sha256 || "");
  if (!loadedFoliageResources.has(key)) {
    loadedFoliageResources.set(
      key,
      (async () => {
        const projectRoot = new URL("../", ASSET_RUNTIME_URL);
        const specUrl = new URL(asset.spec, projectRoot);
        const [spec, module] = await Promise.all([
          fetch(specUrl).then(async (response) => {
            if (!response.ok)
              throw new Error(
                "植被规格加载失败：" + response.status + " " + specUrl.href,
              );
            return response.json();
          }),
          import(new URL("runtime/asset-foliage.js", projectRoot).href),
        ]);
        if (
          typeof module.buildFoliage !== "function" ||
          typeof module.cloneFoliage !== "function"
        ) {
          throw new Error("植被运行时缺少资源加载或构建导出");
        }
        // Older retained projects can still construct plants without the optional warmup helper.
        if (typeof module.preloadFoliage === "function")
          await module.preloadFoliage({ spec: spec, baseUrl: projectRoot });
        return { spec: spec, module: module, projectRoot: projectRoot };
      })(),
    );
  }
  return loadedFoliageResources.get(key);
}

function hasFoliageLod(spec) {
  const lt = spec && spec.lodTriangles;
  return Boolean(
    spec &&
      spec.mode === "javascript" &&
      spec.customModule &&
      lt &&
      Number.isFinite(lt.lod0) &&
      Number.isFinite(lt.lod1) &&
      Number.isFinite(lt.lod2) &&
      lt.lod0 > lt.lod1 &&
      lt.lod1 > lt.lod2 &&
      lt.lod2 > 0,
  );
}

function loadFoliage(slot, seed) {
  const asset = slot.foliageAsset;
  const activeRenderer = getActiveRenderer();
  // ★ 键必须带 seed 与 renderer 身份 ★ 换株换几何；同时避免同页重建 WebGLRenderer 时复用已销毁上下文的离屏纹理。
  const key =
    asset.spec +
    "@" +
    (asset.sha256 || "") +
    "#" +
    (seed === undefined ? "-" : seed) +
    "|r=" +
    rendererCacheKey(activeRenderer);
  if (!loadedFoliage.has(key)) {
    loadedFoliage.set(
      key,
      (async () => {
        // ★ 基准是**项目根**，不是规格文件 ★ 规格里的 texture / bark 与 manifest 里其它路径同一口径
        // （generated.resource、material.base、procedural.module 都是项目根相对）。
        // 拿规格文件的 URL 当基准会把它所在目录再拼一遍——实测变成
        // assets/foliage/assets/foliage/x-texture.webp，一次 run 里 56 个 404，
        // 每一株植物都因为贴图加载失败退回白盒，而画面上只看得出「没换上」。
        // （本文件是 TS 模板字符串，注释里不许出现反引号。）
        const { spec, module, projectRoot } =
          await prepareFoliageResources(asset);
        // 门面要转发改色，所以得留住模块句柄（同 animationRuntime 的理由：那几个是**业务要调的
        // API**，而它们住在一个惰性 import 的模块里，不缓存的话 assets 上就没有东西可转发）。
        foliageRuntime = module;
        module.setWind(windOptions);
        if (sceneRef) module.installFoliageWind(sceneRef);
        // seed 覆盖规格里那个确定值：换株靠它。不给就用规格自带的（同一槽位每次都是同一株）。
        const seeded =
          seed === undefined ? spec : Object.assign({}, spec, { seed: seed });
        if (hasFoliageLod(seeded)) {
          const [lod0, lod1] = await Promise.all(
            [0, 1].map(async (lod) =>
              assertObject3D(
                await module.buildFoliage({
                  spec: Object.assign({}, seeded, { lod }),
                  baseUrl: projectRoot,
                }),
                "foliage asset LOD_" + lod,
              ),
            ),
          );
          let lod2 = null;
          let lod2Baked = false;
          const bakeRenderer = getActiveRenderer();
          const bakeScopeKey =
            asset.spec +
            "@" +
            (asset.sha256 || "") +
            "|r=" +
            rendererCacheKey(bakeRenderer);
          const priorBakes = foliageImpostorBakeCounts.get(bakeScopeKey) || 0;
          if (
            bakeRenderer &&
            priorBakes < MAX_FOLIAGE_IMPOSTOR_BAKES_PER_ASSET &&
            seeded.representation !== "solid_geometry" &&
            typeof module.buildFoliageImpostorLod === "function"
          ) {
            try {
              const atlasSize = LOD_RENDER_TIER === "mobile" ? 256 : 512;
              lod2 = module.buildFoliageImpostorLod(
                bakeRenderer,
                lod0,
                seeded,
                { atlasSize },
              );
              lod2Baked = Boolean(lod2 && lod2.isObject3D);
              if (lod2Baked) {
                foliageImpostorBakeCounts.set(bakeScopeKey, priorBakes + 1);
              }
            } catch {
              lod2 = null;
              lod2Baked = false;
            }
          }
          if (!lod2) {
            lod2 = assertObject3D(
              await module.buildFoliage({
                spec: Object.assign({}, seeded, { lod: 2 }),
                baseUrl: projectRoot,
              }),
              "foliage asset LOD_2",
            );
          }
          const tiers = [lod0, lod1, lod2];
          // 统一按 LOD0 的原点对齐偏移平移 LOD1/LOD2，保证切档零位移跳变。
          alignOrigin(tiers[0], slot.origin);
          const alignedOffset = tiers[0].position.clone();
          let lod2Tris = seeded.lodTriangles.lod2;
          if (lod2Baked) {
            let bakedTris = 0;
            lod2.traverse((node) => {
              if (!node.isMesh || !node.geometry) return;
              const idxAttr = node.geometry.getIndex();
              const posAttr = node.geometry.getAttribute("position");
              bakedTris += Math.floor(
                (idxAttr ? idxAttr.count : posAttr ? posAttr.count : 0) / 3,
              );
            });
            if (bakedTris > 0) lod2Tris = bakedTris;
          }
          const tierTris = [
            seeded.lodTriangles.lod0,
            seeded.lodTriangles.lod1,
            lod2Tris,
          ];
          for (let i = 0; i < tiers.length; i += 1) {
            if (i > 0) {
              tiers[i].position.copy(alignedOffset);
              tiers[i].updateMatrixWorld(true);
            }
            tiers[i].userData.hmLodLevel = i;
            tiers[i].userData.hmLod = {
              level: i,
              triangles: tierTris[i],
              ...(i === 2 && lod2Baked ? { mode: "impostor" } : {}),
            };
          }
          return { tiers, clone: module.cloneFoliage };
        }
        const inner = assertObject3D(
          await module.buildFoliage({ spec: seeded, baseUrl: projectRoot }),
          "foliage asset",
        );
        // 对齐只做一次：同一个 seed 下所有实例的几何完全相同，克隆会把 position 一起带走。
        // （不同 seed 各自一份缓存，各自对齐一次。）
        alignOrigin(inner, slot.origin);
        return { inner: inner, clone: module.cloneFoliage };
      })(),
    );
  }
  return loadedFoliage.get(key);
}

async function createFoliage(slot, seed) {
  const asset = slot.foliageAsset;
  if (!asset || asset.status !== "ready" || !asset.spec) return null;
  const loaded = await loadFoliage(slot, seed);
  if (Array.isArray(loaded.tiers) && loaded.tiers.length > 1) {
    const inner = new THREE.Group();
    inner.name = "hm_lod_inner";
    const clonedTiers = [];
    for (let i = 0; i < loaded.tiers.length; i += 1) {
      const tier = assertObject3D(
        loaded.clone(loaded.tiers[i]),
        "foliage asset LOD_" + i,
      );
      tier.userData.hmLodLevel = i;
      if (loaded.tiers[i].userData && loaded.tiers[i].userData.hmLod) {
        tier.userData.hmLod = loaded.tiers[i].userData.hmLod;
      }
      tier.visible = i === 0;
      inner.add(tier);
      clonedTiers.push(tier);
    }
    const outer = wrapForBusiness(inner);
    registerLodInstance(outer, inner, clonedTiers, { isFoliage: true });
    return outer;
  }
  // 克隆归植被模块：customDepthMaterial 是它挂上去的，clone() 不带这个属性，
  // 丢了它阴影就变成实心矩形（而画面其余部分完全正常）。
  return wrapForBusiness(
    assertObject3D(loaded.clone(loaded.inner), "foliage asset"),
  );
}

function assertProceduralModulePath(id, modulePath) {
  const segments = typeof modulePath === "string" ? modulePath.split("/") : [];
  if (
    segments.length !== 4 ||
    segments[0] !== "assets" ||
    segments[1] !== "procedural" ||
    segments[2] !== id ||
    !/^[a-f0-9]{64}[.]js$/.test(segments[3])
  ) {
    throw new Error("Invalid procedural delivery path");
  }
}

function assertProceduralAlbedoPath(id, path) {
  if (
    typeof path !== "string" ||
    !path.startsWith("assets/procedural/" + id + "/") ||
    !/^albedo-[a-f0-9]{64}[.](png|jpg|webp)$/.test(path.split("/").at(-1))
  ) {
    throw new Error("Invalid albedo path");
  }
}

function loadProceduralAlbedo(path) {
  const href = new URL("../" + path, ASSET_RUNTIME_URL).href;
  let pending = loadedProceduralAlbedo.get(href);
  if (!pending) {
    pending = new THREE.TextureLoader()
      .loadAsync(href)
      .then((tex) => {
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
        return tex;
      })
      .catch((error) => {
        loadedProceduralAlbedo.delete(href);
        throw error;
      });
    loadedProceduralAlbedo.set(href, pending);
  }
  return pending;
}

let proceduralGeoPromise = null;
async function loadProceduralGeo() {
  if (!proceduralGeoPromise) {
    proceduralGeoPromise = import("./geo-core.js")
      .then((mod) => mod.createGeo(THREE))
      .catch((error) => {
        proceduralGeoPromise = null;
        throw error;
      });
  }
  return proceduralGeoPromise;
}

async function createFactoryProcedural(id, slot, options) {
  const { spec, delivery } = slot.procedural;
  if (!spec || delivery?.status !== "ready") return null;
  assertProceduralModulePath(id, delivery.module);
  const module = await import(
    new URL("../" + delivery.module, ASSET_RUNTIME_URL).href
  );
  const clampValue = (values, name, range) => {
    const value =
      values && Object.hasOwn(values, name) ? values[name] : undefined;
    return Number.isFinite(value)
      ? Math.min(range.max, Math.max(range.min, value))
      : range.default;
  };
  const dimensions = Object.fromEntries(
    Object.entries(spec.dimensions).map(([name, range]) => [
      name,
      clampValue(options.dimensions, name, range),
    ]),
  );
  const params = Object.fromEntries(
    (spec.params || []).map((range) => [
      range.name,
      clampValue(options.params, range.name, range),
    ]),
  );
  const textures = Object.create(null);
  let inner;
  try {
    for (const { name, path } of delivery.albedo || []) {
      assertProceduralAlbedoPath(id, path);
      const base = await loadProceduralAlbedo(path);
      const tex = base.clone();
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
      tex.needsUpdate = true;
      textures[name] = tex;
    }
    const geo = await loadProceduralGeo();
    inner = assertObject3D(
      module.create({ THREE, geo, spec, dimensions, params, textures }),
      "procedural model",
    );
  } catch (error) {
    for (const texture of Object.values(textures)) texture.dispose();
    throw error;
  }
  ownResources(inner, Object.values(textures));
  const outer = wrapForBusiness(inner);
  let released = false;
  const lease = {
    dispose() {
      if (released) return;
      released = true;
      inner.userData.dispose();
    },
  };
  if (typeof inner.userData.dispose === "function")
    ownResources(inner, [lease]);
  else ownResources(inner, objectResources(inner));
  try {
    if (spec.animated && typeof inner.userData.update !== "function")
      throw new Error("Animated model has no update(t, dt)");
    alignOrigin(inner, slot.origin);
  } catch (error) {
    releaseAssetInstance(inner);
    throw error;
  }
  outer.userData.update = (t, dt) => {
    if (!released && typeof inner.userData.update === "function")
      inner.userData.update(t, dt);
  };
  /**
   * ★ 业务改参数改的就是这一个对象 ★
   *
   * 模块在 `create({params})` 时拿到它，并且每帧从它身上读当前值（契约见
   * `procedural-model-agent` 的 systemPrompt）。这里必须把**同一个引用**挂到外层，不能让业务
   * 自己在 `userData` 上现造一个 `{}`——那样模块读到的是创建时的初值，参数静默失效。
   *
   * 实测事故：`rover` 的 `steer` 声明了 ±0.6、工厂也实现了前轮偏转、业务每帧写入
   * `car.userData.params.steer`，但那是另一个对象，前轮全程不动，而所有终态都是成功的。
   * 这类「完整但单项失效」的缺陷没有任何错误可读，只能在结构上堵死。
   *
   * 只挂 params 不挂 dimensions：尺寸决定几何，create 之后不可变；改尺寸要重建实例。
   */
  outer.userData.params = params;
  /** 声明里的数值参数范围；业务据此 clamp，也是「这个资产能被怎么调」的唯一权威描述。 */
  outer.userData.paramRanges = Object.fromEntries(
    (spec.params || []).map((range) => [
      range.name,
      { min: range.min, max: range.max, default: range.default },
    ]),
  );
  outer.userData.dispose = () => {
    try {
      releaseAssetInstance(outer);
    } finally {
      released = true;
    }
  };
  return outer;
}

async function createProcedural(slot) {
  const url = new URL("../" + slot.procedural.module, ASSET_RUNTIME_URL);
  const module = await import(url.href);
  if (typeof module.createAsset !== "function")
    throw new Error("程序化模块缺少 createAsset 导出");
  const inner = assertObject3D(
    await module.createAsset({ THREE: THREE, slot: slot }),
    "procedural asset",
  );
  // Derived whiteboxes explicitly own their geometry/materials. Older/custom
  // modules may share caches, so absence of the declaration keeps module ownership.
  if (module.resourceOwnership === "instance")
    ownResources(inner, objectResources(inner));
  try {
    alignOrigin(inner, slot.origin);
  } catch (error) {
    releaseAssetInstance(inner);
    throw error;
  }
  return wrapForBusiness(inner);
}

/**
 * 记一次「业务要了一个声明里没有的资产名」。
 *
 * 计数而不是只记一个布尔：要 1 次是笔误，要 60 次是散布循环里的每一株，两者对读的人
 * 是不同的信息量。名字原样留下——判定侧要把它写进 finding 让 Author 一眼看出改哪。
 */
function recordUnknownSlot(name) {
  unknownSlots[name] = (unknownSlots[name] || 0) + 1;
}

function recordDiagnostic(id, slot, layer, object, errors) {
  object.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(object);
  const size = box.isEmpty()
    ? [0, 0, 0]
    : box.getSize(new THREE.Vector3()).toArray();
  const materials = new Set();
  let meshCount = 0;
  let geometryValid = true;
  object.traverse((child) => {
    if (!child.isMesh) return;
    meshCount += 1;
    const list = Array.isArray(child.material)
      ? child.material
      : [child.material];
    for (const material of list) if (material) materials.add(material.uuid);
    const positions =
      child.geometry && child.geometry.getAttribute
        ? child.geometry.getAttribute("position")
        : null;
    if (!positions || positions.count === 0) geometryValid = false;
    if (positions) {
      for (let index = 0; index < positions.array.length; index += 1) {
        if (!Number.isFinite(positions.array[index])) geometryValid = false;
      }
    }
  });
  const center = box.isEmpty()
    ? new THREE.Vector3()
    : box.getCenter(new THREE.Vector3());
  const anchorY =
    slot.origin === "bottom-center"
      ? box.min.y
      : slot.origin === "top-center"
        ? box.max.y
        : center.y;
  const declared = slot.bounds || { width: 0, height: 0, depth: 0 };
  diagnostics[id] = {
    slotId: id,
    // 槽位类别一起交出去：判定侧要靠它区分「回落」与「本来就该是这一层」——
    // surface 槽位永远没有 GLB，贴图是**贴在程序化网格上**的，所以它的成功层就是 procedural。
    kind: slot.kind,
    // 声明了动作吗。判定侧靠它把「本来就是静态模型」与「要过动作但没动起来」分开：
    // 后者落在 generated 层意味着绑骨产物在浏览器里用不上，而清单显示 ready。
    wantsAnimation: Boolean(
      slot.rig &&
        Array.isArray(slot.rig.animations) &&
        slot.rig.animations.length > 0,
    ),
    // 贴合方式。判定侧要靠它决定「查主导轴还是查三轴」——归一化与验收是同一个契约的两侧，
    // 等比档只承诺吃紧的那根水平轴贴合，axes 档承诺三轴都贴合。判据跟不上就会出现一整档
    // 恒真的假告警（那次分叉）。缺省即 uniform。
    fitMode: slot.fitMode || "uniform",
    layer: layer,
    errors: errors.slice(),
    bounds: size,
    meshCount: meshCount,
    materialCount: materials.size,
    geometryValid: geometryValid,
    originError: Math.abs(anchorY),
    // 声明值随实测值一起带出：originError / bounds 都是世界单位绝对值，0.05 对一个 0.2m
    // 的道具是致命偏差、对 20m 的建筑是噪声。判定阈值必须是相对量，服务端拿不到 manifest，
    // 只能由这里把声明侧一并交出去。
    declaredBounds: [declared.width, declared.height, declared.depth],
    forward: slot.forward,
  };
}

/** 登记一个已交付的外层根，并留一个弱锚点供场景遍历用。 */
function registerRoot(object, slotId) {
  registeredRoots.add(object);
  if (slotId) rootSlotIds.set(object, slotId);
  anchorRefs.push(new WeakRef(object));
  if (anchorRefs.length > MAX_ANCHOR_REFS) anchorRefs.shift();
}

/** 从任一存活锚点向上走到场景图根（Scene 或最顶层 Object3D）。全部锚点都没了返回 null。 */
function findSceneRoot() {
  for (let index = anchorRefs.length - 1; index >= 0; index -= 1) {
    const anchor = anchorRefs[index].deref();
    // 已被业务从场景移除的实例走上去到不了场景根，换下一个锚点。
    if (!anchor || !anchor.parent) continue;
    let node = anchor;
    while (node.parent) node = node.parent;
    if (node.isScene === true || node !== anchor) return node;
  }
  return null;
}

/** 汇总当前场景根下所有活跃 LOD 实例（单实例 + createInstanced），按静态模型与植被分组。 */
function collectLodSummary(root) {
  if (!root) return null;
  const createBucket = () => ({
    total: 0,
    byLevel: [],
    shadowOff: 0,
    culled: 0,
    instancedBatches: 0,
  });
  const model = createBucket();
  const foliage = createBucket();
  const ensureLevels = (arr, len) => {
    while (arr.length < len) arr.push(0);
  };
  for (let i = lodRegistry.length - 1; i >= 0; i -= 1) {
    const entry = lodRegistry[i].deref();
    if (!entry || !entry.outer) {
      lodRegistry.splice(i, 1);
      continue;
    }
    if (!entry.outer.visible || !entry.outer.parent) continue;
    if (findRootSceneOf(entry.outer) !== root) continue;
    const bucket = entry.isFoliage ? foliage : model;
    const lvl = Math.max(0, entry.activeLevel | 0);
    ensureLevels(bucket.byLevel, Math.max(entry.tiers.length, lvl + 1));
    bucket.total += 1;
    bucket.byLevel[lvl] += 1;
    if (!entry.castingShadow) bucket.shadowOff += 1;
  }
  for (let i = instancedLodRegistry.length - 1; i >= 0; i -= 1) {
    const instEntry = instancedLodRegistry[i].deref();
    if (!instEntry || !instEntry.container) {
      instancedLodRegistry.splice(i, 1);
      continue;
    }
    if (!instEntry.container.visible || !instEntry.container.parent) continue;
    if (findRootSceneOf(instEntry.container) !== root) continue;
    const st = instEntry.state;
    if (!st || (st.levels | 0) <= 1) continue;
    const bucket = instEntry.isFoliage ? foliage : model;
    const total = Math.max(0, st.totalInstances | 0);
    const visible = Math.max(0, Math.min(total, st.visibleInstances | 0));
    const counts = Array.isArray(st.countsPerLevel) ? st.countsPerLevel : [];
    ensureLevels(bucket.byLevel, Math.max(st.levels | 0, counts.length));
    bucket.total += total;
    bucket.instancedBatches += 1;
    for (let lvl = 0; lvl < counts.length; lvl += 1) {
      bucket.byLevel[lvl] += Math.max(0, counts[lvl] | 0);
    }
    bucket.culled += Math.max(0, total - visible);
    bucket.shadowOff += Math.max(
      0,
      visible - Math.max(0, st.castingShadowCount | 0),
    );
  }
  if (model.total === 0 && foliage.total === 0) return null;
  return { model, foliage };
}

/** 一次遍历统计 mesh、投影灯和三角形归属。场景总量不代表每帧提交量；
 * 每帧提交量由 WebGL 性能探针统计，包含实际绘制与额外 pass。 */
function scanScene() {
  const root = findSceneRoot();
  return scanAssetScene({
    root,
    manifest,
    registeredRoots,
    rootSlotIds,
    consumedSurfaceIds,
    maxOwners: MAX_TRIANGLE_OWNERS,
    lod: collectLodSummary(root),
  });
}

/** 保存场景根供诊断遍历，由 setupLighting / syncSceneLights 登记。
 * 缺少场景引用表示无法测量，不代表场景开销为零。 */
let sceneRef = null;
/** 保存 WebGLRenderer 引用，用于植被 LOD2 离线烘焙交叉面片。 */
let rendererRef = null;
const rendererCacheIds = new WeakMap();
let nextRendererCacheId = 1;
function rendererCacheKey(renderer) {
  if (!renderer || typeof renderer !== "object") return "0";
  let rid = rendererCacheIds.get(renderer);
  if (!rid) {
    rid = nextRendererCacheId++;
    rendererCacheIds.set(renderer, rid);
  }
  return String(rid);
}
function rememberRenderer(renderer) {
  if (renderer && typeof renderer.render === "function") {
    rendererRef = renderer;
  }
}
function getActiveRenderer() {
  if (rendererRef && typeof rendererRef.render === "function") {
    return rendererRef;
  }
  const shared =
    typeof globalThis !== "undefined" ? globalThis.__HM_RENDERER__ : null;
  return shared && typeof shared.render === "function" ? shared : null;
}
/**
 * attachTo 因为找不到支撑面而移除掉的对象名（去重、按发生顺序）。
 *
 * 只留 12 个：这是给人看的名单，不是全量日志；真要全量，行为本身在画面上就看得见。
 */
const attachRemoved = [];
function noteAttachRemoved(object) {
  const name =
    (object && (object.name || (object.parent && object.parent.name))) ||
    "(未命名)";
  if (attachRemoved.indexOf(name) < 0 && attachRemoved.length < 12) {
    attachRemoved.push(name);
  }
}
function rememberScene(scene) {
  if (scene && scene.isObject3D) {
    sceneRef = scene;
    factoryFact.attachScene?.(scene);
    if (scene.isScene) installSceneLodHook(scene);
  }
  if (foliageRuntime) foliageRuntime.installFoliageWind(scene);
}

// Capture checkpoint only. Do not fetch images, force draws, or walk the DOM in the game loop.
function collectDomUsage() {
  const urls = new Map();
  for (const [id, slot] of Object.entries(manifest?.slots || {})) {
    if (slot.kind !== "surface") continue;
    for (const layer of ["base", "blend"]) {
      const path = slot.material?.[layer];
      if (path)
        urls.set(new URL("../" + path, ASSET_RUNTIME_URL).href, {
          id,
          layer,
          path,
        });
    }
  }
  if (!urls.size) return;
  const loaded = new Set();
  for (const entry of performance.getEntriesByType("resource")) {
    if (
      urls.has(entry.name) &&
      entry.responseStatus >= 200 &&
      entry.responseStatus < 400
    )
      loaded.add(entry.name);
  }
  const deadline = performance.now() + 8;
  const walker = document.createTreeWalker(
    document.body,
    NodeFilter.SHOW_ELEMENT,
  );
  for (let i = 0; i < 512 && performance.now() < deadline; i++) {
    const el = walker.nextNode();
    if (!el) break;
    const img =
      el.tagName === "IMG" && el.complete && el.naturalWidth > 0
        ? urls.get(el.currentSrc || el.src)
        : null;
    if (
      el.checkVisibility &&
      !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })
    )
      continue;
    const style = getComputedStyle(el);
    if (style.visibility !== "visible" || Number(style.opacity) === 0) continue;
    if (!img && style.backgroundImage === "none") continue;
    const rect = el.getBoundingClientRect();
    if (
      !(
        rect.width > 0 &&
        rect.height > 0 &&
        rect.right > 0 &&
        rect.bottom > 0 &&
        rect.left < innerWidth &&
        rect.top < innerHeight
      )
    )
      continue;
    // DOM evidence is viewport intersection, not proof of pixel visibility through overlays.
    if (img) markFactorySurfaceUsed(img.id, img.layer, img.path);
    for (const match of style.backgroundImage.matchAll(/url\("([^"\n]+)"\)/g)) {
      const url = match[1];
      const slot = urls.get(url);
      if (
        slot &&
        (loaded.has(url) || surfaceLoads[slot.id + "/" + slot.layer]?.loaded)
      )
        markFactorySurfaceUsed(slot.id, slot.layer, slot.path);
    }
  }
}
if (typeof window !== "undefined") {
  window.__HM_SCENE__ = () => sceneRef;
  window.__HM_COLLECT_DOM_USAGE__ = collectDomUsage;
  window.__HM_GET_WIND__ = () => assets.getWind();
}

export const assets = {
  /** 预加载清单中已经就绪的 GLB、表面贴图和植被资源，减少逐个创建时的等待；不会等待后台资产生产。
   * 单件下载失败不阻断其余资产，返回 { total, failed }。
   * 植被按 create 时选择的 seed 构建，不在此处预建。 */
  async preload(options = {}) {
    await this.init();
    const slots = manifest && manifest.slots ? manifest.slots : {};
    const selected = Array.isArray(options.slotIds)
      ? new Set(options.slotIds)
      : null;
    const jobs = [];
    const seen = new Set();
    const enqueueGlb = (resource, sha256) => {
      const key = resource + "@" + (sha256 || "");
      if (seen.has(key)) return;
      seen.add(key);
      jobs.push(() => loadGlb(resource, sha256));
    };
    const glb = (slot, generated) => {
      if (
        canDeliverGenerated(slot, generated) &&
        generated &&
        generated.status === "ready" &&
        generated.resource
      ) {
        enqueueGlb(generated.resource, generated.sha256);
      }
    };
    for (const id of Object.keys(slots)) {
      if (selected && !selected.has(id)) continue;
      const slot = slots[id];
      // 动画 GLB 已包含网格和贴图；静态主模型只在创建动画失败时按需加载。
      if (slot.rig && slot.rig.status === "ready" && slot.rig.resource) {
        enqueueGlb(slot.rig.resource, slot.rig.sha256);
      } else {
        glb(slot, slot.generated);
      }
      for (const variant of slot.variants || []) glb(slot, variant.generated);
      for (const part of slot.parts || []) glb(slot, part.generated);
      if (
        slot.foliageAsset &&
        slot.foliageAsset.status === "ready" &&
        slot.foliageAsset.spec
      ) {
        const key =
          "foliage:" +
          slot.foliageAsset.spec +
          "@" +
          (slot.foliageAsset.sha256 || "");
        if (!seen.has(key)) {
          seen.add(key);
          jobs.push(() => prepareFoliageResources(slot.foliageAsset));
        }
      }
      if (
        slot.procedural &&
        slot.procedural.spec &&
        slot.procedural.delivery &&
        slot.procedural.delivery.status === "ready"
      ) {
        const delivery = slot.procedural.delivery;
        const modKey = "procedural-module:" + delivery.module;
        if (!seen.has(modKey)) {
          seen.add(modKey);
          jobs.push(async () => {
            assertProceduralModulePath(id, delivery.module);
            await import(
              new URL("../" + delivery.module, ASSET_RUNTIME_URL).href
            );
          });
        }
        for (const item of delivery.albedo || []) {
          const texKey = "procedural-albedo:" + item.path;
          if (!seen.has(texKey)) {
            seen.add(texKey);
            jobs.push(async () => {
              assertProceduralAlbedoPath(id, item.path);
              await loadProceduralAlbedo(item.path);
            });
          }
        }
      }
      // 表面贴图：TextureLoader.load 立刻返回一个还没有 image 的 Texture，所以要等**解码**完，
      // 否则第一帧采样出来是黑的。这里借 surfaceTexture 的缓存，之后 textureOf 也一并是热的。
      for (const layer of ["base", "blend"]) {
        if (!(slot.material && slot.material[layer])) continue;
        // Defer the actual load until a worker is available, not just the wait for decoding.
        jobs.push(
          () =>
            new Promise((resolve, reject) => {
              const texture = surfaceTexture(slot, id, layer);
              if (!texture) {
                resolve();
                return;
              }
              if (texture.image && texture.image.width > 0) {
                resolve();
                return;
              }
              let left = 600;
              const tick = () => {
                const state = surfaceLoads[id + "/" + layer];
                if (state && state.error) {
                  reject(new Error(state.error));
                  return;
                }
                if (texture.image && texture.image.width > 0) {
                  resolve();
                  return;
                }
                if (left-- <= 0) {
                  surfaceLoads[id + "/" + layer] = {
                    loaded: false,
                    error: "texture_load_timeout",
                  };
                  reject(new Error("texture_load_timeout"));
                  return;
                }
                setTimeout(tick, 25);
              };
              tick();
            }),
        );
      }
    }
    const pbrAtlas = manifest && manifest.surfacePbr;
    if (
      pbrAtlas &&
      pbrAtlas.normalAtlas &&
      pbrAtlas.ormAtlas &&
      pbrAtlas.slots &&
      Object.keys(pbrAtlas.slots).some((id) => !selected || selected.has(id))
    ) {
      for (const atlasPath of [pbrAtlas.normalAtlas, pbrAtlas.ormAtlas]) {
        jobs.push(
          () =>
            new Promise((resolve, reject) => {
              const texture = loadPbrAtlasTexture(atlasPath);
              if (!texture) {
                resolve();
                return;
              }
              if (texture.image && texture.image.width > 0) {
                resolve();
                return;
              }
              let left = 600;
              const tick = () => {
                const state = pbrAtlasLoads[atlasPath];
                if (state && state.error) {
                  reject(new Error(state.error));
                  return;
                }
                if (texture.image && texture.image.width > 0) {
                  resolve();
                  return;
                }
                if (left-- <= 0) {
                  pbrAtlasLoads[atlasPath] = {
                    loaded: false,
                    error: "pbr_atlas_load_timeout",
                  };
                  reject(new Error("pbr_atlas_load_timeout"));
                  return;
                }
                setTimeout(tick, 25);
              };
              tick();
            }),
        );
      }
    }
    let failed = 0,
      completed = 0,
      next = 0;
    const report = () => {
      try {
        Promise.resolve(
          options.onProgress?.({ total: jobs.length, completed, failed }),
        ).catch(() => {});
      } catch {}
    };
    report();
    const concurrency = Math.max(
      1,
      Math.min(16, Math.floor(Number(options.concurrency) || 16)),
    );
    await Promise.all(
      Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
        while (next < jobs.length) {
          const job = jobs[next++];
          try {
            await job();
          } catch {
            failed += 1;
          }
          completed += 1;
          report();
        }
      }),
    );
    markAssetActivity();
    return { total: jobs.length, failed: failed };
  },
  async init() {
    if (manifest) return;
    // 就绪信号要在 fetch 之前就挂出来：宿主 bridge 与取证端把「信号不存在」当成本页没有
    // 资产链路直接放行，晚到清单加载完才挂，游戏先画的那几帧就会被当成就绪。
    // 游戏在调用 init 之前就画帧的那段空档仍然看不到资产链路，这里管不到。
    exposeAssetReadySignal();
    if (!manifestLoad) {
      manifestFailed = false;
      manifestLoad = (async () => {
        try {
          const response = await fetch(
            new URL("../asset-manifest.json", ASSET_RUNTIME_URL),
          );
          if (!response.ok)
            throw new Error("asset-manifest.json 加载失败：" + response.status);
          manifest = await response.json();
        } catch (error) {
          // 失败也算落定：否则就绪判据永远等一个不会来的清单。清空句柄让下一次 init 重试。
          manifestFailed = true;
          manifestLoad = null;
          throw error;
        } finally {
          markAssetActivity();
        }
      })();
    }
    await manifestLoad;
    try {
      Object.defineProperty(window, "__HM_ASSET_DIAGNOSTICS__", {
        configurable: false,
        enumerable: true,
        get: () => {
          const assetUsage = {};
          for (const [id, slot] of Object.entries(
            (manifest && manifest.slots) || {},
          )) {
            assetUsage[id] =
              (slot.kind === "surface"
                ? consumedSurfaceIds
                : requestedAssetIds)[id] === true;
          }
          // 旧工程或尚未加载 effects.js 时没有探针：未知不能当成从未取用。
          let effectUsage = null;
          try {
            const observed = window.__HM_EFFECT_USAGE__;
            if (
              observed &&
              typeof observed === "object" &&
              !Array.isArray(observed)
            ) {
              const entries = Object.entries(observed);
              if (entries.every((entry) => typeof entry[1] === "boolean"))
                effectUsage = Object.freeze(Object.fromEntries(entries));
            }
          } catch {}
          const slots = {};
          for (const id of Object.keys(diagnostics))
            slots[id] = Object.freeze({ ...diagnostics[id] });
          // 场景统计每次读取时现算：mesh 和灯都是业务会增删的，快照时刻的事实才有意义。
          // mesh 归属、投影灯、三角形归属三样共用同一次遍历（见 scanScene）。
          const scanned = scanScene();
          const surfaces = {};
          for (const id of Object.keys((manifest && manifest.slots) || {})) {
            const slot = manifest.slots[id];
            if (slot.kind !== "surface") continue;
            const base = surfaceLoads[id + "/base"];
            const blend = surfaceLoads[id + "/blend"];
            surfaces[id] = {
              consumed: consumedSurfaceIds[id] === true,
              loaded:
                !!base &&
                base.loaded === true &&
                (!slot.material.blend || (!!blend && blend.loaded === true)),
              ...((base && base.error) || (blend && blend.error)
                ? { error: "texture_load_failed" }
                : {}),
            };
          }
          const attachments = {};
          for (const id of Object.keys((manifest && manifest.slots) || {})) {
            const slot = manifest.slots[id];
            const list = slot && slot.rig && slot.rig.attachments;
            if (!Array.isArray(list) || !list.length) continue;
            for (const binding of list) {
              if (!binding || typeof binding.contact !== "string") continue;
              const key = id + ":" + binding.contact;
              const load = attachmentLoads[key];
              attachments[key] = Object.freeze({
                characterSlotId: id,
                slotID: binding.slotID,
                contact: binding.contact,
                ...(binding.variantId ? { variantId: binding.variantId } : {}),
                status: binding.status,
                attempted: Boolean(load),
                bound: Boolean(
                  load && load.boundCount > 0 && load.failedCount === 0,
                ),
                ...(load && load.failedCount > 0 && load.error
                  ? { error: load.error }
                  : {}),
              });
            }
          }
          return Object.freeze({
            usage: Object.freeze({
              assets: Object.freeze(assetUsage),
              effects: effectUsage,
            }),
            factory: window.__HM_FACTORY_DIAGNOSTICS__,
            slots: Object.freeze(slots),
            surfaces: Object.freeze(surfaces),
            attachments: Object.freeze(attachments),
            scene: Object.freeze(scanned.scene),
            // 投影灯数：null = 量不到，不是 0。
            shadowLightCount: scanned.shadowLightCount,
            // attachTo 找不到支撑面而被移除的对象名。此前这件事零留痕，画面上表现为
            // 「少了个东西」，而那是最难自查的一类缺陷。
            attachRemoved: Object.freeze(attachRemoved.slice(0, 12)),
            // 创建进度一起交出去：判定侧要靠它区分「业务没用这个槽位」与「我们看得太早」。
            // 业务常把散布写成 fire-and-forget 的异步循环，取证时它可能还在中途。
            creation: {
              started: createsStarted,
              settled: createsSettled,
              pending: createsPending,
              idleMs: Date.now() - lastAssetActivityAt,
            },
            // 「用了没声明」的证据。与 creation 无关：它记的是已经发生过的事实，
            // 所以判定侧不能因为「创建还在飞」而弃权（那条弃权是为「缺席」留的）。
            unknownSlots: Object.freeze({ ...unknownSlots }),
          });
        },
      });
    } catch {}
  },
  getSlot(id) {
    const slot = manifest && manifest.slots ? manifest.slots[id] : null;
    // ★ 抛之前先记下来 ★ 业务常把散布包在 try/catch 里（单个资产失败不该让整片林子消失，
    // 那是个合理的写法），于是这个异常被吞掉、服务端一个字都看不到。实测一局里
    // assets.create("golden_tree") 要的是一个从来没声明过的槽位，60 棵树静默消失，
    // 而清单、记账、诊断、门禁全都显示一切正常。
    if (!slot) {
      recordUnknownSlot(id);
      throw new Error("未知的 asset slot: " + id);
    }
    return slot;
  },
  /**
   * 碰撞盒尺寸——**声明口径**（你给的 collider，没给就等于 bounds）。
   *
   * 想让碰撞贴合画面里那个东西真实的大小，用 actualSize(id)：生成的模型有自己的比例，
   * 等比归一化之下至多一根轴对得上声明值。
   */
  getCollider(id) {
    return this.getSlot(id).collider;
  },
  /**
   * 这个资产在**画面里真实占的米数**，`[宽, 高, 深]`。
   *
   * ★ 和你声明的 bounds 是两个数 ★ 生成的模型比例是它自己的，归一化按水平两轴等比缩放
   * （吃紧的那根正好贴合，另一根落在盒子之内），所以至多一根轴能对上声明值——实测一局
   * 21 个模型的最大偏差中位 47%。**装配部件、贴面片、算碰撞体时按这个来**，声明值只是
   * 世界尺度的基准。
   *
   * 物体水平居中、锚面按 origin 对齐，所以拿到 [w, h, d] 就够算了（贴在背面 z = -d/2、
   * 顶面 y = h）。
   *
   * ★ 永远有值，不用判 null ★ 三种情况下它**就是**声明值，而那不是兜底、是事实：
   * 还没生成完（画面上是占位几何，本来就照声明盒子搭的）、走了程序化或植被线（同理）、
   * 以及角色（声明了动作的槽位按绑定高度等比缩放，而 T-pose 量出来的包围盒是误导——
   * 展着手臂的宽高比不是这个角色在画面里的宽高比）。
   */
  actualSize(id) {
    const slot = this.getSlot(id);
    const bounds = slot.bounds || { width: 0, height: 0, depth: 0 };
    const declared = [bounds.width, bounds.height, bounds.depth];
    if (slot.rig) return declared;
    const shown = slot.generated ? slot.generated.shownSize : null;
    return Array.isArray(shown) && shown.length === 3
      ? shown.slice()
      : declared;
  },
  /**
   * 这个槽位的全部**声明与量测事实**，一次拿全。
   *
   *     { declaredSize, actualSize, forward, origin, collider, animation }
   *
   * ★ 两个尺寸并排给你，因为它们是两个数不是一个数的两种说法 ★
   * - `declaredSize` = 你声明的 `[宽, 高, 深]`，是这一局的**世界尺度基准**：相机距离、移动速度、
   *   关卡布局按它来（那是你自己设计的世界，一棵树 4 米就是 4 米）。
   * - `actualSize` = 它在画面里**真实占的米数**。归一化是等比的，至多一根轴对得上声明值——
   *   **装配部件、贴面片、算碰撞体按这个**。
   * - `forward` = 声明的正面朝向轴，**朝向的唯一真值源**。主体正面几何、前进方向、镜头、
   *   前方目标都从它推导，别在不同模块各写一套。
   * - `animation` = 与 `animationStateOf(id)` 同一个值（none / pending / ready / unavailable）。
   *
   * ⚠️ **它是查表返回，不是常量** —— 真资产换上前后 `actualSize` 会变（换上前它等于声明值，
   * 那时画面上就是白盒、尺寸确实是声明的那个）。所以**不要把结果缓存进模块级变量**，
   * 每次要用的时候现取，否则拿到的是第一帧那一份。
   */
  specOf(id) {
    const slot = this.getSlot(id);
    const bounds = slot.bounds || { width: 0, height: 0, depth: 0 };
    return {
      declaredSize: [bounds.width, bounds.height, bounds.depth],
      actualSize: this.actualSize(id),
      forward: slot.forward,
      origin: slot.origin,
      collider: slot.collider,
      variants: this.variantsOf(id),
      animation: this.animationStateOf(id),
    };
  },
  /**
   * 这个槽位的动作**生产状态**，四态之一：
   * - `"none"`：没声明动作，不涉及。别调 setState。
   * - `"pending"`：声明了，还在生产。**等着就行**——绑骨是分钟级的，做好会自动换上。
   * - `"ready"`：绑上了，可以 setState / playOnce；具体有哪些动作问 clipsOf(obj)。
   * - `"unavailable"`：这个槽位**永远不会有动作**了（网格绑不了骨、或绑骨失败）。要换摆法。
   *
   * ★ 为什么不能用 isAnimated() 一个布尔值代替 ★ 它的 false 同时意味着"还在路上"和
   * "永远不会有"，而这两种情况该做的事正好相反：前者等着，后者换摆法。不区分的话
   * 最典型的浪费是花回合手写一段动画去补一个正在生产的东西。
   *
   * 两个方法问的是不同的事，都要留着：这个问**清单里这个槽位**的生产状态（按 id，页面
   * 一开就能问）；`isAnimated(root)` 问**手上这个实例**此刻有没有挂上 mixer（按对象）。
   * 具体是"绑不了"还是"绑失败"看 getSlot(id).rig.outcome，业务分支用不着分这么细。
   */
  animationStateOf(id) {
    const rig = this.getSlot(id).rig;
    if (!rig) return "none";
    // outcome 缺席 = 这一步还没跑完。清单里先有 rig 块、后有结局，中间那段就是 pending。
    if (!rig.outcome) return "pending";
    return rig.outcome === "rigged" ? "ready" : "unavailable";
  },
  /**
   * 这张贴图一次平铺覆盖多少米（物理尺度）。自己写 ShaderMaterial、按世界米数采样时：
   * UV = 世界米数 / 这个数。
   *
   * ★ 不要手抄一个常数进 shader ★ 声明里改了平铺米数，手抄的那个不会跟着变，
   * 而且画面上看不出来——只会表现为「特征尺度差了一个数量级」。
   * 返回 null = 这个槽位没有 surface 贴图，或 bounds 退化。
   */
  tilingMetersOf(id) {
    return surfaceTilingMeters(this.getSlot(id));
  },
  /**
   * 这张贴图**每米重复几次**——自己写 shader、拿米数坐标采样时要的就是这个数。
   *
   * 三种用法对应**三个不同的数**，混了就是特征尺度差一个数量级：
   * - 自己写 shader 按米数采样 → 这个（`uvPerMeter`），每张图的采样坐标各乘自己那个
   * - `texture.repeat` → `repeatFor(id, 这个面多少米)`
   * - `createBlendSurfaceMaterial` 的 `uvScale` → 它自己按声明算，不用你传
   *
   * 就是 `1 / tilingMetersOf(id)`，单独开出来是因为写 shader 时需要的是这个方向的数，
   * 而每次自己取倒数很容易在某一处忘掉。返回 null = 没有贴图或 bounds 退化。
   */
  uvPerMeter(id) {
    const meters = surfaceTilingMeters(this.getSlot(id));
    return meters > 0 ? 1 / meters : null;
  },
  /**
   * 自己建面片时的 texture.repeat 取值：这个面在世界里多少米，就传多少米。
   *
   *   const r = assets.repeatFor("ground", 40);
   *   if (r !== null) texture.repeat.set(r, r);
   *
   * 返回 null = 没有贴图或 bounds 退化。**这时不要退回 1**：那会让平铺尺度差一个数量级，
   * 远看是一张糊掉的大图。宁可先不铺这张图。
   */
  repeatFor(id, meters) {
    const tiling = surfaceTilingMeters(this.getSlot(id));
    if (!(tiling > 0) || !(meters > 0)) return null;
    return meters / tiling;
  },
  /**
   * 原始通道取图，保留旧代码行为。新代码按用途选 colorTextureOf / dataTextureOf。
   * layer 传 "base"（默认）或 "blend"（旧清单有第二层时可取）。
   *
   * 交出去的是**独立副本**（wrap 已设成 RepeatWrapping、repeat 没动过），随便改 repeat/offset
   * 都不影响平台自己那份。
   *
   * 大片地形可能要走这条路：平台默认那套只喂两张贴图，能表达「两张贴图按 fbm 噪声过渡」；
   * 而按高度分带、按坡度换材质（shader 里有，但需要第三第四张图，见
   * `createBlendSurfaceMaterial` 的说明）、宏观色彩渐变、多层不同平铺密度叠加防重复，
   * 都得自己接线或自己写 shader。
   *
   * 返回 null = 这个槽位没有贴图，或那一层还没生产出来（陆续到位是正常的，不是错误）。
   */
  textureOf(id, layer) {
    noteSurfaceUse(id);
    const slot = this.getSlot(id);
    const name = layer === "blend" ? "blend" : "base";
    const texture = surfaceTexture(slot, id, name);
    try {
      trackFactoryTexture(texture, id, name, slot.material?.[name]);
    } catch {}
    return texture;
  },
  /** 颜色贴图：GPU 将 sRGB 解码到线性空间，shader 不要再手动解码。返回独立副本或 null。 */
  colorTextureOf(id, layer) {
    const texture = this.textureOf(id, layer);
    if (texture) {
      texture.colorSpace = THREE.SRGBColorSpace;
      texture.needsUpdate = true;
    }
    return texture;
  },
  /** 数据贴图：noise/mask/normal/height/roughness 按原始通道采样，不做颜色转换。 */
  dataTextureOf(id, layer) {
    const texture = this.textureOf(id, layer);
    if (texture) {
      texture.colorSpace = THREE.NoColorSpace;
      texture.needsUpdate = true;
    }
    return texture;
  },
  /**
   * 拿这个槽位的贴图建一个**可调的**两层混合材质，返回 lit `ShaderMaterial`
   * （不是 MeshStandardMaterial —— 平台给资产、表面、`applyLitMaterial` 过的自建几何套的是
   * 同一套自写受光材质）。
   *
   * 这是平台自动套在 surface 槽位上的那套混合的**同一个实现**，只是参数交到你手上——
   * 平台那次调用一个参数都没传（默认值只是能跑，不是给这局场景调好的）。
   *
   *   const mat = assets.createBlendSurfaceMaterial("ground", {
   *     blendSlotId: "dirt",   // 另一张独立声明的图片；旧项目未指定时仍读取槽内 blend
   *     noiseScale: 2.5,        // 斑块更大（默认 6.3 是「密」的一档）
   *     noiseContrast: 2.0,     // 过渡更软（默认 4.5 偏硬，这是治硬边的第一个旋钮）
   *     noiseOctaves: 3         // 边界更破碎，而不是一条平滑曲线
   *   });
   *   if (mat) terrain.material = mat;
   *
   * 全部参数与默认值：
   * - 噪声混合 `noiseScale` 6.3 / `noiseContrast` 4.5（越大分界越硬）/ `noiseOffset` 0.03 /
   *   `noiseOctaves` 2（fbm 八度数，越多边界越碎）/ `noiseLacunarity` 4（每层频率倍率）
   * - 三平面投影 `triplanarSharpness` 4（越大过渡带越窄）
   * - 高光 `surfaceRoughness` 0.85（越低越锐）/ `specStrength` 0.1（0 = 无高光）
   * - `uvScale`：每米重复次数，默认 1/tilingMeters，可自行覆盖。旧 visual.js 保留旧单位。
   *
   * ⚠️ **这条路只有两层贴图，按高度分带与按坡度换材质在这里传了不生效。**
   * shader 里确实有 `enableElevationBlend` / `enableCliffBlend`，但它们被
   * `hasMapElevation` / `hasMapCliff` 把着，而槽位只产 `base` / `blend` 两层，
   * 第三第四张图恒为空 —— 传那两个 flag 是**静默无效**，不报错、截图也看不出。
   * 真要用它们：自己从 `src/visual.js` 直接调 `createBlendSurfaceMaterial(textures, blendOpts, opts)`，
   * 四张颜色图各取自一个 surface 槽位的 `colorTextureOf(id)`。
   *
   * 层间是**按顺序覆盖**（噪声 → 高度 → 坡度），后一层直接压掉前一层，不是取 max。
   *
   * 平铺尺度不用你操心：这条路按声明的物理尺度自己算，不会有手抄常数那类偏差。
   * 返回 null = 这个槽位还没有主贴图。**这时走白盒分支**，别退回一个猜的颜色。
   * 只声明了一层时返回的材质就只有那一层（不挂混合），可以直接用。
   *
   * 这个封装的模型是「两张贴图 + 噪声/高度/坡度过渡」。表达不了的（多层不同平铺密度叠加、
   * 路径与河道的遮罩、近处出细节远处收敛、宏观色彩渐变）**自己写材质**——裸
   * ShaderMaterial 也行，用 colorTextureOf / dataTextureOf + tilingMetersOf 取料，自己负责让它对光的响应和场景
   * 里其他物件对得上（那些走的是 MeshStandardMaterial）。
   */
  createBlendSurfaceMaterial(id, options) {
    noteSurfaceUse(id);
    const slot = this.getSlot(id);
    const base = surfaceTexture(slot, id, "base");
    if (!base) return null;
    const tiling = surfaceTilingMeters(slot);
    const opts = Object.assign({}, options || {});
    // 新声明每槽一张图；只在未指定引用时兼容历史槽位自带的第二层。
    let blend;
    if (typeof opts.blendSlotId === "string") {
      const blendSlot = this.getSlot(opts.blendSlotId);
      noteSurfaceUse(opts.blendSlotId);
      blend = surfaceTexture(blendSlot, opts.blendSlotId, "base");
    } else {
      blend = surfaceTexture(slot, id, "blend");
    }
    // 声明只提供起始尺度；显式参数和后续 uniform 修改由 Author 控制。
    if (typeof opts.uvScale !== "number" && tiling > 0)
      opts.uvScale = surfaceUvScale(tiling);
    const blendSlotId =
      typeof opts.blendSlotId === "string" ? opts.blendSlotId : null;
    const pbr = surfacePbrConfig(id, blendSlotId);
    const textures = pbr
      ? { base: base, blend: blend, pbr: pbr }
      : { base: base, blend: blend };
    const material = buildBlendSurface(textures, opts, opts);
    try {
      trackFactoryMaterial(material);
    } catch {}
    return material;
  },
  /**
   * 给自建几何套上**和资产完全一致**的受光材质，并开启投射/接收阴影。
   *
   * ★ 为什么需要它 ★ 平台给每个 GLB 资产和每个表面套的都是自写 lit 材质（`runtime/asset-visual.js`）。
   * 你自己 new 的 `MeshStandardMaterial` 对光的响应和它不一样——同一盏灯下，自建几何与资产的
   * 亮度、色调会不一致，看起来不像一个场景。把你建好的 Object3D 交给它就对齐了：
   * 贴图 / 法线 / ORM / 颜色 / metalness / roughness 全部透传，换的只是光照口径。
   *
   * ⚠️ 这是**受光**材质：原材质是 unlit（`MeshBasicMaterial`，或靠 vertexColors 烘明暗）的话，
   * 换过来后亮度全由实时光照决定——场景没配光就是纯黑。那种刻意 unlit 的东西（HUD 面片、
   * 发光标记）不要套。
   */
  applyLitMaterial(object) {
    return applyLitMaterial(object);
  },
  /**
   * 阴影配置。**核心价值是阴影**（shadow map 尺寸/范围/PCF/跟随相机），不是替你建光——
   * lit 材质由 renderer 每帧把场景里**所有**光源填进 shader，光是谁 add 的无关紧要。
   *
   *     assets.setupLighting(scene, renderer)                  你完全不想管光：建一套默认白天光 + 配阴影
   *     assets.setupLighting(scene, renderer, { adopt: true })  ★ 你自己布好光再调它 ★
   *                                                            一个光都不加，只接管你的主光去配阴影，
   *                                                            色温/强度/方向/背景色全部保留
   *
   * 想把光影调细就走 adopt：先按这一局的氛围自己布光（参考图什么时段什么色温就照它布），
   * 再用 adopt 拿到阴影。返回 `{ dir, ambient, hemi, updateShadow, adopted }`；
   * 平台配置的方向光阴影取景盒会在每次渲染前自动跟随当前透视相机，无需手动调 `updateShadow`。
   */
  setupLighting(scene, renderer, options) {
    rememberRenderer(renderer);
    rememberScene(scene);
    return setupLighting(scene, renderer, options);
  },
  // Existing authored visual.js files may predate static reflection support.
  captureEnvironmentOnce(scene, renderer, options) {
    rememberRenderer(renderer);
    const tex =
      typeof sceneVisual.captureEnvironmentOnce === "function"
        ? sceneVisual.captureEnvironmentOnce(scene, renderer, options)
        : null;
    if (tex && typeof tex === "object") {
      tex.userData = { ...(tex.userData ?? {}), __hmCapturedEnvCube: true };
    }
    return tex;
  },
  /**
   * 运行期**加减灯之后**调它一次。
   *
   * lit 材质的光源数组长度是编译期常量，灯的数量一变就要重编译，而 three 只对自己的材质自动做。
   * 只改 intensity / 颜色 / 位置的话**不用**调（那些是 uniform）——而且按「灯光与地面」那节，
   * 你本来就该只改 intensity。
   */
  syncSceneLights(scene) {
    rememberScene(scene);
    return syncSceneLights(scene);
  },
  /**
   * 图案（`mode: "graphic"`）的贴图。返回 `null` = 还没生成好、或这个槽位不是图案。
   *
   * 每次都是**独立副本**（`.clone()`），你改 repeat/offset 不会影响别处。
   * 拿到 null 就走你自己的兜底分支（纯色面片、或干脆不摆），**别把它当错误**——
   * 图案是分钟级生成的，第一帧几乎一定还没到。
   */
  graphicTexture(id) {
    noteSurfaceUse(id);
    const slot = this.getSlot(id);
    if (!slot.material || slot.material.mode !== "graphic") return null;
    return surfaceTexture(slot, id, "base");
  },
  /**
   * 图案的**实测**宽高比（宽 ÷ 高）。建面片就按它：
   * `new THREE.PlaneGeometry(w, w / assets.graphicAspect(id))`。
   *
   * ★ 别拿声明的 bounds 比例代替 ★ 生图能出的比例只有有限几种，会挑最接近的一种，所以
   * 拿回来的图不一定正好是你声明的比例；镂空的那类还会被**裁到剪影外框**，比例变得更多。
   * 按声明比例建面片 = 图被拉伸，而那种变形在截图里看着像「这张图本来就画歪了」，
   * 会把排查带到生图那一侧去。
   *
   * ★ 永远有值，不用判 null ★ 还没生成好时它就等于你声明的 `bounds.width / bounds.height`
   * ——那时画面上还没有这张图，按声明比例先把面片摆对位置正是你要的。
   */
  graphicAspect(id) {
    const slot = this.getSlot(id);
    const measured = slot.material ? slot.material.aspect : null;
    if (
      Array.isArray(measured) &&
      measured.length === 2 &&
      measured[0] > 0 &&
      measured[1] > 0
    ) {
      return measured[0] / measured[1];
    }
    const bounds = slot.bounds || { width: 1, height: 1 };
    return bounds.height > 0 ? bounds.width / bounds.height : 1;
  },
  /**
   * 图案贴图的 URL，给 DOM 用（`<img src>` / CSS `background-image`）。`null` = 还没生成好。
   *
   * ★ HUD 里的图标别绕 three ★ 一个计分板图标走 three 要建面片、正交相机、单独一个 pass，
   * 而它本来就是二维的。DOM 直接贴，还能用 CSS 布局。
   */
  graphicUrl(id) {
    noteSurfaceUse(id);
    const slot = this.getSlot(id);
    if (
      !slot.material ||
      slot.material.mode !== "graphic" ||
      !slot.material.base
    )
      return null;
    return new URL("../" + slot.material.base, ASSET_RUNTIME_URL).href;
  },
  /**
   * 镂空图案的材质（`alpha: true` 声明的那类）。**不要自己 new**：
   * `alphaTest` / 双面 / 阴影抠形三样要一起设对，少一样的错法都不显眼——
   * 少了 `alphaTest` 是一整块实心矩形，少了双面从背面看整片消失，
   * 少了 `shadowSide` + `alphaTest` 则**影子是实心矩形**而图案本身是对的（最难想到的那种）。
   *
   * 贴图还没到时返回一个透明占位材质而不是 null：一块看不见的面片比一个抛出去的异常好——
   * 业务的散布循环常把 create 包在 try/catch 里，抛出去等于那一片东西静默消失。
   */
  cutoutMaterial(id, options) {
    const opts = options || {};
    const map = this.graphicTexture(id);
    const material = new THREE.MeshStandardMaterial({
      // 受光材质而不是 Basic：这块面片和场景里其他东西在同一盏灯下，Basic 会让它像一张贴纸。
      color: new THREE.Color(opts.color === undefined ? 0xffffff : opts.color),
      roughness: opts.roughness === undefined ? 0.9 : opts.roughness,
      metalness: 0,
      transparent: false,
      map: map,
      alphaTest: opts.cut === undefined ? 0.5 : opts.cut,
      side: THREE.DoubleSide,
      /**
       * ★ 阴影抠形靠的是上面那个 `alphaTest`，不是这一行 ★ 这一行管的是**用哪一面投影**：
       * 面片是单面几何，不给双面的话从背面被照时影子会整块消失。两件事分开记，因为归因错了
       * 就会去改错的那一个。
       *
       * ★ 为什么这里不用像植被那样手建 customDepthMaterial ★ 条件不同，别互相照抄：
       * 这里是**标准 MeshStandardMaterial**，有真的 `map` 与 `alphaTest`，而 three r170 的
       * WebGLShadowMap 会把它们自动拷进 depth material，抠形自动成立。植被卡片的材质是
       * `applyLitMaterial` 重建的**自写 ShaderMaterial**——`mat.map` 压根不存在（贴图在
       * uniform 里）、`alphaTest` 对自写 shader 也不生效，自动继承拿不到东西，所以那一层
       * 必须手建（见 `asset-foliage.ts` 的 makeCutout：实测少了它一株草在地上投一个实心方块）。
       */
      shadowSide: THREE.DoubleSide,
      opacity: map ? 1 : 0,
    });
    material.needsUpdate = true;
    return material;
  },
  /**
   * 一块贴好镂空图案的面片：宽度你给米数，高度按**实测**比例算。
   *
   * ★ 一排栅栏请摆 N 块这个，不要平铺一张图 ★ 平铺不支持镂空（抠图要裁到剪影外框，会破坏
   * 无缝），而且分块摆每块的锈迹破损都对得上。
   */
  cutoutPlane(id, widthMeters, options) {
    const w = widthMeters > 0 ? widthMeters : 1;
    const geometry = new THREE.PlaneGeometry(w, w / this.graphicAspect(id));
    const mesh = new THREE.Mesh(geometry, this.cutoutMaterial(id, options));
    /** 镂空面片也需开启投射和接收阴影，让 alphaTest 与 shadowSide 在阴影 pass 生效。 */
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    return mesh;
  },
  /**
   * 取一个资产实例。
   *
   * 第二个参数两种写法：变体 id（字符串，老写法照旧），或 { variant, seed } 对象。
   *
   * ★ seed 是植被线的换株参数 ★ 不换 seed 的话一片林子是**同一株复制 N 次**，而这种错静态
   * 截图完全看不出来——镜头拉远看成片效果才发现。给几个不同的 seed 就够，不必每株都不同
   * （每个 seed 各建一次几何、各自缓存，实例仍然是克隆）。对其它三条线 seed 无意义：
   * GLB 是一份确定的字节，程序化模块也不吃它。
   */
  variantsOf(id) {
    const slot = this.getSlot(id);
    return (slot.variants || []).map((item) => ({
      id: item.id,
      status: item.generated.status,
      ready: item.generated.status === "ready" && !!item.generated.resource,
    }));
  },
  async create(id, variantOrOptions) {
    requestedAssetIds[id] = true;
    const options =
      typeof variantOrOptions === "string" || variantOrOptions == null
        ? {
            variant: variantOrOptions == null ? undefined : variantOrOptions,
            seed: undefined,
          }
        : variantOrOptions;
    let variantId = options.variant;
    const seed = Number.isFinite(options.seed)
      ? Math.floor(options.seed)
      : undefined;
    const slot = this.getSlot(id);
    if (!variantId && slot.variantCount > 1) {
      const available = (slot.variants || []).find(
        (item) => item.generated.status === "ready" && item.generated.resource,
      );
      variantId = available ? available.id : "v1";
    }
    const variant =
      variantId && Array.isArray(slot.variants)
        ? slot.variants.find((item) => item.id === variantId)
        : null;
    if (variantId && !variant) {
      // 要一个没声明过的变体与要一个没声明过的槽位是同一种错，记进同一张表。
      recordUnknownSlot(id + "/" + variantId);
      throw new Error("未知的 asset variant: " + id + "/" + variantId);
    }
    // 计数在 try/finally 里加减：任何一层抛出去都不能把 pending 永久卡在非零，
    // 否则取证会一直等一个再也不会落定的信号，最后超时截到半成品画面。
    createsStarted += 1;
    createsPending += 1;
    markAssetActivity();
    try {
      const resolved = await resolveSlotObject(
        id,
        slot,
        variantId,
        variant,
        seed,
        options,
      );
      return this.deliver(
        id,
        slot,
        resolved.layer,
        resolved.object,
        resolved.errors,
      );
    } finally {
      createsPending -= 1;
      createsSettled += 1;
      markAssetActivity();
    }
  },
  /**
   * 平台级实例化合批入口（支持植被 3 档 LOD、静态 P2 最多 3 档 LOD 与单档资产降级）。
   *
   * 按相机实时距离与视锥自动将实例分桶写入各档 `InstancedMesh`：
   * - 植被近/中景按多 Seed 保持个体差异，远景最末档自动合批为单一 Seed 压低 Draw Calls；
   * - 最远档自动关闭阴影投射（可通过 `disableShadowCull: true` 关闭）；
   * - 复用 `scene.onBeforeRender` 自动更新，并完整接入场景诊断归属、风动与改色。
   */
  async createInstanced(id, placements, options = {}) {
    requestedAssetIds[id] = true;
    const opts = options && typeof options === "object" ? options : {};
    const list = Array.isArray(placements) ? placements : [];
    const slot = this.getSlot(id);
    let variantId = typeof opts.variant === "string" ? opts.variant : undefined;
    if (!variantId && slot.variantCount > 1) {
      const available = (slot.variants || []).find(
        (item) => item.generated.status === "ready" && item.generated.resource,
      );
      variantId = available ? available.id : "v1";
    }
    const variant =
      variantId && Array.isArray(slot.variants)
        ? slot.variants.find((item) => item.id === variantId)
        : null;
    if (variantId && !variant) {
      recordUnknownSlot(id + "/" + variantId);
      throw new Error("未知的 asset variant: " + id + "/" + variantId);
    }

    const isReadyFoliage =
      slot.foliage === true &&
      slot.foliageAsset &&
      slot.foliageAsset.status === "ready" &&
      Boolean(slot.foliageAsset.spec);

    // 植被默认建 4 个 Seed 原型（可通过 opts.seeds 覆盖，上限 8）；非植被只建 1 个原型。
    const seedPool = [];
    if (isReadyFoliage) {
      const rawSeeds =
        Array.isArray(opts.seeds) && opts.seeds.length > 0
          ? opts.seeds
          : [1, 2, 3, 4];
      for (const s of rawSeeds) {
        const n = Math.floor(Number(s));
        if (
          Number.isFinite(n) &&
          seedPool.indexOf(n) < 0 &&
          seedPool.length < 8
        ) {
          seedPool.push(n);
        }
      }
      if (seedPool.length === 0) seedPool.push(1);
    } else {
      seedPool.push(undefined);
    }

    const customThresholds =
      Array.isArray(opts.lodDistances) &&
      opts.lodDistances.length > 0 &&
      opts.lodDistances.every(
        (d) => Number.isFinite(Number(d)) && Number(d) > 0,
      )
        ? opts.lodDistances.map((d) => Number(d)).sort((a, b) => a - b)
        : null;
    const frustumCulled = opts.frustumCulled !== false;
    const disableShadowCull = opts.disableShadowCull === true;

    createsStarted += 1;
    createsPending += 1;
    markAssetActivity();
    try {
      const resolvedProtos = await Promise.all(
        seedPool.map((seed) =>
          resolveSlotObject(id, slot, variantId, variant, seed, opts),
        ),
      );
      const primary = resolvedProtos[0];
      const combinedErrors = [];
      for (const r of resolvedProtos) {
        for (const e of r.errors) {
          if (combinedErrors.indexOf(e) < 0) combinedErrors.push(e);
        }
      }

      const container = new THREE.Group();
      container.name = "hm_instanced_" + id;
      for (const r of resolvedProtos) {
        transferOwnedResources(r.object, container);
      }

      const extracted = resolvedProtos.map((r) =>
        extractPrototypeTiers(r.object),
      );
      const levelCount = Math.max(
        1,
        Math.min(...extracted.map((e) => e.tiers.length)),
      );
      const isFoliage = isReadyFoliage || extracted.some((e) => e.isFoliage);
      const protoCount = extracted.length;
      // 保留各 seed 独立的远景档，避免 seed 2..N 在 LOD1↔LOD2 切换时强制塌缩到 seed 1 导致树高与倾角跳变；
      // 烘焙 LOD2 每个 seed 仅 1 个 6–8 面 InstancedMesh，4 个 seed 总计仅 4 个 draw call。
      const collapseFarSeed = false;

      // 绑定每个实例的变换矩阵与原型索引。
      const instances = [];
      const protoCapacities = new Array(protoCount).fill(0);
      for (let i = 0; i < list.length; i += 1) {
        const item = list[i] || {};
        let protoIndex = i % protoCount;
        if (isReadyFoliage && Number.isFinite(Number(item.seed))) {
          const wanted = Math.floor(Number(item.seed));
          const exactIdx = seedPool.indexOf(wanted);
          protoIndex = exactIdx >= 0 ? exactIdx : Math.abs(wanted) % protoCount;
        }
        const parsed = parsePlacementMatrix(item);
        const protoMeta = extracted[protoIndex];
        instances.push({
          mat: parsed.mat,
          maxScale: parsed.maxScale,
          protoIndex,
          baseRadius: protoMeta.baseRadius,
          baseCenter: protoMeta.baseCenter,
          activeLevel: -1,
        });
        protoCapacities[protoIndex] += 1;
      }

      // 为每个 (protoIndex, tierIdx) 预分配 InstancedMesh；最远档若开启 collapseFarSeed
      // 则仅在 protoIndex = 0 上分配满容量 InstancedMesh，把远景 Draw Calls 压到最低。
      const buckets = [];
      const bucketGrid = Array.from({ length: protoCount }, () =>
        new Array(levelCount).fill(null),
      );
      const createdInstancedMeshes = [];
      let firstInstancedMesh = null;

      for (let p = 0; p < protoCount; p += 1) {
        for (let t = 0; t < levelCount; t += 1) {
          if (collapseFarSeed && t === levelCount - 1 && p > 0) {
            bucketGrid[p][t] = bucketGrid[0][t];
            continue;
          }
          const capacity = Math.max(
            1,
            collapseFarSeed && t === levelCount - 1
              ? instances.length
              : protoCapacities[p],
          );
          const tierMeshes = extracted[p].tierMeshes[t] || [];
          const meshes = [];
          const isFarCulledTier =
            !disableShadowCull && levelCount >= 3 && t === levelCount - 1;
          for (let m = 0; m < tierMeshes.length; m += 1) {
            const tm = tierMeshes[m];
            const im = new THREE.InstancedMesh(
              tm.geometry,
              tm.material,
              capacity,
            );
            if (typeof im.instanceMatrix.setUsage === "function") {
              im.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
            }
            im.count = 0;
            im.visible = false;
            im.frustumCulled = false;
            im.castShadow =
              opts.castShadow !== undefined
                ? Boolean(opts.castShadow) && !isFarCulledTier
                : isFarCulledTier
                  ? false
                  : tm.castShadow;
            im.receiveShadow =
              opts.receiveShadow !== undefined
                ? Boolean(opts.receiveShadow)
                : tm.receiveShadow;
            if (tm.customDepthMaterial)
              im.customDepthMaterial = tm.customDepthMaterial;
            if (tm.customDistanceMaterial)
              im.customDistanceMaterial = tm.customDistanceMaterial;
            im.userData.hmLodLevel = t;
            im.name = id + "_lod" + t + "_" + p + "_" + m;
            container.add(im);
            createdInstancedMeshes.push(im);
            if (!firstInstancedMesh && t === 0) firstInstancedMesh = im;
            meshes.push({
              im,
              localMat: tm.localMat,
              triangles: tm.triangles,
            });
          }
          const bucket = {
            protoIndex: p,
            tierIndex: t,
            meshes,
            items: [],
            lastItems: null,
          };
          buckets.push(bucket);
          bucketGrid[p][t] = bucket;
        }
      }

      // 1/2 档实例化资产没有 3 档以上的远景无影档，且 InstancedMesh 关了 frustumCulled；
      // 若其最末档开启了阴影投射，则补建一个远距无影桶，超距实例自动退出 shadow depth pass。
      let farShadowOffBucket = null;
      if (!disableShadowCull && levelCount <= 2) {
        const farTier = levelCount - 1;
        const farRefBucket = bucketGrid[0][farTier];
        const farHasShadowCaster =
          farRefBucket &&
          farRefBucket.meshes.some((rec) => rec.im && rec.im.castShadow);
        if (farHasShadowCaster) {
          const farTierMeshes = extracted[0].tierMeshes[farTier] || [];
          const shadowOffMeshes = [];
          const capacity = Math.max(1, instances.length);
          for (let m = 0; m < farTierMeshes.length; m += 1) {
            const tm = farTierMeshes[m];
            const im = new THREE.InstancedMesh(
              tm.geometry,
              tm.material,
              capacity,
            );
            if (typeof im.instanceMatrix.setUsage === "function") {
              im.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
            }
            im.count = 0;
            im.visible = false;
            im.frustumCulled = false;
            im.castShadow = false;
            im.receiveShadow =
              opts.receiveShadow !== undefined
                ? Boolean(opts.receiveShadow)
                : tm.receiveShadow;
            if (tm.customDepthMaterial)
              im.customDepthMaterial = tm.customDepthMaterial;
            if (tm.customDistanceMaterial)
              im.customDistanceMaterial = tm.customDistanceMaterial;
            im.userData.hmLodLevel = farTier;
            im.name = id + "_lod" + farTier + "_noshadow_" + m;
            container.add(im);
            createdInstancedMeshes.push(im);
            shadowOffMeshes.push({
              im,
              localMat: tm.localMat,
              triangles: tm.triangles,
            });
          }
          farShadowOffBucket = {
            protoIndex: 0,
            tierIndex: farTier,
            meshes: shadowOffMeshes,
            items: [],
            lastItems: null,
          };
          buckets.push(farShadowOffBucket);
        }
      }

      // 初始全部填入 LOD0，确保未渲染前即可测包围盒与立即渲染首帧。
      let initialActiveTris = 0;
      let initialShadowCount = 0;
      for (let i = 0; i < instances.length; i += 1) {
        const inst = instances[i];
        bucketGrid[inst.protoIndex][0].items.push(inst);
      }
      const initTmpMat = getLodScratch().instTmpMat;
      for (let p = 0; p < protoCount; p += 1) {
        const bucket = bucketGrid[p][0];
        const cnt = bucket.items.length;
        let bucketCastsShadow = false;
        for (let m = 0; m < bucket.meshes.length; m += 1) {
          const rec = bucket.meshes[m];
          rec.im.count = cnt;
          rec.im.visible = cnt > 0;
          for (let k = 0; k < cnt; k += 1) {
            initTmpMat.copy(bucket.items[k].mat).multiply(rec.localMat);
            rec.im.setMatrixAt(k, initTmpMat);
          }
          if (cnt > 0) rec.im.instanceMatrix.needsUpdate = true;
          initialActiveTris += rec.triangles * cnt;
          if (rec.im.castShadow) bucketCastsShadow = true;
        }
        if (cnt > 0) bucket.lastItems = bucket.items.slice();
        if (cnt > 0 && bucketCastsShadow) initialShadowCount += cnt;
      }

      const trianglesPerLevel = Array.from({ length: levelCount }, (_, t) => {
        const tm = extracted[0].tierMeshes[t] || [];
        return tm.reduce((sum, item) => sum + item.triangles, 0);
      });
      const initialCounts = new Array(levelCount).fill(0);
      initialCounts[0] = instances.length;
      const state = {
        slotId: id,
        totalInstances: instances.length,
        visibleInstances: instances.length,
        levels: levelCount,
        countsPerLevel: initialCounts,
        trianglesPerLevel,
        activeTriangles: initialActiveTris,
        castingShadowCount: initialShadowCount,
        updatedCount: 0,
      };

      const entry = {
        container,
        instances,
        buckets,
        bucketGrid,
        farShadowOffBucket,
        levelCount,
        isFoliage,
        collapseFarSeed,
        frustumCulled,
        customThresholds,
        hasUpdated: false,
        lastCamX: 0,
        lastCamY: 0,
        lastCamZ: 0,
        lastDirX: 0,
        lastDirY: 0,
        lastDirZ: -1,
        lastContainerElems: new Float32Array(16),
        updatedCount: 0,
        state,
      };

      container.userData.hmInstancedLodState = state;
      container.userData.update = (camera) => {
        updateInstancedLodEntry(entry, null, camera, true);
      };
      container.userData.dispose = () => {
        instancedLodEntries.delete(container);
        entry.container = null;
        releaseAssetInstance(container);
      };
      ownResources(container, createdInstancedMeshes);
      instancedLodEntries.set(container, entry);
      instancedLodRegistry.push(new WeakRef(entry));

      // 若游戏未调用 setupLighting/syncSceneLights，首帧渲染时自动挂接 Scene 的 LOD 钩子。
      installLazyLodHook(firstInstancedMesh);
      if (sceneRef && sceneRef.isScene) {
        installSceneLodHook(sceneRef);
      }

      if (primary.object.userData.factoryResource)
        container.userData.factoryResource =
          primary.object.userData.factoryResource;
      if (primary.object.userData.factorySha256)
        container.userData.factorySha256 =
          primary.object.userData.factorySha256;
      if (primary.object.userData.factoryTransform)
        container.userData.factoryTransform =
          primary.object.userData.factoryTransform;

      return this.deliver(
        id,
        slot,
        primary.layer,
        container,
        combinedErrors,
        primary.object,
      );
    } finally {
      createsPending -= 1;
      createsSettled += 1;
      markAssetActivity();
    }
  },
  /** 三层的共同出口：记录本层诊断 + 登记根，然后交给业务。 */
  deliver(id, slot, layer, object, errors, diagnosticObject) {
    recordDiagnostic(id, slot, layer, diagnosticObject || object, errors);
    registerRoot(object, id);
    if (layer === "rigged" || layer === "generated")
      deliveredModelIdentities.set(object, {
        resource: object.userData.factoryResource,
        sha256: object.userData.factorySha256,
        transform: object.userData.factoryTransform
          ? JSON.parse(JSON.stringify(object.userData.factoryTransform))
          : null,
      });
    try {
      const kind =
        layer === "procedural-model"
          ? "procedural"
          : layer === "foliage"
            ? "foliage"
            : layer === "procedural" || layer === "emergency"
              ? "whitebox"
              : "model";
      const resource =
        layer === "procedural-model"
          ? slot.procedural?.delivery?.module || null
          : layer === "rigged"
            ? slot.generated.resource
            : layer === "foliage"
              ? slot.foliageAsset.spec
              : layer === "procedural"
                ? slot.procedural.module
                : object.userData.factoryResource || slot.generated.resource;
      if (layer !== "generated-parts")
        trackFactoryObject(object, kind, id, "resource", resource);
    } catch {}
    return object;
  },

  /** Attach an independently loaded static slot using the current usable grip, including warned visual fits. */
  async attach(character, slotID, contact, options) {
    let object = null;
    let bound = false;
    let id = null;
    let resolvedContact = contact;
    let failCode = "attachment_bind_failed";
    try {
      id = rootSlotIds.get(character) || null;
      const requestedVariant =
        typeof options === "string"
          ? options
          : options &&
              typeof options === "object" &&
              typeof options.variant === "string"
            ? options.variant
            : undefined;
      if (
        !id ||
        typeof slotID !== "string" ||
        (contact !== undefined &&
          !["grip_left", "grip_right"].includes(contact)) ||
        (options !== undefined &&
          typeof options !== "string" &&
          (typeof options !== "object" ||
            options === null ||
            (options.variant !== undefined &&
              typeof options.variant !== "string")))
      ) {
        failCode = !id ? "character_not_rigged" : "attachment_bind_failed";
        return null;
      }
      const current = () => {
        if (!isCurrentRiggedInstance(character)) {
          failCode = "character_not_rigged";
          return null;
        }
        const rig = this.getSlot(id).rig;
        if (
          !Number.isFinite(Number(rig.bindHeight)) ||
          Number(rig.bindHeight) <= 0
        ) {
          failCode = "character_not_rigged";
          return null;
        }
        const matches = (rig.attachments || []).filter(
          (binding) =>
            binding.status === "ready" &&
            binding.slotID === slotID &&
            (contact === undefined || binding.contact === contact) &&
            (requestedVariant === undefined ||
              binding.variantId === requestedVariant),
        );
        if (matches.length !== 1) {
          failCode = "attachment_not_ready";
          return null;
        }
        return matches[0];
      };
      const found = current(),
        binding = found ? JSON.parse(JSON.stringify(found)) : null;
      if (!binding) return null;
      resolvedContact = binding.contact;
      const source = this.getSlot(slotID);
      if (source.kind !== "mesh" || source.rig || source.foliage) {
        failCode = "attachment_source_mismatch";
        return null;
      }
      const variants = source.variants || [];
      const variant = binding.variantId
        ? variants.find(
            (item) =>
              item.id === binding.variantId &&
              item.generated?.status === "ready" &&
              item.generated?.resource === binding.sourceResource &&
              item.generated?.sha256 === binding.sourceSha256,
          )
        : variants.find(
            (item) =>
              item.generated?.status === "ready" &&
              item.generated?.resource === binding.sourceResource &&
              item.generated?.sha256 === binding.sourceSha256,
          );
      const primary = source.generated;
      if (
        (binding.variantId && variants.length > 0 && !variant) ||
        (!variant &&
          (primary?.status !== "ready" ||
            primary.resource !== binding.sourceResource ||
            primary.sha256 !== binding.sourceSha256))
      ) {
        failCode = "attachment_source_mismatch";
        return null;
      }
      if (
        !sameAttachmentNormalization(
          (variant?.generated ?? primary)?.transform,
          binding.sourceTransform,
        )
      ) {
        failCode = "attachment_source_mismatch";
        return null;
      }
      object = await this.create(
        slotID,
        variant ? { variant: variant.id } : undefined,
      );
      const proof = deliveredModelIdentities.get(object);
      if (
        !proof ||
        proof.resource !== binding.sourceResource ||
        proof.sha256 !== binding.sourceSha256 ||
        !sameAttachmentNormalization(proof.transform, binding.sourceTransform)
      ) {
        failCode = "attachment_source_mismatch";
        return null;
      }
      const module = await loadAttachmentRuntime();
      if (JSON.stringify(current()) !== JSON.stringify(binding)) {
        failCode = "attachment_source_mismatch";
        return null;
      }
      if (!module.bindAttachment(character, object, binding)) {
        failCode = "attachment_bind_failed";
        return null;
      }
      bound = true;
      return object;
    } catch {
      return null;
    } finally {
      try {
        noteAttachmentAttempt(
          id,
          slotID,
          resolvedContact,
          bound,
          bound ? null : failCode,
        );
      } catch {}
      if (object && !bound) {
        object.removeFromParent();
        releaseAssetInstance(object);
      }
    }
  },
  /**
   * Remove a bound attachment while retaining its current world transform.
   * A sheared world transform uses matrixAutoUpdate=false; move it with
   * applyMatrix4() to retain its shape. Rebinding restores automatic TRS updates.
   */
  detachAttachment(object) {
    return attachmentRuntime
      ? attachmentRuntime.detachAttachment(object)
      : false;
  },

  /**
   * 钉一个循环动作（swim / dance / sit 这类推断不出来的）。传 null 交回自动推断。
   *
   * 返回 false = 这个 root 没有动作可播，或那个 clip 没生成（要了 5 个回来 3 个是常态）。
   * **false 必须被检查并退到一个已有的动作**：不要自己写骨骼 rotation 去手摆姿势——生成的
   * 骨架用 Hip/Spine01/L_Upperarm 这类名字，与手写的 armL/legL 对不上，只有 Head 之类会碰巧
   * 命中，结果是「整个人不动、只有头在摆」，比什么都不做更像故障。
   */
  setState(root, action, options) {
    return animationRuntime
      ? animationRuntime.setState(root, action, options)
      : false;
  },
  /** 播一次就回到自动推断（挥砍、受击这类）。返回 false = 那个 clip 没生成。 */
  playOnce(root, action, options) {
    return animationRuntime
      ? animationRuntime.playOnce(root, action, options)
      : false;
  },
  /** Bind the snapshot-driven animator; no clips is a supported placeholder state. */
  async bindAnimator(root, options = {}) {
    const projectRoot = new URL("../", ASSET_RUNTIME_URL);
    const module = await import(
      new URL("runtime/character-animator.js", projectRoot).href
    );
    if (typeof module.bindCharacterAnimator !== "function")
      throw new Error("Animation runtime is missing bindCharacterAnimator");
    return module.bindCharacterAnimator({ ...options, root });
  },
  /** 这个 root 是不是带动作的角色。据它决定要不要调 setState。 */
  isAnimated(root) {
    return animationRuntime ? animationRuntime.isAnimated(root) : false;
  },
  /** 这个 root 有哪些动作可用（小写尾段名）。据它退到近似动作，而不是猜。 */
  clipsOf(root) {
    return animationRuntime ? animationRuntime.clipsOf(root) : [];
  },
  /**
   * 可选：把动画推进挂到业务自己的渲染循环上（比平台自带的 rAF 更贴合它的时间轴）。
   * 不调也会动——平台自己起了一条循环。
   */
  attachRenderer(renderer) {
    rememberRenderer(renderer);
    return animationRuntime ? animationRuntime.attachRenderer(renderer) : false;
  },

  /**
   * 给一株植被染色：保住剪影本身的明暗层次，只把色相推向 color。
   *
   * ★ 这条省的是**付费次数**，不只是时间 ★ 一片林子要从绿渐变到红，靠它是「一张剪影 + N 组
   * 参数」；不靠它就得为每种颜色各声明一个槽位、各生一次图（植被线一株 2~3 次生图）。
   * 生图交回来的色不对时也走这条路救，而不是改描述重新付费。
   *
   * 返回 false = 这个对象上没有叶片材质（不是植被，或真产物还没换上）。**必须检查**：
   * 静默失败会让「换季没生效」变成一个查不出原因的现象。
   */
  tintFoliage(root, color, amount) {
    return foliageRuntime
      ? foliageRuntime.tintFoliage(root, color, amount)
      : false;
  },
  /**
   * 把剪影当**黑白遮罩**用：形状与明暗取自贴图，颜色完全由参数给（底 → 顶渐变）。
   *
   *   assets.paintFoliage(tree, 0x3d2f18, 0x9c6b12);   // 根部深棕 → 梢部金黄
   *
   * 比 tintFoliage 更彻底：那个还留着贴图本来的色底，这个整个换掉。一张剪影服务多套配色
   * 就走它。返回 false 的含义同上。
   */
  paintFoliage(root, colorBottom, colorTop) {
    return foliageRuntime
      ? foliageRuntime.paintFoliage(root, colorBottom, colorTop)
      : false;
  },
  /** 回到剪影本来的颜色（两种改色都关掉）。 */
  resetFoliageColor(root) {
    return foliageRuntime ? foliageRuntime.resetFoliageColor(root) : false;
  },
  /** Leaf texture contrast in [0,2], default 1; does not change runtime lights or alpha. */
  setFoliageAppearance(root, options = {}) {
    return foliageRuntime
      ? foliageRuntime.setFoliageAppearance(root, options)
      : false;
  },
  /** 全场微风；direction 是世界 XZ 方向，strength=0 关闭。可在植被加载前设置。 */
  setWind(options = {}) {
    if (Number.isFinite(options.noiseScale))
      windOptions.noiseScale = Math.max(0, Math.min(20, options.noiseScale));
    if (Number.isFinite(options.strength))
      windOptions.strength = Math.max(0, Math.min(2, options.strength));
    if (Number.isFinite(options.speed))
      windOptions.speed = Math.max(0, Math.min(5, options.speed));
    const d = options.direction;
    if (
      Array.isArray(d) &&
      d.length === 2 &&
      d.every(Number.isFinite) &&
      Math.hypot(...d) > 0
    ) {
      const length = Math.hypot(...d);
      windOptions.direction = [d[0] / length, d[1] / length];
    }
    if (foliageRuntime) foliageRuntime.setWind(windOptions);
    return this.getWind();
  },
  /** 自写草地可读取同一风场；time 使用主循环的游戏时间。 */
  getWind() {
    if (foliageRuntime) return foliageRuntime.getWind();
    const time =
      typeof window !== "undefined"
        ? window.__HM_GAME_LOOP__?.elapsedSeconds
        : 0;
    const length = Math.hypot(...windOptions.direction);
    return {
      ...windOptions,
      direction: windOptions.direction.map((v) => v / length),
      time: time ?? 0,
    };
  },
  /** 旧工程或自定义循环没有 elapsedSeconds 时，在 update(dt) 中调用。 */
  updateWind(dt) {
    if (foliageRuntime) foliageRuntime.updateWind(dt);
  },
  /**
   * 把 `object` 贴到 `host` 的**真实表面**上，并按表面法线转正。
   *
   * ★ 为什么必须由平台做 ★ 你写的坐标是对着**当时那个占位**的面算的，而真资产的表面不在那儿
   * ——小了悬空、大了埋进去。声明的 bounds 只告诉你"这东西多大"，不告诉你"宿主那面墙在哪"，
   * 所以这件事从包围盒推不出来，只能对着真几何打一条射线。
   *
   * 用法：先把 object 摆到**大致意图**位置（"贴在这家店门口"），再 attachTo。
   * **你给的位置只是意图，最终落在真表面上** —— 截图看到它不在你写的坐标上是正常的，
   * 不要回头去"修"那个坐标。
   *
   * - 面片类（海报、招牌、告示、屏幕）：默认按法线转正，局部 +Z 朝外。
   * - 立体小物（花盆、板条箱、杯子）：传 `{ orient: false }`，只落到表面上、不改朝向，
   *   否则会被转平躺下。
   * - **找不到支撑面的会被从场景移除并返回 false** —— 那说明那儿本来就没有可贴的面，
   *   移除比留一个悬在空中的东西好。
   *
   * @returns 贴上了返回 true；找不到面返回 false（此时 object 已被移除）。
   */
  attachTo(object, host, options) {
    if (!object || !host) return false;
    const opts = options || {};
    const orient = opts.orient !== false;
    // 世界矩阵必须先更新：业务刚 set 完 position 就调过来，矩阵还是上一帧的。
    host.updateWorldMatrix(true, true);
    object.updateWorldMatrix(true, false);
    const intent = new THREE.Vector3();
    object.getWorldPosition(intent);

    // 宿主包围盒中心：横向贴（墙面/立面）时射线朝它打，这是"贴到这个东西上"最直白的方向。
    const box = new THREE.Box3().setFromObject(host);
    if (box.isEmpty()) return false;
    const center = box.getCenter(new THREE.Vector3());

    // ★ 三条射线，顺序就是优先级 ★ 单一方向覆盖不住两类用法：海报要横向打到立面，
    // 杯子要竖直落到台面。都试一遍取第一个命中，比让业务自己选方向可靠。
    const raycaster = new THREE.Raycaster();
    const directions = [
      // ① 朝宿主中心：立面、侧壁、柱身。
      center.clone().sub(intent),
      // ② 竖直向下：台面、地板、架子。从意图点稍微抬高一点起手，免得起点已经在面里侧。
      new THREE.Vector3(0, -1, 0),
      // ③ 竖直向上：贴天花、桌板底面这类。
      new THREE.Vector3(0, 1, 0),
    ];
    let hit = null;
    for (let i = 0; i < directions.length; i += 1) {
      const dir = directions[i];
      if (dir.lengthSq() < 1e-12) continue;
      dir.normalize();
      // 竖直那两条把起点抬/降到包围盒之外，保证射线穿过整个宿主而不是从内部起手。
      const origin =
        i === 0
          ? intent.clone()
          : new THREE.Vector3(
              intent.x,
              i === 1 ? box.max.y + 1e-3 : box.min.y - 1e-3,
              intent.z,
            );
      raycaster.set(origin, dir);
      const hits = raycaster.intersectObject(host, true);
      if (hits.length > 0) {
        hit = hits[0];
        break;
      }
    }
    // ★ 找不到面就移除，不留悬空件 ★ 一个悬在空中的招牌在截图里很显眼，而且它会让人以为
    // 是坐标写错了，去改一个本来就没有意义的坐标。
    if (!hit) {
      if (object.parent) object.parent.remove(object);
      noteAttachRemoved(object);
      return false;
    }

    const parent = object.parent;
    const normal = hit.face
      ? hit.face.normal
          .clone()
          .transformDirection(hit.object.matrixWorld)
          .normalize()
      : new THREE.Vector3(0, 1, 0);
    // 抬离表面一点点：贴面片和宿主表面共面会 z-fighting（画面上是一片闪烁的噪点）。
    const lift = opts.offset === undefined ? 0.005 : opts.offset;
    const target = hit.point.clone().addScaledVector(normal, lift);

    if (orient) {
      // 局部 +Z 朝外：PlaneGeometry 的正面就是 +Z，所以面片贴上去正好朝着观察者那一侧。
      const quaternion = new THREE.Quaternion().setFromUnitVectors(
        new THREE.Vector3(0, 0, 1),
        normal,
      );
      object.quaternion.copy(quaternion);
    }
    // 位置写在**父级空间**里：业务通常把 object 挂在某个分组下，直接写世界坐标会错一个父变换。
    if (parent) {
      parent.updateWorldMatrix(true, false);
      object.position.copy(parent.worldToLocal(target.clone()));
      if (orient) {
        // 朝向同理要换算回父级空间。
        const parentQuaternion = new THREE.Quaternion();
        parent.getWorldQuaternion(parentQuaternion);
        object.quaternion.premultiply(parentQuaternion.invert());
      }
    } else {
      object.position.copy(target);
    }
    object.updateMatrixWorld(true);
    return true;
  },
  /**
   * 渐变/贴图天穹。实现在 `src/visual.js`，这里只转发——门面收在一处，
   * builder 只需要记住 `assets.*`，不必知道平台把 shader 放在哪个文件里。
   *
   * **这是起手式不是成品**：天空与雾是 builder 的活，拿它当起点改。
   */
  createSkyDome(scene, options) {
    return createSkyDome(scene, options);
  },
};
