import * as THREE from "three";
import { detectGarmentRegions } from "./cloth-adaptive.js";
import { pairCapeLayers } from "./cloth-layers.js";
import { createSoftOverlay, isMeshClothAttached } from "./cloth-overlay.js";
import { makeGarmentPanels } from "./cloth-panels.js";

const V3 = THREE.Vector3;
const clamp = THREE.MathUtils.clamp;
const smooth = (x) => {
  const t = clamp(x, 0, 1);
  return t * t * (3 - 2 * t);
};

const FIXED = 1 / 120;
const GRAVITY = 5.6;
const COLLIDE_MARGIN = 0.008;
const HOOP_STIFF = 0.32;
const MAX_CAPS = 16;

// Weakly caches immutable bind-pose garment region detection per shared source
// BufferGeometry so spawning multiple clones of the same GLB skips re-detection.
const detectionCache = new WeakMap();

// Semantic fabric presets: callers pick 'auto' | 'light' | 'medium' | 'heavy'
// rather than raw solver constants. 'auto' derives feel from each panel's garmentRole.
export const CLOTH_FABRIC_PRESETS = Object.freeze({
  light: Object.freeze({
    bendV: 0.012,
    bendH: 0.008,
    shapeKeep: 0.004,
    aeroDrag: 0.045,
    windMult: 1.15,
    damp: 0.945,
    dampMax: 0.985,
    flutterMult: 1.25,
  }),
  medium: Object.freeze({
    bendV: 0.032,
    bendH: 0.022,
    shapeKeep: 0.01,
    aeroDrag: 0.038,
    windMult: 1.0,
    damp: 0.938,
    dampMax: 0.982,
    flutterMult: 0.85,
  }),
  heavy: Object.freeze({
    bendV: 0.065,
    bendH: 0.04,
    shapeKeep: 0.02,
    aeroDrag: 0.055,
    windMult: 0.58,
    damp: 0.905,
    dampMax: 0.968,
    flutterMult: 0.12,
  }),
});

// Expressiveness / kinetic intensity tiers (orthogonal to fabric material).
// Higher tiers unlock inertial follow-through, traveling S-waves, leg-kick
// momentum, and lower linear damping while enforcing constraint velocity damping,
// quadratic air drag, and per-substep speed clamps for rock-solid stability.
export const CLOTH_INTENSITY_PRESETS = Object.freeze({
  subtle: Object.freeze({
    windBoost: 1.0,
    rippleAmp: 0.22,
    rippleSpeed: 0.75,
    dampTarget: 0.0,
    carryMult: 1.0,
    kickTransfer: 0.2,
    shapeKeepMult: 1.0,
    bendMult: 1.0,
    hoopMult: 1.0,
    flutterMult: 0.85,
    followBoost: 1.0,
    maxSpeed: 5.5,
    smoothAlpha: 0.24,
  }),
  standard: Object.freeze({
    windBoost: 1.5,
    rippleAmp: 0.48,
    rippleSpeed: 0.95,
    dampTarget: 0.42,
    carryMult: 0.65,
    kickTransfer: 0.34,
    shapeKeepMult: 0.58,
    bendMult: 0.84,
    hoopMult: 0.84,
    flutterMult: 1.15,
    followBoost: 1.06,
    maxSpeed: 6.8,
    smoothAlpha: 0.19,
  }),
  lively: Object.freeze({
    windBoost: 2.05,
    rippleAmp: 0.74,
    rippleSpeed: 1.15,
    dampTarget: 0.7,
    carryMult: 0.44,
    kickTransfer: 0.46,
    shapeKeepMult: 0.32,
    bendMult: 0.68,
    hoopMult: 0.7,
    flutterMult: 1.45,
    followBoost: 1.12,
    maxSpeed: 8.2,
    smoothAlpha: 0.15,
  }),
  dramatic: Object.freeze({
    windBoost: 2.65,
    rippleAmp: 0.95,
    rippleSpeed: 1.35,
    dampTarget: 0.86,
    carryMult: 0.3,
    kickTransfer: 0.52,
    shapeKeepMult: 0.18,
    bendMult: 0.58,
    hoopMult: 0.62,
    flutterMult: 1.75,
    followBoost: 1.18,
    maxSpeed: 9.2,
    smoothAlpha: 0.13,
  }),
});

const ROLE_DEFAULT_FABRIC = Object.freeze({
  hair: "light",
  sash: "light",
  sleeve: "light",
  cape: "medium",
  shawl: "medium",
  skirt: "medium",
  "coat-tail": "medium",
  tabard: "heavy",
  apron: "heavy",
});

const ROLE_WIND_SCALE = Object.freeze({
  cape: 1.25,
  shawl: 1.1,
  sash: 1.15,
  hair: 0.56,
  "coat-tail": 1.0,
  sleeve: 0.62,
  skirt: 1.0,
  tabard: 1.15,
  apron: 1.05,
});

const isLowerBodyRole = (role) =>
  role === "skirt" ||
  role === "coat-tail" ||
  role === "apron" ||
  role === "tabard" ||
  role === "sash";

// Matches foliage-wind.ts 2D advected gust noise so trees and cloth pulse in sync.
function windHash2(x, y) {
  const s = Math.sin(x * 127.1 + y * 311.7) * 43758.5453;
  return s - Math.floor(s);
}
function windNoise2(x, y) {
  const cx = Math.floor(x);
  const cy = Math.floor(y);
  const fx = x - cx;
  const fy = y - cy;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const a = windHash2(cx, cy);
  const b = windHash2(cx + 1, cy);
  const c = windHash2(cx, cy + 1);
  const d = windHash2(cx + 1, cy + 1);
  return a + (b - a) * ux + (c + (d - c) * ux - (a + (b - a) * ux)) * uy;
}
function sampleGlobalGust(wx, wz, dirX, dirZ, time, speed, noiseScale) {
  const t = time * speed;
  const ax = (wx - dirX * t * 1.5) * noiseScale;
  const az = (wz - dirZ * t * 1.5) * noiseScale;
  return (
    0.7 * windNoise2(ax, az) +
    0.3 * windNoise2(ax * 2.03 + 11.7, az * 2.03 + 5.2)
  );
}

function sameMatrix(a, b) {
  const ae = a.elements;
  const be = b.elements;
  for (let i = 0; i < 16; i++) {
    if (Math.abs(ae[i] - be[i]) >= 1e-4) return false;
  }
  return true;
}

function sameSkeleton(a, b) {
  if (a === b) return true;
  if (!a || !b || a.bones.length !== b.bones.length) return false;
  for (let i = 0; i < a.bones.length; i++) {
    if (
      a.bones[i] !== b.bones[i] ||
      !sameMatrix(a.boneInverses[i], b.boneInverses[i])
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Update ancestor world matrices AND traverse descendants via updateMatrixWorld(true)
 * so SkinnedMesh.prototype.updateMatrixWorld keeps bindMatrixInverse synchronized with
 * matrixWorld (Object3D.updateWorldMatrix skips SkinnedMesh.bindMatrixInverse).
 */
function updateHierarchyWorldMatrices(root) {
  root.updateWorldMatrix(true, false);
  root.updateMatrixWorld(true);
}

/**
 * Collect compatible SkinnedMeshes belonging to the character's primary biped skeleton
 * and build a read-only virtual BufferGeometry for bind-space cloth analysis.
 * Never mutates the scene graph.
 */
function buildVirtualAnalysisMesh(root) {
  const allSkinned = [];
  root.traverse((node) => {
    if (node.isSkinnedMesh && node.skeleton?.bones?.length && node.geometry) {
      allSkinned.push(node);
    }
  });
  if (!allSkinned.length) {
    return { error: "no-skinned-mesh" };
  }

  // Pick the primary biped skeleton containing core bones (Hip, Head, L_Thigh, R_Thigh).
  const hasCoreBones = (skel) => {
    const names = new Set(skel.bones.map((b) => b.name));
    return (
      names.has("Hip") &&
      names.has("Head") &&
      names.has("L_Thigh") &&
      names.has("R_Thigh")
    );
  };
  const first = allSkinned.find((m) => hasCoreBones(m.skeleton));
  if (!first) {
    return { error: "missing-bind-frame" };
  }
  updateHierarchyWorldMatrices(root);

  // Only include meshes sharing the primary skeleton & bind space (ignores held props/weapons).
  const compatible = [];
  for (const m of allSkinned) {
    if (
      sameSkeleton(m.skeleton, first.skeleton) &&
      sameMatrix(m.matrixWorld, first.matrixWorld) &&
      sameMatrix(m.bindMatrix, first.bindMatrix) &&
      m.bindMode === first.bindMode
    ) {
      if (isMeshClothAttached(m)) {
        return { error: "already-attached" };
      }
      compatible.push(m);
    }
  }
  if (!compatible.length) {
    return { error: "incompatible-binding" };
  }

  const parts = [];
  let totalVerts = 0;
  let totalIndices = 0;
  let hasNormal = true;
  for (const m of compatible) {
    const g = m.geometry;
    const pos = g.attributes?.position;
    const si = g.attributes?.skinIndex;
    const sw = g.attributes?.skinWeight;
    if (!pos || !si || !sw || pos.count === 0) continue;
    if (si.count !== pos.count || sw.count !== pos.count) continue;
    const count = g.index?.count ?? pos.count;
    if (count < 3 || count % 3 !== 0) continue;
    if (!g.attributes.normal || g.attributes.normal.count !== pos.count) {
      hasNormal = false;
    }
    parts.push({
      id: parts.length,
      name: m.name,
      mesh: m,
      offset: totalVerts,
      vertices: pos.count,
      start: totalIndices,
      count,
    });
    totalVerts += pos.count;
    totalIndices += count;
  }
  if (!parts.length || totalVerts < 24) {
    return { error: "incompatible-binding" };
  }

  const posArr = new Float32Array(totalVerts * 3);
  const normArr = hasNormal ? new Float32Array(totalVerts * 3) : null;
  const siArr = new Uint16Array(totalVerts * 4);
  const swArr = new Float32Array(totalVerts * 4);
  const partArr = new Uint16Array(totalVerts);
  const indexArr =
    totalVerts > 65535
      ? new Uint32Array(totalIndices)
      : new Uint16Array(totalIndices);

  let idxCursor = 0;
  for (const part of parts) {
    const g = part.mesh.geometry;
    const pos = g.attributes.position;
    const norm = g.attributes.normal;
    const si = g.attributes.skinIndex;
    const sw = g.attributes.skinWeight;
    const n = part.vertices;
    const off = part.offset;
    for (let i = 0; i < n; i++) {
      const o3 = (off + i) * 3;
      posArr[o3] = pos.getX(i);
      posArr[o3 + 1] = pos.getY(i);
      posArr[o3 + 2] = pos.getZ(i);
      if (normArr && norm) {
        normArr[o3] = norm.getX(i);
        normArr[o3 + 1] = norm.getY(i);
        normArr[o3 + 2] = norm.getZ(i);
      }
      const o4 = (off + i) * 4;
      siArr[o4] = si.getX(i);
      siArr[o4 + 1] = si.getY(i);
      siArr[o4 + 2] = si.getZ(i);
      siArr[o4 + 3] = si.getW(i);
      swArr[o4] = sw.getX(i);
      swArr[o4 + 1] = sw.getY(i);
      swArr[o4 + 2] = sw.getZ(i);
      swArr[o4 + 3] = sw.getW(i);
      partArr[off + i] = part.id;
    }
    const srcIdx = g.index;
    for (let i = 0; i < part.count; i++) {
      indexArr[idxCursor++] = off + (srcIdx ? srcIdx.getX(i) : i);
    }
  }

  const virtualGeo = new THREE.BufferGeometry();
  virtualGeo.setAttribute("position", new THREE.BufferAttribute(posArr, 3));
  if (normArr) {
    virtualGeo.setAttribute("normal", new THREE.BufferAttribute(normArr, 3));
  }
  virtualGeo.setAttribute("skinIndex", new THREE.BufferAttribute(siArr, 4));
  virtualGeo.setAttribute("skinWeight", new THREE.BufferAttribute(swArr, 4));
  virtualGeo.setAttribute("partId", new THREE.BufferAttribute(partArr, 1));
  virtualGeo.setIndex(new THREE.BufferAttribute(indexArr, 1));

  // Lightweight virtual mesh reference (never added to scene graph).
  const analysisMesh = {
    geometry: virtualGeo,
    skeleton: first.skeleton,
    matrixWorld: first.matrixWorld,
    bindMatrix: first.bindMatrix,
    bindMatrixInverse: first.bindMatrixInverse,
    bindMode: first.bindMode,
  };

  return {
    analysisMesh,
    first,
    parts,
    virtualGeo,
    origSI: siArr,
    origSW: swArr,
  };
}

/**
 * Pure read-only cloth region discovery for offline/worker character pre-analysis.
 * Uses the exact same bind-pose restoration and geometric classifier as createClothRig
 * without allocating overlays, panels, or modifying any scene mesh or material.
 */
export function analyzeClothRegions(root) {
  const built = buildVirtualAnalysisMesh(root);
  if (built.error) {
    return {
      ok: false,
      reason: built.error,
      biped: false,
      partCount: 0,
      parts: [],
      regions: [],
      rejected: [],
    };
  }

  const { analysisMesh, first, parts, virtualGeo } = built;
  const bones = first.skeleton.bones;
  const boneInverses = first.skeleton.boneInverses;
  const hip = bones.find((b) => b.name === "Hip");
  if (!hip || boneInverses.length !== bones.length) {
    virtualGeo.dispose();
    return {
      ok: false,
      reason: "missing-bind-frame",
      biped: false,
      partCount: parts.length,
      parts: [],
      regions: [],
      rejected: [],
    };
  }

  const savedLocal = bones.map((b) => ({
    p: b.position.clone(),
    q: b.quaternion.clone(),
    s: b.scale.clone(),
  }));
  const bindMeshWorld = first.matrixWorld.clone();
  const bindFrameMat = new THREE.Matrix4()
    .copy(first.bindMode === "detached" ? first.bindMatrix : first.matrixWorld)
    .multiply(first.bindMatrix.clone().invert());
  const boneIndexMap = new Map(bones.map((b, i) => [b, i]));
  const targetBindWorlds = bones.map((_, i) =>
    new THREE.Matrix4()
      .copy(boneInverses[i])
      .invert()
      .premultiply(bindFrameMat),
  );
  const parentInv = new THREE.Matrix4();
  const localMat = new THREE.Matrix4();

  try {
    for (let i = 0; i < bones.length; i++) {
      const b = bones[i];
      const pIdx = boneIndexMap.get(b.parent);
      const parentWorld =
        pIdx !== undefined
          ? targetBindWorlds[pIdx]
          : (b.parent?.matrixWorld ?? null);
      if (parentWorld) {
        parentInv.copy(parentWorld).invert();
        localMat.multiplyMatrices(parentInv, targetBindWorlds[i]);
      } else {
        localMat.copy(targetBindWorlds[i]);
      }
      localMat.decompose(b.position, b.quaternion, b.scale);
    }
    updateHierarchyWorldMatrices(root);

    const posAttr = analysisMesh.geometry.attributes.position;
    const bindBox = new THREE.Box3()
      .setFromBufferAttribute(posAttr)
      .applyMatrix4(bindMeshWorld);
    const boxHeight = bindBox.max.y - bindBox.min.y;
    if (!Number.isFinite(boxHeight) || boxHeight < 1e-4) {
      return {
        ok: false,
        reason: "missing-bind-frame",
        biped: true,
        partCount: parts.length,
        parts: [],
        regions: [],
        rejected: [],
      };
    }

    const detection = detectGarmentRegions(
      THREE,
      analysisMesh,
      bones,
      bindMeshWorld,
    );

    const regionVertexCount = (r) =>
      r.indices?.size ?? r.indices?.length ?? r.vertices ?? 0;

    const regionsByPart = new Map();
    for (const r of detection.regions) {
      const rParts = r.partIds ? [...r.partIds] : [r.partId];
      for (const pid of rParts) {
        const prev = regionsByPart.get(pid);
        if (!prev || regionVertexCount(r) > regionVertexCount(prev)) {
          regionsByPart.set(pid, r);
        }
      }
    }
    const rejectedByPart = new Map();
    for (const r of detection.rejected ?? []) {
      if (!rejectedByPart.has(r.partId)) rejectedByPart.set(r.partId, r);
    }

    const tmpPt = new V3();
    const partSummaries = parts.map((part) => {
      let minY = Infinity;
      let maxY = -Infinity;
      for (let i = 0; i < part.vertices; i++) {
        const vi = part.offset + i;
        tmpPt
          .set(posAttr.getX(vi), posAttr.getY(vi), posAttr.getZ(vi))
          .applyMatrix4(bindMeshWorld);
        if (tmpPt.y < minY) minY = tmpPt.y;
        if (tmpPt.y > maxY) maxY = tmpPt.y;
      }
      const yMinFrac = Number.isFinite(minY)
        ? Math.round(clamp((minY - bindBox.min.y) / boxHeight, 0, 1) * 100) /
          100
        : 0;
      const yMaxFrac = Number.isFinite(maxY)
        ? Math.round(clamp((maxY - bindBox.min.y) / boxHeight, 0, 1) * 100) /
          100
        : 1;
      const detected = regionsByPart.get(part.id);
      const rejected = rejectedByPart.get(part.id);
      return {
        partId: part.id,
        name: part.name || `part_${part.id}`,
        vertices: part.vertices,
        heightBand: [yMinFrac, yMaxFrac],
        detectedRole: detected?.role ?? null,
        host: detected?.host ?? null,
        confidence: detected?.confidence ?? null,
        rejectedReason: detected ? null : (rejected?.reason ?? null),
      };
    });

    const regions = detection.regions.map((r) => ({
      partId: r.partId,
      name: parts[r.partId]?.name || `part_${r.partId}`,
      role: r.role,
      host: String(r.host ?? "Hip"),
      confidence: String(r.confidence ?? "medium"),
      vertices: regionVertexCount(r) || (parts[r.partId]?.vertices ?? 0),
    }));

    const rejected = (detection.rejected ?? []).map((r) => ({
      partId: r.partId,
      name: parts[r.partId]?.name || `part_${r.partId}`,
      reason: String(r.reason ?? "rejected"),
      vertices: parts[r.partId]?.vertices ?? 0,
    }));

    return {
      ok: true,
      reason: regions.length ? null : "no-confident-region",
      biped: true,
      partCount: parts.length,
      parts: partSummaries,
      regions,
      rejected,
    };
  } finally {
    for (let i = 0; i < bones.length; i++) {
      bones[i].position.copy(savedLocal[i].p);
      bones[i].quaternion.copy(savedLocal[i].q);
      bones[i].scale.copy(savedLocal[i].s);
    }
    updateHierarchyWorldMatrices(root);
    virtualGeo.dispose();
  }
}

function segDistSq(p, a, b) {
  const abx = b.x - a.x;
  const aby = b.y - a.y;
  const abz = b.z - a.z;
  const apx = p.x - a.x;
  const apy = p.y - a.y;
  const apz = p.z - a.z;
  const len2 = abx * abx + aby * aby + abz * abz;
  let t = len2 > 1e-12 ? (apx * abx + apy * aby + apz * abz) / len2 : 0;
  t = clamp(t, 0, 1);
  const dx = apx - abx * t;
  const dy = apy - aby * t;
  const dz = apz - abz * t;
  return dx * dx + dy * dy + dz * dz;
}

/**
 * Create a production post-skin Verlet cloth rig on an arbitrary character Object3D.
 * Safely restores exact mathematical bind pose from boneInverses during analysis,
 * then restores live animated bone matrices immediately. Performs ZERO scene/mesh
 * mutations when no safe cloth region is detected.
 */
export function createClothRig(root, options = {}) {
  const setupStart = performance.now();
  const adhesion = Number.isFinite(options.adhesion)
    ? clamp(options.adhesion, 0.25, 2)
    : 1;
  const shareCapeLayers = options.shareCapeLayers !== false;
  const shadowSync = options.shadowSync !== false;
  const resolution = options.resolution ?? null;
  const roleOverrides = options.roleOverrides ?? null;
  const scaleGain = (gain) => clamp(gain * adhesion, 0, 1);

  const built = buildVirtualAnalysisMesh(root);
  if (built.error) {
    return {
      active: false,
      reason: built.error,
      regions: [],
      rejected: [],
      setupMs: performance.now() - setupStart,
      step() {},
      reset() {},
      clear() {},
      dispose() {},
    };
  }

  const { analysisMesh, first, parts, virtualGeo, origSI, origSW } = built;
  const bones = first.skeleton.bones;
  const boneInverses = first.skeleton.boneInverses;
  const jointNames = bones.map((b) => b.name);
  const hip = bones.find((b) => b.name === "Hip");
  if (!hip || boneInverses.length !== bones.length) {
    virtualGeo.dispose();
    return {
      active: false,
      reason: "missing-bind-frame",
      regions: [],
      rejected: [],
      setupMs: performance.now() - setupStart,
      step() {},
      reset() {},
      clear() {},
      dispose() {},
    };
  }

  // Temporarily restore exact mathematical bind pose from boneInverses onto
  // bone local TRS so getWorldPosition() / getWorldQuaternion() (which call
  // updateWorldMatrix) always read the true T-pose bind frame even when an
  // animation clip has already been evaluated on the skeleton.
  const savedLocal = bones.map((b) => ({
    p: b.position.clone(),
    q: b.quaternion.clone(),
    s: b.scale.clone(),
  }));
  const bindMeshWorld = first.matrixWorld.clone();
  const bindFrameMat = new THREE.Matrix4()
    .copy(first.bindMode === "detached" ? first.bindMatrix : first.matrixWorld)
    .multiply(first.bindMatrix.clone().invert());
  const boneIndexMap = new Map(bones.map((b, i) => [b, i]));
  const targetBindWorlds = bones.map((_, i) =>
    new THREE.Matrix4()
      .copy(boneInverses[i])
      .invert()
      .premultiply(bindFrameMat),
  );
  const parentInv = new THREE.Matrix4();
  const localMat = new THREE.Matrix4();

  let detection = null;
  const garmentPanels = [];
  const chains = [];
  const sleeveSheets = [];
  const garmentBindings = new Map();
  const regionStats = [];
  let overlay = null;
  let capsuleRig = [];
  let worldScale = 1;
  let bindFloorOffset = 0.025;
  let currentFloorY = 0.025;
  let overlayLayerPairsCount = 0;

  try {
    for (let i = 0; i < bones.length; i++) {
      const b = bones[i];
      const pIdx = boneIndexMap.get(b.parent);
      const parentWorld =
        pIdx !== undefined
          ? targetBindWorlds[pIdx]
          : (b.parent?.matrixWorld ?? null);
      if (parentWorld) {
        parentInv.copy(parentWorld).invert();
        localMat.multiplyMatrices(parentInv, targetBindWorlds[i]);
      } else {
        localMat.copy(targetBindWorlds[i]);
      }
      localMat.decompose(b.position, b.quaternion, b.scale);
    }
    updateHierarchyWorldMatrices(root);

    const hipBindWorld = hip.matrixWorld.clone();
    const hipBindPos = new V3().setFromMatrixPosition(hipBindWorld);
    const bindBox = new THREE.Box3()
      .setFromBufferAttribute(analysisMesh.geometry.attributes.position)
      .applyMatrix4(bindMeshWorld);
    const boxHeight = bindBox.max.y - bindBox.min.y;
    if (!Number.isFinite(boxHeight) || boxHeight < 1e-4) {
      return {
        active: false,
        reason: "missing-bind-frame",
        regions: [],
        rejected: [],
        setupMs: performance.now() - setupStart,
        step() {},
        reset() {},
        clear() {},
        dispose() {},
      };
    }
    worldScale = Math.max(0.2, boxHeight);
    const bindRootY = root.getWorldPosition(new V3()).y;
    bindFloorOffset = bindBox.min.y - bindRootY + 0.025 * worldScale;
    currentFloorY = bindRootY + bindFloorOffset;

    let layerFrame = null;
    {
      const headBone = bones.find((b) => b.name === "Head");
      const lThigh = bones.find((b) => b.name === "L_Thigh");
      const rThigh = bones.find((b) => b.name === "R_Thigh");
      if (headBone && lThigh && rThigh) {
        const headW = headBone.getWorldPosition(new V3());
        const upW = headW.clone().sub(hipBindPos).normalize();
        const sideW = rThigh
          .getWorldPosition(new V3())
          .sub(lThigh.getWorldPosition(new V3()));
        sideW.addScaledVector(upW, -sideW.dot(upW)).normalize();
        const backW = new V3().crossVectors(sideW, upW).normalize();
        const eyeBone = bones.find((b) => b.name === "L_Eye");
        if (
          eyeBone &&
          eyeBone.getWorldPosition(new V3()).sub(headW).dot(backW) > 0
        ) {
          backW.negate();
        }
        const meshInv = bindMeshWorld.clone().invert();
        const hipLocal = hipBindPos.clone().applyMatrix4(meshInv);
        const headLocal = headW.clone().applyMatrix4(meshInv);
        layerFrame = {
          hipLocal,
          upLocal: upW.clone().transformDirection(meshInv).normalize(),
          backLocal: backW.clone().transformDirection(meshInv).normalize(),
          span: headLocal.distanceTo(hipLocal),
        };
      }
    }

    const primaryGeo = parts[0]?.mesh?.geometry;
    const partSig = `${parts.map((p) => `${p.mesh.geometry.uuid}:${p.vertices}`).join("|")}|b${bones.length}`;
    let geoBucket = primaryGeo ? detectionCache.get(primaryGeo) : null;
    if (geoBucket?.has(partSig)) {
      detection = geoBucket.get(partSig);
    } else {
      detection = detectGarmentRegions(
        THREE,
        analysisMesh,
        bones,
        bindMeshWorld,
      );
      if (primaryGeo) {
        if (!geoBucket) {
          geoBucket = new Map();
          detectionCache.set(primaryGeo, geoBucket);
        }
        geoBucket.set(partSig, detection);
      }
    }

    const resolveDims = (role) => ({
      columns:
        resolution?.columns ??
        (role === "cape"
          ? 8
          : role === "skirt"
            ? 12
            : role === "hair"
              ? 3
              : role === "sleeve"
                ? 6
                : 4),
      segments: resolution?.segments ?? (role === "hair" ? 6 : 5),
    });

    const autoPanels = [];
    const disabledParts = new Set();
    const consumedRegions = new Set();
    const detectedByPart = new Map();
    for (const r of detection.regions) {
      const rParts = r.partIds ? [...r.partIds] : [r.partId];
      for (const pid of rParts) {
        let arr = detectedByPart.get(pid);
        if (!arr) {
          arr = [];
          detectedByPart.set(pid, arr);
        }
        arr.push(r);
      }
    }
    if (roleOverrides && typeof roleOverrides === "object") {
      for (const [k, role] of Object.entries(roleOverrides)) {
        const pid = Number(k);
        if (!Number.isInteger(pid) || pid < 0 || pid >= parts.length) continue;
        if (!role || role === "none") {
          disabledParts.add(pid);
          continue;
        }
        const dims = resolveDims(role);
        // Preserve verified geometric region masks & surface tracking whenever the
        // overridden part already has detected region(s); never throw away a safe
        // region mask or an unrelated anatomical zone (e.g. sleeve + skirt on same part).
        const existingForPart = detectedByPart.get(pid) ?? [];
        const matchingRoleRegions = existingForPart.filter(
          (r) => r.role === role,
        );
        if (matchingRoleRegions.length > 0) {
          for (const region of matchingRoleRegions) {
            if (consumedRegions.has(region)) continue;
            consumedRegions.add(region);
            const builtPanels = makeGarmentPanels(
              THREE,
              analysisMesh,
              bones,
              bindMeshWorld,
              region.partId,
              region.role,
              { ...dims, region, panelIndex: autoPanels.length },
            );
            for (const panel of builtPanels) {
              autoPanels.push({ panel, region });
            }
          }
          continue;
        }
        const isRoleZoneCompatible = (targetRole, region) => {
          const host = String(region.host ?? "");
          if (targetRole === "hair")
            return host === "Head" || region.role === "hair";
          if (targetRole === "sleeve")
            return /Forearm|Upperarm/.test(host) || region.role === "sleeve";
          if (targetRole === "cape" || targetRole === "shawl")
            return (
              /Spine|Clavicle/.test(host) ||
              region.role === "cape" ||
              region.role === "shawl" ||
              region.role === "coat-tail" ||
              region.role === "skirt"
            );
          return (
            isLowerBodyRole(targetRole) &&
            (isLowerBodyRole(region.role) ||
              /Hip|Thigh|Pelvis|Waist/.test(host))
          );
        };
        const compatibleForPart = existingForPart.filter(
          (r) => !consumedRegions.has(r) && isRoleZoneCompatible(role, r),
        );
        if (compatibleForPart.length > 0) {
          for (const r of compatibleForPart) consumedRegions.add(r);
          const primary = compatibleForPart.reduce((best, cur) =>
            (cur.indices?.size ?? 0) > (best.indices?.size ?? 0) ? cur : best,
          );
          const relabeled = {
            ...primary,
            role,
            sourceRole: primary.role,
            confidence: "override",
          };
          const relabelDims =
            primary.role === "skirt" && isLowerBodyRole(role)
              ? resolveDims("skirt")
              : dims;
          const builtPanels = makeGarmentPanels(
            THREE,
            analysisMesh,
            bones,
            bindMeshWorld,
            pid,
            role,
            {
              ...relabelDims,
              region: relabeled,
              panelIndex: autoPanels.length,
            },
          );
          for (const panel of builtPanels) {
            autoPanels.push({ panel, region: relabeled });
          }
          continue;
        }
        if (existingForPart.length > 0) {
          // Part already has detected region(s) in an incompatible anatomical zone
          // (e.g. overriding a Hip sash or Spine02 cape with "sleeve"); skip unsafe cross-zone forcing.
          for (const r of existingForPart) consumedRegions.add(r);
          continue;
        }
        // Never fall back to maskless whole-part panels when the part was explicitly
        // rejected as split trouser tubes, or on an unsegmented single-mesh character
        // where part 0 is the entire body (head, torso, legs, boots).
        const rejectedAsTrousers =
          isLowerBodyRole(role) &&
          (detection.rejected ?? []).some(
            (r) => r.partId === pid && r.reason === "split-trouser-tubes",
          );
        if (rejectedAsTrousers || parts.length === 1) {
          continue;
        }
        const builtPanels = makeGarmentPanels(
          THREE,
          analysisMesh,
          bones,
          bindMeshWorld,
          pid,
          role,
          { ...dims, panelIndex: autoPanels.length },
        );
        for (const panel of builtPanels) {
          autoPanels.push({
            panel,
            region: {
              partId: pid,
              role,
              host: panel.strand[0]?.anchorBone?.name ?? "Hip",
              confidence: "override",
              seam: new Set(),
            },
          });
        }
      }
    }

    for (const region of detection.regions) {
      if (disabledParts.has(region.partId) || consumedRegions.has(region)) {
        continue;
      }
      const dims = resolveDims(region.role);
      const builtPanels = makeGarmentPanels(
        THREE,
        analysisMesh,
        bones,
        bindMeshWorld,
        region.partId,
        region.role,
        { ...dims, region, panelIndex: autoPanels.length },
      );
      for (const panel of builtPanels) {
        autoPanels.push({ panel, region });
      }
    }

    for (const { panel, region } of autoPanels) {
      for (const binding of panel.bindings.values()) {
        binding.gain = scaleGain(binding.gain);
      }
      panel.softOverlay = true;
      for (const ch of panel.strand) ch.softOverlay = true;
      garmentPanels.push(panel);
      chains.push(...panel.strand);
      sleeveSheets.push(panel);
      for (const [i, binding] of panel.bindings) {
        garmentBindings.set(i, { ...binding, garmentRole: region.role });
      }
      regionStats.push(
        Object.freeze({
          partId: region.partId,
          ...(region.partIds ? { partIds: [...region.partIds] } : {}),
          role: region.role,
          host: region.host,
          confidence: region.confidence,
          vertices: panel.bindings.size,
          chains: panel.strand.length,
          ...(panel.hemArc !== undefined
            ? { hemArc: panel.hemArc, closed: Boolean(panel.closed) }
            : {}),
        }),
      );
    }

    if (!chains.length) {
      return {
        active: false,
        reason: detection.reason || "no-confident-region",
        regions: [],
        rejected: detection.rejected ?? [],
        setupMs: performance.now() - setupStart,
        step() {},
        reset() {},
        clear() {},
        dispose() {},
      };
    }

    // Prepare 2-hop bending rest lengths and body collision capsules in bind space.
    for (const sheet of sleeveSheets) prepareSheetPhysics(sheet);
    const clothParts = new Set();
    for (const r of regionStats) {
      clothParts.add(r.partId);
      if (r.partIds) {
        for (const p of r.partIds) clothParts.add(p);
      }
    }
    const legRadii = measureLegRadii(
      analysisMesh,
      bones,
      jointNames,
      origSI,
      origSW,
      bindMeshWorld,
      worldScale,
      garmentBindings,
      clothParts,
    );
    capsuleRig = buildBodyCapsuleRig(
      analysisMesh,
      bones,
      jointNames,
      origSI,
      origSW,
      bindMeshWorld,
      hipBindPos,
      worldScale,
      legRadii,
      garmentBindings,
      clothParts,
      chains,
      sleeveSheets,
    );

    const overlayLayerPairs = shareCapeLayers
      ? garmentPanels
          .filter((p) => p.role === "cape" || p.role === "shawl")
          .flatMap((panel) =>
            pairCapeLayers(analysisMesh.geometry, panel.bindings, layerFrame),
          )
      : [];
    overlayLayerPairsCount = overlayLayerPairs.length;

    overlay = createSoftOverlay(
      THREE,
      analysisMesh,
      parts,
      garmentPanels,
      overlayLayerPairs,
      { shadowSync },
    );
    if (!overlay) {
      return {
        active: false,
        reason: "unsupported-material",
        regions: [],
        rejected: detection.rejected ?? [],
        setupMs: performance.now() - setupStart,
        step() {},
        reset() {},
        clear() {},
        dispose() {},
      };
    }
  } finally {
    // Always restore live animated bone local TRS and release virtual geometry.
    for (let i = 0; i < bones.length; i++) {
      const s = savedLocal[i];
      bones[i].position.copy(s.p);
      bones[i].quaternion.copy(s.q);
      bones[i].scale.copy(s.s);
    }
    updateHierarchyWorldMatrices(root);
    virtualGeo.dispose();
  }

  // ---- Simulation State ----
  let windPitch = 0;
  let clothMass = 1;
  let windAmp = 0;
  let windDirection = 0;
  let windGust = 0.25;
  let windRate = 0.18;
  let windPhase = 0;
  let ripplePhase = 0;
  let windNoise = 0.4;
  let flutterScale = 1;
  let gravityScale = 1;
  let activeCapeShear = 0.035;
  let capeMinWidth = 0.45;
  let capeAlongWidth = 0.32;
  let bodyCollisionOn = true;
  let collisionScale = 1;
  let collisionHorizontalScale = 1;
  let anchorCarry = 0.72;
  let overlayFollow = 1;
  let fabricOverride = "auto";
  let intensityTier = CLOTH_INTENSITY_PRESETS.dramatic;
  let acc = 0;
  let lodBlend = 1;
  let lodFrame = 0;
  let lodFrozen = false;
  let culledPause = false;
  let disposed = false;

  const capAx = new Float32Array(MAX_CAPS);
  const capAy = new Float32Array(MAX_CAPS);
  const capAz = new Float32Array(MAX_CAPS);
  const capAbx = new Float32Array(MAX_CAPS);
  const capAby = new Float32Array(MAX_CAPS);
  const capAbz = new Float32Array(MAX_CAPS);
  const capRawAbx = new Float32Array(MAX_CAPS);
  const capRawAby = new Float32Array(MAX_CAPS);
  const capRawAbz = new Float32Array(MAX_CAPS);
  const capRawInvLen2 = new Float32Array(MAX_CAPS);
  const capInvLen2 = new Float32Array(MAX_CAPS);
  const capRA = new Float32Array(MAX_CAPS);
  const capRB = new Float32Array(MAX_CAPS);
  const capRMaxSq = new Float32Array(MAX_CAPS);
  const capIsArm = new Uint8Array(MAX_CAPS);
  const capIsLeg = new Uint8Array(MAX_CAPS);
  let capCount = 0;
  let capInvH = 1;
  let capHScale = 1;
  let capMaxPush = 0.025;

  const _v1 = new V3();
  const _aPos = new V3();
  const _aq = new THREE.Quaternion();
  const _aScale = new V3();
  const _q = new THREE.Quaternion();
  const _smp = new V3();
  const _capeSide = new V3();
  const _capeBack = new V3();
  const _capeQ = new THREE.Quaternion();
  const _capeOrigin = new V3();

  const windField = (x, t) =>
    0.62 * Math.sin(t * 1.15 + x * 6.8) +
    0.28 * Math.sin(t * 2.45 - x * 11.4) +
    0.1 * Math.sin(t * 4.2 + x * 17.8);

  function presetForChain(ch) {
    if (fabricOverride !== "auto" && CLOTH_FABRIC_PRESETS[fabricOverride]) {
      return CLOTH_FABRIC_PRESETS[fabricOverride];
    }
    const key = ROLE_DEFAULT_FABRIC[ch.garmentRole ?? "cape"] ?? "medium";
    return CLOTH_FABRIC_PRESETS[key];
  }

  function buildCapsules() {
    capCount = 0;
    root.getWorldPosition(_aPos);
    currentFloorY = _aPos.y + bindFloorOffset;
    if (!bodyCollisionOn) return;
    capHScale = collisionHorizontalScale;
    capInvH = 1 / capHScale;
    const margin = COLLIDE_MARGIN * worldScale;
    capMaxPush = 0.025 * worldScale;
    for (let i = 0; i < capsuleRig.length; i++) {
      const c = capsuleRig[i];
      c.a.setFromMatrixPosition(c.from.matrixWorld);
      c.b.setFromMatrixPosition(c.to.matrixWorld);
      if (capCount < MAX_CAPS) {
        const idx = capCount++;
        const ax = c.a.x;
        const ay = c.a.y;
        const az = c.a.z;
        const rawAbx = c.b.x - ax;
        const rawAby = c.b.y - ay;
        const rawAbz = c.b.z - az;
        const rawLen2 = rawAbx * rawAbx + rawAby * rawAby + rawAbz * rawAbz;
        const abx = rawAbx * capInvH;
        const aby = rawAby;
        const abz = rawAbz * capInvH;
        const len2 = abx * abx + aby * aby + abz * abz;
        const rA = (c.rA ?? c.r) * collisionScale + margin;
        const rB = (c.rB ?? c.r) * collisionScale + margin;
        const rMax = rA > rB ? rA : rB;
        capAx[idx] = ax;
        capAy[idx] = ay;
        capAz[idx] = az;
        capAbx[idx] = abx;
        capAby[idx] = aby;
        capAbz[idx] = abz;
        capRawAbx[idx] = rawAbx;
        capRawAby[idx] = rawAby;
        capRawAbz[idx] = rawAbz;
        capRawInvLen2[idx] = rawLen2 > 1e-12 ? 1 / rawLen2 : 0;
        capInvLen2[idx] = len2 > 1e-12 ? 1 / len2 : 0;
        capRA[idx] = rA;
        capRB[idx] = rB;
        capRMaxSq[idx] = rMax * rMax;
        capIsArm[idx] = c.region === "arm" ? 1 : 0;
        capIsLeg[idx] = c.region === "leg" ? 1 : 0;
      }
    }
  }

  function collideCapsules(p, prev = null, skipArms = false) {
    let px = p.x;
    let py = p.y;
    let pz = p.z;
    const invH = capInvH;
    const hScale = capHScale;
    const maxPush = capMaxPush;
    for (let i = 0; i < capCount; i++) {
      if (skipArms && capIsArm[i]) continue;
      const apx = (px - capAx[i]) * invH;
      const apy = py - capAy[i];
      const apz = (pz - capAz[i]) * invH;
      const abx = capAbx[i];
      const aby = capAby[i];
      const abz = capAbz[i];
      const invLen2 = capInvLen2[i];
      let t = invLen2 > 0 ? (apx * abx + apy * aby + apz * abz) * invLen2 : 0;
      if (t < 0) t = 0;
      else if (t > 1) t = 1;
      let dx = apx - abx * t;
      let dy = apy - aby * t;
      let dz = apz - abz * t;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 >= capRMaxSq[i]) continue;
      const rr = capRA[i] + (capRB[i] - capRA[i]) * t;
      if (d2 >= rr * rr) continue;
      const d = Math.sqrt(d2);
      if (d < 1e-6) {
        dx = 1;
        dy = 0;
        dz = 0;
        if (invLen2 > 0) {
          const proj = abx * invLen2;
          dx -= abx * proj;
          dy -= aby * proj;
          dz -= abz * proj;
          if (dx * dx + dy * dy + dz * dz < 1e-8) {
            const pzProj = abz * invLen2;
            dx = -abx * pzProj;
            dy = -aby * pzProj;
            dz = 1 - abz * pzProj;
          }
        }
        const invN = 1 / (Math.hypot(dx, dy, dz) || 1);
        dx *= invN;
        dy *= invN;
        dz *= invN;
      } else {
        const invD = 1 / d;
        dx *= invD;
        dy *= invD;
        dz *= invD;
      }
      let push = (rr - d) * 0.72;
      if (push > maxPush) push = maxPush;
      const ox = dx * push * hScale;
      const oy = dy * push;
      const oz = dz * push * hScale;
      px += ox;
      py += oy;
      pz += oz;
      if (prev) {
        const prevCarry = 1 - intensityTier.kickTransfer;
        prev.x += ox * prevCarry;
        prev.y += oy * prevCarry;
        prev.z += oz * prevCarry;
        const vx = px - prev.x;
        const vy = py - prev.y;
        const vz = pz - prev.z;
        const vn = vx * dx + vy * dy + vz * dz;
        if (vn < 0) {
          prev.x += dx * vn * 0.72;
          prev.y += dy * vn * 0.72;
          prev.z += dz * vn * 0.72;
        }
      }
    }
    if (py < currentFloorY) {
      py = currentFloorY;
      if (prev && prev.y > py) prev.y = py + (prev.y - py) * 0.25;
    }
    p.x = px;
    p.y = py;
    p.z = pz;
  }

  function collideHoopSamples() {
    for (const { strand, closed, role } of sleeveSheets) {
      const skipArms = isLowerBodyRole(role) || role === "sleeve";
      const nCols = strand.length;
      const pairCount = closed ? nCols : nCols - 1;
      for (let k = 0; k < pairCount; k++) {
        const a = strand[k];
        const b = strand[(k + 1) % nCols];
        for (let m = 1; m <= a.segCount; m++) {
          const am = a.p[m];
          const bm = b.p[m];
          const mx = (am.x + bm.x) * 0.5;
          const my = (am.y + bm.y) * 0.5;
          const mz = (am.z + bm.z) * 0.5;
          _smp.set(mx, my, mz);
          collideCapsules(_smp, null, skipArms);
          const dx = _smp.x - mx;
          const dy = _smp.y - my;
          const dz = _smp.z - mz;
          if (dx * dx + dy * dy + dz * dz > 1e-12) {
            const hx = dx * 0.5;
            const hy = dy * 0.5;
            const hz = dz * 0.5;
            am.x += hx;
            am.y += hy;
            am.z += hz;
            bm.x += hx;
            bm.y += hy;
            bm.z += hz;
          }
          if (m === a.segCount) continue;
          const am1 = a.p[m + 1];
          const bm1 = b.p[m + 1];
          const qx = (am.x + bm.x + am1.x + bm1.x) * 0.25;
          const qy = (am.y + bm.y + am1.y + bm1.y) * 0.25;
          const qz = (am.z + bm.z + am1.z + bm1.z) * 0.25;
          _smp.set(qx, qy, qz);
          collideCapsules(_smp, null, skipArms);
          const qdx = _smp.x - qx;
          const qdy = _smp.y - qy;
          const qdz = _smp.z - qz;
          if (qdx * qdx + qdy * qdy + qdz * qdz > 1e-12) {
            const cx = qdx * 0.25;
            const cy = qdy * 0.25;
            const cz = qdz * 0.25;
            am.x += cx;
            am.y += cy;
            am.z += cz;
            bm.x += cx;
            bm.y += cy;
            bm.z += cz;
            am1.x += cx;
            am1.y += cy;
            am1.z += cz;
            bm1.x += cx;
            bm1.y += cy;
            bm1.z += cz;
          }
        }
      }
    }
  }

  // Signed leg-envelope barrier: prevents skirts, robes, and wide hakama walls
  // from tunneling through a forward-striding shin/thigh under strong headwinds
  // (which otherwise leaves a detached bare shin standing in front of the cloth),
  // while leaving outward/downwind billowing completely unrestricted.
  function projectLegEnvelopeNode(
    p,
    prev,
    base,
    isClosed,
    maxBaseDist,
    maxPush,
    yPadLo,
    yPadHi,
    minShinClear,
  ) {
    let bestCap = -1;
    let bestDist = maxBaseDist;
    let bestOx = 0;
    let bestOy = 0;
    let bestOz = 0;
    for (let i = 0; i < capCount; i++) {
      if (!capIsLeg[i]) continue;
      const ay = capAy[i];
      const by = ay + capRawAby[i];
      const minY = ay < by ? ay : by;
      const maxY = ay > by ? ay : by;
      if (base.y < minY - yPadLo || base.y > maxY + yPadHi) continue;
      const abx = capRawAbx[i];
      const aby = capRawAby[i];
      const abz = capRawAbz[i];
      const invL2 = capRawInvLen2[i];
      const bpx = base.x - capAx[i];
      const bpy = base.y - ay;
      const bpz = base.z - capAz[i];
      let tb = invL2 > 0 ? (bpx * abx + bpy * aby + bpz * abz) * invL2 : 0;
      if (tb < 0) tb = 0;
      else if (tb > 1) tb = 1;
      const ox = bpx - abx * tb;
      const oy = bpy - aby * tb;
      const oz = bpz - abz * tb;
      const db = Math.sqrt(ox * ox + oy * oy + oz * oz);
      if (db > 1e-4 && db < bestDist) {
        bestDist = db;
        bestCap = i;
        bestOx = ox;
        bestOy = oy;
        bestOz = oz;
      }
    }
    if (bestCap < 0) return;

    const invDb = 1 / bestDist;
    const nx = bestOx * invDb;
    const ny = bestOy * invDb;
    const nz = bestOz * invDb;

    const abx = capRawAbx[bestCap];
    const aby = capRawAby[bestCap];
    const abz = capRawAbz[bestCap];
    const invL2 = capRawInvLen2[bestCap];
    const apx = p.x - capAx[bestCap];
    const apy = p.y - capAy[bestCap];
    const apz = p.z - capAz[bestCap];
    let tp = invL2 > 0 ? (apx * abx + apy * aby + apz * abz) * invL2 : 0;
    if (tp < 0) tp = 0;
    else if (tp > 1) tp = 1;
    const rx = apx - abx * tp;
    const ry = apy - aby * tp;
    const rz = apz - abz * tp;

    const signed = rx * nx + ry * ny + rz * nz;
    const capR = capRA[bestCap] + (capRB[bestCap] - capRA[bestCap]) * tp;
    const minClear = Math.min(
      bestDist * 0.85,
      Math.max(capR * 1.12, minShinClear),
    );
    if (signed >= minClear) return;

    const latSq = Math.max(0, rx * rx + ry * ry + rz * rz - signed * signed);
    const lat = Math.sqrt(latSq);
    const fullCorridor = isClosed
      ? Math.max(minClear * 2.9, 0.16 * worldScale)
      : Math.max(minClear * 1.75, 0.095 * worldScale);
    const corridorW = 1 - smooth((lat - fullCorridor) / (fullCorridor * 0.6));
    if (corridorW <= 0.01) return;

    let push = (minClear - signed) * 0.88 * corridorW;
    if (push > maxPush) push = maxPush;
    const ox = nx * push;
    const oy = ny * push;
    const oz = nz * push;
    p.x += ox;
    p.y += oy;
    p.z += oz;
    if (prev) {
      prev.x += ox * 0.78;
      prev.y += oy * 0.78;
      prev.z += oz * 0.78;
      const vn =
        (p.x - prev.x) * nx + (p.y - prev.y) * ny + (p.z - prev.z) * nz;
      if (vn < 0) {
        prev.x += nx * vn * 0.75;
        prev.y += ny * vn * 0.75;
        prev.z += nz * vn * 0.75;
      }
    }
  }

  function enforceLegEnvelope() {
    if (!bodyCollisionOn || !capCount) return;
    const maxPush = 0.065 * worldScale;
    const yPadLo = 0.065 * worldScale;
    const yPadHi = 0.04 * worldScale;
    const minShinClear = 0.044 * worldScale;
    for (const sheet of sleeveSheets) {
      const role = sheet.role;
      if (!isLowerBodyRole(role) || role === "sash") continue;
      const isClosed = Boolean(sheet.closed);
      const maxBaseDist = (isClosed ? 0.28 : 0.19) * worldScale;
      const strand = sheet.strand;
      for (let k = 0; k < strand.length; k++) {
        const ch = strand[k];
        const sb = ch.surfaceBase;
        if (!sb) continue;
        for (let m = 1; m <= ch.segCount; m++) {
          projectLegEnvelopeNode(
            ch.p[m],
            ch.prev[m],
            sb[m],
            isClosed,
            maxBaseDist,
            maxPush,
            yPadLo,
            yPadHi,
            minShinClear,
          );
        }
      }
      if (isClosed && strand.length >= 3) {
        const nCols = strand.length;
        for (let k = 0; k < nCols; k++) {
          const chA = strand[k];
          const chB = strand[(k + 1) % nCols];
          if (!chA.surfaceBase || !chB.surfaceBase) continue;
          for (let m = 1; m <= chA.segCount; m++) {
            const am = chA.p[m];
            const bm = chB.p[m];
            const ba = chA.surfaceBase[m];
            const bb = chB.surfaceBase[m];
            _smp.set(
              (am.x + bm.x) * 0.5,
              (am.y + bm.y) * 0.5,
              (am.z + bm.z) * 0.5,
            );
            _v1.set(
              (ba.x + bb.x) * 0.5,
              (ba.y + bb.y) * 0.5,
              (ba.z + bb.z) * 0.5,
            );
            const oldX = _smp.x;
            const oldY = _smp.y;
            const oldZ = _smp.z;
            projectLegEnvelopeNode(
              _smp,
              null,
              _v1,
              true,
              maxBaseDist,
              maxPush,
              yPadLo,
              yPadHi,
              minShinClear,
            );
            const dx = (_smp.x - oldX) * 0.5;
            const dy = (_smp.y - oldY) * 0.5;
            const dz = (_smp.z - oldZ) * 0.5;
            if (dx * dx + dy * dy + dz * dz > 1e-12) {
              am.x += dx;
              am.y += dy;
              am.z += dz;
              bm.x += dx;
              bm.y += dy;
              bm.z += dz;
              chA.prev[m].x += dx * 0.72;
              chA.prev[m].y += dy * 0.72;
              chA.prev[m].z += dz * 0.72;
              chB.prev[m].x += dx * 0.72;
              chB.prev[m].y += dy * 0.72;
              chB.prev[m].z += dz * 0.72;
            }
          }
        }
      }
    }
  }

  function smoothHoop() {
    for (const { strand, shear, closed, role } of sleeveSheets) {
      // Wide sleeves rotate ~85 deg from horizontal T-pose when arms lower; diagonal shear
      // must stay free so the sleeve can fold vertically under gravity instead of sticking out.
      if (role === "sleeve") continue;
      const lowerBody = isLowerBodyRole(role);
      const nCols = strand.length;
      const pairCount = closed ? nCols : nCols - 1;
      for (let k = 0; k < pairCount; k++) {
        const chA = strand[k];
        const chB = strand[(k + 1) % nCols];
        const baseStiff = lowerBody
          ? Math.min(activeCapeShear, 0.045)
          : chA.isCapeBone
            ? activeCapeShear
            : 0.065;
        const stiff = Math.max(0.01, baseStiff * intensityTier.hoopMult);
        const pA = chA.p;
        const pB = chB.p;
        const qA = chA.prev;
        const qB = chB.prev;
        const shK = shear[k];
        for (let m = 0; m < chA.segCount; m++) {
          let a = pA[m];
          let b = pB[m + 1];
          let dx = b.x - a.x;
          let dy = b.y - a.y;
          let dz = b.z - a.z;
          let d = Math.sqrt(dx * dx + dy * dy + dz * dz);
          if (d >= 1e-9) {
            const c = ((d - shK[m][0]) / d) * stiff;
            const cx = dx * c;
            const cy = dy * c;
            const cz = dz * c;
            if (m !== 0) {
              a.x += cx;
              a.y += cy;
              a.z += cz;
              qA[m].x += cx * 0.65;
              qA[m].y += cy * 0.65;
              qA[m].z += cz * 0.65;
            }
            b.x -= cx;
            b.y -= cy;
            b.z -= cz;
            qB[m + 1].x -= cx * 0.65;
            qB[m + 1].y -= cy * 0.65;
            qB[m + 1].z -= cz * 0.65;
          }
          a = pA[m + 1];
          b = pB[m];
          dx = b.x - a.x;
          dy = b.y - a.y;
          dz = b.z - a.z;
          d = Math.sqrt(dx * dx + dy * dy + dz * dz);
          if (d >= 1e-9) {
            const c = ((d - shK[m][1]) / d) * stiff;
            const cx = dx * c;
            const cy = dy * c;
            const cz = dz * c;
            a.x += cx;
            a.y += cy;
            a.z += cz;
            qA[m + 1].x += cx * 0.65;
            qA[m + 1].y += cy * 0.65;
            qA[m + 1].z += cz * 0.65;
            if (m !== 0) {
              b.x -= cx;
              b.y -= cy;
              b.z -= cz;
              qB[m].x -= cx * 0.65;
              qB[m].y -= cy * 0.65;
              qB[m].z -= cz * 0.65;
            }
          }
        }
      }
    }
  }

  function keepCapeBehindNeck() {
    const neckDrop = 0.06 * worldScale;
    for (const sheet of sleeveSheets) {
      const { strand, backLocal, neckPlane, role } = sheet;
      if (!backLocal) continue;
      const host = sheet.barrierBone ?? strand[0].anchorBone;
      _capeBack.copy(backLocal).transformDirection(host.matrixWorld);
      _capeOrigin.setFromMatrixPosition(host.matrixWorld);
      const hasSide = Boolean(sheet.sideLocal);
      if (hasSide) {
        _capeSide.copy(sheet.sideLocal).transformDirection(host.matrixWorld);
      }
      const rearRest = sheet.rearRestBack;
      const halfW = sheet.shoulderHalfW ?? 0.15 * worldScale;
      const isHair = role === "hair";
      const isFullRearBarrier =
        Boolean(rearRest) && (isHair || role === "cape" || role === "shawl");
      for (const ch of strand) {
        let pushedAny = false;
        for (let m = 1; m <= ch.segCount; m++) {
          const fraction = m / ch.segCount;
          if (!isFullRearBarrier && fraction > 0.4) break;
          const p = ch.p[m];
          const prev = ch.prev[m];
          let limit;
          if (isFullRearBarrier) {
            const restB = rearRest[m] ?? neckPlane ?? 0.06 * worldScale;
            let bodyCorridor = 1;
            if (hasSide) {
              const lat = Math.abs(
                _v1.subVectors(p, _capeOrigin).dot(_capeSide),
              );
              bodyCorridor =
                1 -
                smooth(
                  (lat - halfW * 0.9) /
                    Math.max(0.055 * worldScale, halfW * 0.65),
                );
            }
            if (isHair) {
              // Long back hair stays behind the back surface inside shoulder width
              // and strictly behind the coronal shoulder plane even in crosswinds.
              const innerMin = Math.max(
                0.025 * worldScale,
                Math.min(restB * 0.78, 0.09 * worldScale),
              );
              const outerMin = Math.max(
                0.015 * worldScale,
                Math.min(restB * 0.35, 0.035 * worldScale),
              );
              limit = outerMin + (innerMin - outerMin) * bodyCorridor;
              if (m === 1) {
                limit = Math.max(
                  limit,
                  Math.min(restB * 0.85, 0.095 * worldScale),
                );
              }
            } else {
              // Back capes/shawls stay behind the torso inside shoulder width and
              // never flip forward over the chest under tailwinds.
              const innerMin = Math.max(
                0.025 * worldScale,
                Math.min(restB * 0.68, 0.08 * worldScale),
              );
              const outerMin = -0.015 * worldScale * fraction;
              limit = outerMin + (innerMin - outerMin) * bodyCorridor;
              if (fraction <= 0.4) {
                const neckLim =
                  Math.min(restB * 0.85, neckPlane ?? restB) -
                  neckDrop * smooth(fraction / 0.4);
                if (neckLim > limit) limit = neckLim;
              }
            }
          } else {
            limit = neckPlane - neckDrop * smooth(fraction / 0.4);
          }
          const d = _v1.subVectors(p, _capeOrigin).dot(_capeBack);
          if (d >= limit) continue;
          const push = limit - d;
          p.addScaledVector(_capeBack, push);
          prev.addScaledVector(_capeBack, push * 0.82);
          const inward = _v1.subVectors(p, prev).dot(_capeBack);
          if (inward < 0) prev.addScaledVector(_capeBack, inward * 0.82);
          pushedAny = true;
        }
        // Shorten any segment stretched by rear-barrier projection without re-entering.
        if (pushedAny) {
          const pts = ch.p;
          const prevs = ch.prev;
          const segLens = ch.segLengths;
          for (let i = 1; i <= ch.segCount; i++) {
            const a = pts[i - 1];
            const b = pts[i];
            const dx = b.x - a.x;
            const dy = b.y - a.y;
            const dz = b.z - a.z;
            const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
            const restLen = segLens[i - 1];
            if (d > restLen && d > 1e-9) {
              const corr = (d - restLen) / d;
              const cx = dx * corr;
              const cy = dy * corr;
              const cz = dz * corr;
              b.x -= cx;
              b.y -= cy;
              b.z -= cz;
              prevs[i].x -= cx * 0.72;
              prevs[i].y -= cy * 0.72;
              prevs[i].z -= cz * 0.72;
            }
          }
        }
      }
    }
  }

  function preserveCapeWidth() {
    const maxWidthPush = 0.012 * worldScale;
    for (const { strand, lateralLocal, lateralGaps } of sleeveSheets) {
      if (!lateralLocal || !lateralGaps || capeMinWidth <= 0) continue;
      strand[0].anchorBone.getWorldQuaternion(_capeQ);
      _capeSide.copy(lateralLocal).applyQuaternion(_capeQ);
      for (let pass = 0; pass < 4; pass++) {
        for (let j = 0; j < strand.length - 1; j++) {
          const k = pass % 2 ? strand.length - 2 - j : j;
          const a = strand[k];
          const b = strand[k + 1];
          for (let m = 1; m <= a.segCount; m++) {
            const gap = lateralGaps[k][m];
            if (gap <= 0) continue;
            const projected = _v1.subVectors(b.p[m], a.p[m]).dot(_capeSide);
            const push = Math.min(
              maxWidthPush,
              Math.max(0, gap * capeMinWidth - projected) * 0.38,
            );
            a.p[m].addScaledVector(_capeSide, -push);
            b.p[m].addScaledVector(_capeSide, push);
            a.prev[m].addScaledVector(_capeSide, -push * 0.72);
            b.prev[m].addScaledVector(_capeSide, push * 0.72);
          }
        }
      }
    }
  }

  function updateSheetNormals() {
    for (const sheet of sleeveSheets) {
      const strand = sheet.strand;
      const nCols = strand.length;
      if (nCols < 2) continue;
      const closed = Boolean(sheet.closed);
      for (let k = 0; k < nCols; k++) {
        const ch = strand[k];
        if (!ch.nx) continue;
        const kL = closed ? (k - 1 + nCols) % nCols : Math.max(0, k - 1);
        const kR = closed ? (k + 1) % nCols : Math.min(nCols - 1, k + 1);
        const pL = strand[kL].p;
        const pR = strand[kR].p;
        const pC = ch.p;
        const nSeg = ch.segCount;
        for (let m = 1; m <= nSeg; m++) {
          const mD = m < nSeg ? m + 1 : m;
          const tux = pR[m].x - pL[m].x;
          const tuy = pR[m].y - pL[m].y;
          const tuz = pR[m].z - pL[m].z;
          const tvx = pC[mD].x - pC[m - 1].x;
          const tvy = pC[mD].y - pC[m - 1].y;
          const tvz = pC[mD].z - pC[m - 1].z;
          const nx = tuy * tvz - tuz * tvy;
          const ny = tuz * tvx - tux * tvz;
          const nz = tux * tvy - tuy * tvx;
          const len2 = nx * nx + ny * ny + nz * nz;
          if (len2 > 1e-12) {
            const inv = 1 / Math.sqrt(len2);
            ch.nx[m] = nx * inv;
            ch.ny[m] = ny * inv;
            ch.nz[m] = nz * inv;
          } else {
            ch.nx[m] = 0;
            ch.ny[m] = 0;
            ch.nz[m] = 0;
          }
        }
      }
    }
  }

  function simulateStep(dt, time, skipHoopCollision = false) {
    const tier = intensityTier;
    windPhase =
      (windPhase + 2 * Math.PI * windRate * tier.rippleSpeed * dt) %
      (2 * Math.PI);
    ripplePhase =
      (ripplePhase + 2 * Math.PI * 0.52 * tier.rippleSpeed * dt) %
      (2 * Math.PI);
    const effWindAmp = Math.max(0, windAmp) * tier.windBoost;
    const baseWind =
      (9.6 * worldScale * Math.log1p(4 * effWindAmp)) / clothMass;
    const horizontal = Math.cos(windPitch);
    const vertical = Math.sin(windPitch);
    const windX = Math.cos(windDirection);
    const windZ = Math.sin(windDirection);
    const dt2 = dt * dt;
    const invDtScale = 1 / (worldScale * dt);
    const maxStepV = tier.maxSpeed * worldScale * dt;
    const maxStepVSq = maxStepV * maxStepV;
    const gravTerm = -GRAVITY * gravityScale * worldScale * dt2;
    const teleportSq = (0.65 * worldScale) ** 2;
    const effCarryBase = clamp(anchorCarry * tier.carryMult, 0.08, 1);
    const maxLagBase = (0.045 + 0.035 * tier.dampTarget) * worldScale;
    const linearDragFloor = 0.003 + 0.009 * (1 - tier.dampTarget);
    updateSheetNormals();
    for (const sheet of sleeveSheets) {
      if (!sheet._worldBack || !sheet.backLocal) continue;
      const host = sheet.barrierBone ?? sheet.strand[0].anchorBone;
      sheet._worldBack
        .copy(sheet.backLocal)
        .transformDirection(host.matrixWorld);
    }

    for (const ch of chains) {
      const preset = presetForChain(ch);
      const roleKey = ch.garmentRole ?? "cape";
      const scale = (ROLE_WIND_SCALE[roleKey] ?? 0.8) * preset.windMult;
      const damp =
        preset.damp + (preset.dampMax - preset.damp) * tier.dampTarget;
      const aeroDrag = preset.aeroDrag;
      const noiseBase = windNoise
        ? windField(ch.k * 0.06, time * (0.55 + 0.2 * tier.rippleSpeed)) *
          windNoise
        : 0;
      if (ch.surfaceBase) ch.anchor.copy(ch.surfaceBase[0]);
      else ch.anchor.copy(ch.headLocal).applyMatrix4(ch.anchorBone.matrixWorld);
      const dx = ch.anchor.x - ch.anchorPrev.x;
      const dy = ch.anchor.y - ch.anchorPrev.y;
      const dz = ch.anchor.z - ch.anchorPrev.z;
      const stepDistSq = dx * dx + dy * dy + dz * dz;
      const teleported = stepDistSq > teleportSq;
      let carry = teleported ? 1 : effCarryBase;
      if (!teleported && carry < 1) {
        const stepDist = Math.sqrt(stepDistSq);
        if (stepDist * (1 - carry) > maxLagBase) {
          carry = 1 - maxLagBase / stepDist;
        }
      }
      const pts = ch.p;
      const prevs = ch.prev;
      const nSeg = ch.segCount;
      for (let i = 1; i <= nSeg; i++) {
        const pi = pts[i];
        const qi = prevs[i];
        pi.x += dx * carry;
        pi.y += dy * carry;
        pi.z += dz * carry;
        if (teleported) {
          qi.x = pi.x;
          qi.y = pi.y;
          qi.z = pi.z;
        } else {
          qi.x += dx * carry;
          qi.y += dy * carry;
          qi.z += dz * carry;
        }
      }
      pts[0].copy(ch.anchor);
      prevs[0].copy(ch.anchor);
      ch.anchorPrev.copy(ch.anchor);
      const invN = 1 / nSeg;
      const hasNormal = ch.hasNormal && ch.nx;
      const liftMask =
        roleKey === "cape" || roleKey === "shawl" || roleKey === "sash"
          ? 1.0
          : roleKey === "hair"
            ? 0.38
            : 0.32;
      for (let i = 1; i <= nSeg; i++) {
        const pi = pts[i];
        const qi = prevs[i];
        const px = pi.x;
        const py = pi.y;
        const pz = pi.z;
        let vx = (px - qi.x) * damp;
        let vy = (py - qi.y) * damp;
        let vz = (pz - qi.z) * damp;
        qi.x = px;
        qi.y = py;
        qi.z = pz;
        const h = i * invN;
        const wavePhase = windPhase + ch.k * 0.28 - i * 0.52;
        const travel = Math.sin(ripplePhase + ch.k * 0.62 - i * 0.92);
        const travel2 = Math.sin(ripplePhase * 1.47 - ch.k * 0.41 - i * 1.25);
        const rippleWave = 0.76 * travel + 0.24 * travel2;
        const gust =
          baseWind *
          scale *
          Math.max(
            0.05,
            1 +
              windGust * Math.sin(wavePhase) +
              0.28 * tier.rippleAmp * travel +
              noiseBase,
          );
        const crosswind =
          baseWind *
          scale *
          (windGust * 0.28 * Math.sin(wavePhase + Math.PI * 0.5) +
            0.36 * tier.rippleAmp * rippleWave);
        const billowLift =
          Math.max(0, travel) *
          0.11 *
          tier.rippleAmp *
          liftMask *
          baseWind *
          scale *
          h;
        let ax = (gust * horizontal * windX - crosswind * windZ) * h * dt2;
        let ay = (gust * vertical + billowLift) * h * dt2;
        let az = (gust * horizontal * windZ + crosswind * windX) * h * dt2;
        if (hasNormal) {
          const nx = ch.nx[i];
          const ny = ch.ny[i];
          const nz = ch.nz[i];
          if (nx * nx + ny * ny + nz * nz > 0.25) {
            const proj = ax * nx + ay * ny + az * nz;
            ax = ax * 0.52 + nx * proj * 0.68;
            ay = ay * 0.52 + ny * proj * 0.68;
            az = az * 0.52 + nz * proj * 0.68;
            const vn = vx * nx + vy * ny + vz * nz;
            let drag = aeroDrag * Math.abs(vn) * invDtScale + linearDragFloor;
            if (drag > 0.28) drag = 0.28;
            vx -= nx * vn * drag;
            vy -= ny * vn * drag;
            vz -= nz * vn * drag;
          }
        }
        // Aerodynamic torso wind shadow for rear-hanging hair/capes/shawls:
        // tailwind pushing forward into the back is blocked by the torso, while
        // headwinds and running-forward flow billow backward at full strength.
        if (ch.rearSheet?._worldBack) {
          const wb = ch.rearSheet._worldBack;
          const fwdDot = -(ax * wb.x + ay * wb.y + az * wb.z);
          if (fwdDot > 0) {
            const block = roleKey === "hair" ? 0.9 : 0.72;
            ax += wb.x * fwdDot * block;
            ay += wb.y * fwdDot * block;
            az += wb.z * fwdDot * block;
          }
        }
        const vSq = vx * vx + vy * vy + vz * vz;
        if (vSq > maxStepVSq) {
          const sV = maxStepV / Math.sqrt(vSq);
          vx *= sV;
          vy *= sV;
          vz *= sV;
        }
        pi.x = px + vx + ax;
        pi.y = py + vy + ay + gravTerm;
        pi.z = pz + vz + az;
      }

      const shapeKeep = preset.shapeKeep * tier.shapeKeepMult;
      if (
        shapeKeep > 0 &&
        !teleported &&
        ch.garmentRole !== "sleeve" &&
        ch.garmentRole !== "sash" &&
        ch.garmentRole !== "hair"
      ) {
        const sb = ch.surfaceBase;
        if (sb) {
          const spanLen = sb[nSeg].distanceTo(sb[0]);
          const downDot =
            spanLen > 1e-5 ? -(sb[nSeg].y - sb[0].y) / spanLen : 0;
          const alignW = smooth((downDot - 0.55) / 0.35);
          if (alignW > 0.01) {
            const effKeep = shapeKeep * alignW;
            for (let i = 1; i < nSeg; i++) {
              const u = 1 - i * invN;
              const wk = effKeep * u * u;
              const pi = pts[i];
              const qi = prevs[i];
              const bi = sb[i];
              const sx = (bi.x - pi.x) * wk;
              const sy = (bi.y - pi.y) * wk;
              const sz = (bi.z - pi.z) * wk;
              pi.x += sx;
              pi.y += sy;
              pi.z += sz;
              qi.x += sx * 0.75;
              qi.y += sy * 0.75;
              qi.z += sz * 0.75;
            }
          }
        } else if (ch.restOffsets) {
          ch.anchorBone.getWorldQuaternion(_aq).multiply(ch.anchorBindQuatInv);
          const ax0 = ch.anchor.x;
          const ay0 = ch.anchor.y;
          const az0 = ch.anchor.z;
          for (let i = 1; i < nSeg; i++) {
            const u = 1 - i * invN;
            const wk = shapeKeep * u * u;
            _v1.copy(ch.restOffsets[i]).applyQuaternion(_aq);
            const pi = pts[i];
            const qi = prevs[i];
            const sx = (ax0 + _v1.x - pi.x) * wk;
            const sy = (ay0 + _v1.y - pi.y) * wk;
            const sz = (az0 + _v1.z - pi.z) * wk;
            pi.x += sx;
            pi.y += sy;
            pi.z += sz;
            qi.x += sx * 0.75;
            qi.y += sy * 0.75;
            qi.z += sz * 0.75;
          }
        }
      }
    }

    const maxBendPush = 0.004 * worldScale;
    for (let iter = 0; iter < 2; iter++) {
      for (const ch of chains) {
        const segLens = ch.segLengths;
        const pts = ch.p;
        const prevs = ch.prev;
        const nSeg = ch.segCount;
        pts[0].copy(ch.anchor);
        for (let i = 1; i <= nSeg; i++) {
          const restLength = segLens[i - 1];
          const a = pts[i - 1];
          const b = pts[i];
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const dz = b.z - a.z;
          const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
          if (d > 1e-9) {
            const corr = ((d - restLength) / d) * (i === 1 ? 1 : 0.5);
            const cx = dx * corr;
            const cy = dy * corr;
            const cz = dz * corr;
            b.x -= cx;
            b.y -= cy;
            b.z -= cz;
            if (i > 1) {
              a.x += cx;
              a.y += cy;
              a.z += cz;
            }
          }
        }
        const bendLens = ch.bendLengths;
        if (bendLens && iter === 0) {
          const bendStiff = presetForChain(ch).bendV * tier.bendMult;
          for (let i = 0; i < nSeg - 1; i++) {
            const a = pts[i];
            const b = pts[i + 2];
            const dx = b.x - a.x;
            const dy = b.y - a.y;
            const dz = b.z - a.z;
            const d2 = dx * dx + dy * dy + dz * dz;
            const rest2 = bendLens[i];
            if (d2 >= rest2 * rest2 || d2 < 1e-12) continue;
            const d = Math.sqrt(d2);
            let push = (rest2 - d) * bendStiff * (i === 0 ? 1 : 0.5);
            if (push > maxBendPush) push = maxBendPush;
            const s = push / d;
            const cx = dx * s;
            const cy = dy * s;
            const cz = dz * s;
            b.x += cx;
            b.y += cy;
            b.z += cz;
            prevs[i + 2].x += cx * 0.72;
            prevs[i + 2].y += cy * 0.72;
            prevs[i + 2].z += cz * 0.72;
            if (i > 0) {
              a.x -= cx;
              a.y -= cy;
              a.z -= cz;
              prevs[i].x -= cx * 0.72;
              prevs[i].y -= cy * 0.72;
              prevs[i].z -= cz * 0.72;
            }
          }
        }
        for (let i = 1; i <= nSeg; i++) {
          const restLength = segLens[i - 1];
          const a = pts[i - 1];
          const b = pts[i];
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const dz = b.z - a.z;
          const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
          if (d > 1e-9) {
            const corr = (d - restLength) / d;
            b.x -= dx * corr;
            b.y -= dy * corr;
            b.z -= dz * corr;
          }
        }
      }

      for (const sheet of sleeveSheets) {
        const { strand, across, closed, bendAcross, role } = sheet;
        const isSleeve = role === "sleeve";
        const isLower = isLowerBodyRole(role);
        const nCols = strand.length;
        const pairCount = closed ? nCols : nCols - 1;
        for (let k = 0; k < pairCount; k++) {
          const chA = strand[k];
          const chB = strand[(k + 1) % nCols];
          const baseStiffness = isLower
            ? 0.14
            : chA.isCapeBone && !chA.garmentRole
              ? capeAlongWidth
              : HOOP_STIFF;
          const stiffness = Math.max(0.06, baseStiffness * tier.hoopMult);
          const halfStiff = 0.5 * stiffness;
          const pA = chA.p;
          const pB = chB.p;
          const qA = chA.prev;
          const qB = chB.prev;
          const accK = across[k];
          for (let m = 1; m <= chA.segCount; m++) {
            const a = pA[m];
            const b = pB[m];
            const dx = b.x - a.x;
            const dy = b.y - a.y;
            const dz = b.z - a.z;
            const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
            if (d < 1e-9) continue;
            // Sleeves can fold/pleat under compression as the arm lowers; resist stretch only.
            if (isSleeve && d <= accK[m]) continue;
            // Closed lower skirts/hakamas keep firmer stretch resistance so front chains
            // do not split wide open around a striding shin, while staying supple in pleats.
            const effHalf =
              isLower && closed && d > accK[m]
                ? Math.max(halfStiff, 0.085)
                : halfStiff;
            const corr = (effHalf * (d - accK[m])) / d;
            const cx = dx * corr;
            const cy = dy * corr;
            const cz = dz * corr;
            a.x += cx;
            a.y += cy;
            a.z += cz;
            b.x -= cx;
            b.y -= cy;
            b.z -= cz;
            qA[m].x += cx * 0.58;
            qA[m].y += cy * 0.58;
            qA[m].z += cz * 0.58;
            qB[m].x -= cx * 0.58;
            qB[m].y -= cy * 0.58;
            qB[m].z -= cz * 0.58;
          }
        }
        if (!isSleeve && bendAcross && iter === 0) {
          const bendH = presetForChain(strand[0]).bendH * 0.5 * tier.bendMult;
          for (let k = 0; k < bendAcross.length; k++) {
            const chA = strand[k];
            const chB = strand[(k + 2) % nCols];
            const pA = chA.p;
            const pB = chB.p;
            const qA = chA.prev;
            const qB = chB.prev;
            const bK = bendAcross[k];
            for (let m = 1; m <= chA.segCount; m++) {
              const a = pA[m];
              const b = pB[m];
              const dx = b.x - a.x;
              const dy = b.y - a.y;
              const dz = b.z - a.z;
              const d2 = dx * dx + dy * dy + dz * dz;
              const rest2 = bK[m];
              if (d2 >= rest2 * rest2 || d2 < 1e-12) continue;
              const d = Math.sqrt(d2);
              let push = (rest2 - d) * bendH;
              if (push > maxBendPush) push = maxBendPush;
              const s = push / d;
              const cx = dx * s;
              const cy = dy * s;
              const cz = dz * s;
              a.x -= cx;
              a.y -= cy;
              a.z -= cz;
              b.x += cx;
              b.y += cy;
              b.z += cz;
              qA[m].x -= cx * 0.72;
              qA[m].y -= cy * 0.72;
              qA[m].z -= cz * 0.72;
              qB[m].x += cx * 0.72;
              qB[m].y += cy * 0.72;
              qB[m].z += cz * 0.72;
            }
          }
        }
      }
    }

    smoothHoop();
    for (const ch of chains) {
      ch.p[0].copy(ch.anchor);
      const skipArms =
        isLowerBodyRole(ch.garmentRole) || ch.garmentRole === "sleeve";
      for (let i = 1; i <= ch.segCount; i++) {
        collideCapsules(ch.p[i], ch.prev[i], skipArms);
      }
    }
    if (!skipHoopCollision) collideHoopSamples();
    enforceLegEnvelope();
    preserveCapeWidth();
    for (const { strand, lateralLocal, role } of sleeveSheets) {
      if (!lateralLocal) continue;
      const skipArms = isLowerBodyRole(role) || role === "sleeve";
      for (const ch of strand) {
        for (let m = 1; m <= ch.segCount; m++) {
          collideCapsules(ch.p[m], ch.prev[m], skipArms);
        }
      }
    }
    keepCapeBehindNeck();
  }

  function resetChains() {
    for (const ch of chains) {
      ch.anchorBone.matrixWorld.decompose(_aPos, _aq, _aScale);
      _q.copy(_aq).multiply(ch.anchorBindQuatInv);
      ch.anchor.copy(ch.headLocal).applyMatrix4(ch.anchorBone.matrixWorld);
      for (let i = 0; i <= ch.segCount; i++) {
        _v1.copy(ch.restPts[i]).sub(ch.restPts[0]).applyQuaternion(_q);
        ch.p[i].copy(ch.anchor).add(_v1);
        ch.prev[i].copy(ch.p[i]);
      }
      ch.anchorPrev.copy(ch.anchor);
    }
  }

  // Snap to the live animated pose immediately after bind-pose setup.
  updateHierarchyWorldMatrices(root);
  resetChains();
  overlay.reset();

  return {
    active: true,
    reason: null,
    regions: Object.freeze(regionStats),
    rejected: Object.freeze(detection?.rejected ?? []),
    attachedMeshCount: overlay.attachedMeshCount,
    movableVertexCount: overlay.movableVertexCount,
    sharedOverlayPairs: overlayLayerPairsCount,
    setupMs: performance.now() - setupStart,
    reset() {
      if (disposed) return;
      updateHierarchyWorldMatrices(root);
      resetChains();
      acc = 0;
      lodBlend = 1;
      lodFrozen = false;
      overlay.reset();
    },
    clear() {
      if (disposed) return;
      overlay.clear();
    },
    step(dt, time, settings = {}) {
      if (disposed || !chains.length || !Number.isFinite(dt) || dt <= 0) return;
      const safeDt = Math.min(dt, 0.1);
      const safeTime = Number.isFinite(time) ? time : 0;

      windPitch = Number.isFinite(settings.windPitch) ? settings.windPitch : 0;
      clothMass = Number.isFinite(settings.mass)
        ? clamp(settings.mass, 0.25, 4)
        : 1;
      overlayFollow = Number.isFinite(settings.overlayFollow)
        ? clamp(settings.overlayFollow, 0.25, 2)
        : 1;
      flutterScale = Number.isFinite(settings.flutter)
        ? clamp(settings.flutter, 0, 2)
        : 1;

      if (settings.globalWind) {
        const gw = settings.globalWind;
        const dir = Array.isArray(gw.direction) ? gw.direction : [1, 0.3];
        const len = Math.hypot(dir[0], dir[1]) || 1;
        const dx = dir[0] / len;
        const dz = dir[1] / len;
        windDirection = Math.atan2(dz, dx);
        windPitch = Number.isFinite(gw.pitch) ? gw.pitch : 0;
        root.getWorldPosition(_aPos);
        const gustFactor =
          0.55 +
          0.9 *
            sampleGlobalGust(
              _aPos.x,
              _aPos.z,
              dx,
              dz,
              gw.time ?? safeTime,
              gw.speed ?? 3,
              gw.noiseScale ?? 0.25,
            );
        windAmp = 0.155 * Math.max(0, gw.strength ?? 0) * gustFactor;
        windGust = 0.25;
        windRate = 0.18;
        windNoise = 0.4;
      } else {
        windAmp = Math.max(0, Number(settings.windAmp) || 0);
        windDirection = Number(settings.windDirection) || 0;
        windGust = Number.isFinite(settings.windGust)
          ? settings.windGust
          : 0.25;
        windRate = Number.isFinite(settings.windRate)
          ? settings.windRate
          : 0.18;
        windNoise = Number.isFinite(settings.windNoise)
          ? settings.windNoise
          : 0;
      }

      bodyCollisionOn = settings.bodyCollision !== false;
      collisionScale = Number.isFinite(settings.collisionScale)
        ? clamp(settings.collisionScale, 0.5, 1.5)
        : 1;
      collisionHorizontalScale = Number.isFinite(
        settings.collisionHorizontalScale,
      )
        ? clamp(settings.collisionHorizontalScale, 0.5, 1.5)
        : 1;
      anchorCarry = Number.isFinite(settings.anchorCarry)
        ? clamp(settings.anchorCarry, 0, 1)
        : 0.72;
      gravityScale = Number.isFinite(settings.gravityScale)
        ? clamp(settings.gravityScale, 0, 3)
        : 1;
      activeCapeShear = Number.isFinite(settings.capeShear)
        ? settings.capeShear
        : 0.035;
      capeMinWidth = Number.isFinite(settings.capeMinWidth)
        ? settings.capeMinWidth
        : 0.45;
      capeAlongWidth = Number.isFinite(settings.capeAlongWidth)
        ? settings.capeAlongWidth
        : 0.32;
      fabricOverride = settings.fabric ?? "auto";
      intensityTier =
        CLOTH_INTENSITY_PRESETS[settings.intensity] ??
        CLOTH_INTENSITY_PRESETS.dramatic;

      const lod = settings.lod ?? "full";
      if (lod === "culled") {
        culledPause = true;
        return;
      }
      if (culledPause) {
        culledPause = false;
        acc = 0;
      }
      if (lod === "off") {
        if (lodFrozen) return;
        lodBlend = Math.max(0, lodBlend - Math.max(safeDt, 1 / 60) * 4);
        if (lodBlend <= 0.001) {
          lodBlend = 0;
          lodFrozen = true;
          overlay.clear();
          return;
        }
      } else {
        lodFrozen = false;
        if (lodBlend < 1) {
          lodBlend = Math.min(1, lodBlend + Math.max(safeDt, 1 / 60) * 4);
        }
      }

      const halfRate = lod === "half";
      const lodPhase = settings.lodPhase ? 1 : 0;
      lodFrame++;
      if (halfRate && ((lodFrame + lodPhase) & 1) === 1 && lodBlend >= 1) {
        return;
      }
      updateHierarchyWorldMatrices(root);

      buildCapsules();
      overlay.track();
      acc += halfRate ? Math.min(safeDt * 2, FIXED * 4) : safeDt;
      const maxSteps = halfRate ? 2 : 8;
      let steps = 0;
      while (acc >= FIXED && steps < maxSteps) {
        simulateStep(FIXED, safeTime, halfRate);
        acc -= FIXED;
        steps++;
      }
      if (acc > FIXED * 8) acc = 0;

      // Guard against any NaN propagation from malformed external transforms.
      for (let i = 0; i < chains.length; i++) {
        const pts = chains[i].p;
        for (let j = 0; j < pts.length; j++) {
          const pt = pts[j];
          if (
            !Number.isFinite(pt.x) ||
            !Number.isFinite(pt.y) ||
            !Number.isFinite(pt.z)
          ) {
            throw new Error("Cloth simulation produced non-finite coordinates");
          }
        }
      }

      const horiz = Math.cos(windPitch);
      const flt =
        presetForChain(chains[0]).flutterMult *
        flutterScale *
        intensityTier.flutterMult;
      overlay.setWind(
        safeTime,
        Math.cos(windDirection) * horiz,
        Math.sin(windPitch),
        Math.sin(windDirection) * horiz,
        windAmp * lodBlend * flt,
      );
      const updateNormals = halfRate || lodFrame <= 2 || (lodFrame & 1) === 1;
      overlay.update(
        Math.min(1.25, overlayFollow * intensityTier.followBoost) * lodBlend,
        halfRate ? 14 : 28,
        intensityTier.smoothAlpha,
        updateNormals,
      );
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      overlay.dispose();
    },
  };
}

function prepareSheetPhysics(sheet) {
  const strand = sheet.strand;
  const nCols = strand.length;
  const closed = Boolean(sheet.closed);
  for (let k = 0; k < nCols; k++) {
    const ch = strand[k];
    const pts = ch.restPts;
    const nSeg = ch.segCount;
    ch.bendLengths = new Float32Array(Math.max(0, nSeg - 1));
    for (let i = 0; i < nSeg - 1; i++) {
      ch.bendLengths[i] = pts[i].distanceTo(pts[i + 2]);
    }
    ch.restOffsets = pts.map((pt) => pt.clone().sub(pts[0]));
    ch.nx = new Float32Array(nSeg + 1);
    ch.ny = new Float32Array(nSeg + 1);
    ch.nz = new Float32Array(nSeg + 1);
    ch.hasNormal = nCols >= 2;
  }
  if (nCols >= 3) {
    const bendPairs = closed ? nCols : nCols - 2;
    sheet.bendAcross = Array.from({ length: bendPairs }, (_, k) => {
      const a = strand[k].restPts;
      const b = strand[(k + 2) % nCols].restPts;
      return a.map((pt, m) => pt.distanceTo(b[m]));
    });
  }
  if (sheet.backLocal) {
    sheet._worldBack = new V3();
    for (let k = 0; k < nCols; k++) {
      strand[k].rearSheet = sheet;
    }
  }
}

function measureLegRadii(
  mesh,
  bones,
  jointNames,
  origSI,
  origSW,
  bindMeshWorld,
  worldScale,
  garmentBindings,
  clothParts,
) {
  const pos = mesh.geometry.attributes.position;
  const partAttr = mesh.geometry.attributes.partId;
  const n = pos.count;
  const segs = [
    { an: "L_Thigh", bn: "L_Calf", doms: ["L_Thigh", "L_Calf"] },
    { an: "L_Calf", bn: "L_Foot", doms: ["L_Calf", "L_Foot"] },
    { an: "R_Thigh", bn: "R_Calf", doms: ["R_Thigh", "R_Calf"] },
    { an: "R_Calf", bn: "R_Foot", doms: ["R_Calf", "R_Foot"] },
  ];
  const segPos = segs.map((s) => {
    const a = bones.find((b) => b.name === s.an)?.getWorldPosition(new V3());
    const b = bones.find((b) => b.name === s.bn)?.getWorldPosition(new V3());
    return a && b ? [a, b] : null;
  });
  const pureBuckets = segs.map(() => []);
  const allBuckets = segs.map(() => []);
  const wp = new V3();
  for (let i = 0; i < n; i++) {
    if (garmentBindings?.has(i)) continue;
    let domSlot = 0;
    let domW = -1;
    for (let s = 0; s < 4; s++) {
      const w = origSW[i * 4 + s];
      if (w > domW) {
        domW = w;
        domSlot = s;
      }
    }
    if (domW < 0.5) continue;
    const domName = jointNames[origSI[i * 4 + domSlot]] || "";
    const isPureBody = !partAttr || !clothParts?.has(partAttr.getX(i));
    wp.fromBufferAttribute(pos, i).applyMatrix4(bindMeshWorld);
    for (let s = 0; s < segs.length; s++) {
      if (!segPos[s] || !segs[s].doms.includes(domName)) continue;
      const d = Math.sqrt(segDistSq(wp, segPos[s][0], segPos[s][1]));
      allBuckets[s].push(d);
      if (isPureBody) pureBuckets[s].push(d);
    }
  }
  const s = Math.max(0.2, worldScale);
  const defaults = [0.048 * s, 0.038 * s, 0.048 * s, 0.038 * s];
  const maxes = [0.068 * s, 0.055 * s, 0.068 * s, 0.055 * s];
  const minR = 0.026 * s;
  return segs.map((_, i) => {
    const arr = pureBuckets[i].length >= 12 ? pureBuckets[i] : allBuckets[i];
    if (!arr.length) return defaults[i];
    arr.sort((a, b) => a - b);
    const est = arr[Math.floor(arr.length * 0.3)];
    return Math.min(Math.max(est, minR), maxes[i]);
  });
}

function buildBodyCapsuleRig(
  mesh,
  bones,
  jointNames,
  origSI,
  origSW,
  bindMeshWorld,
  hipBindPos,
  worldScale,
  legRadii,
  garmentBindings,
  clothParts,
  chains,
  sleeveSheets,
) {
  const byName = new Map(bones.map((b) => [b.name, b]));
  const headPos = byName.get("Head")?.getWorldPosition(new V3());
  const lThighPos = byName.get("L_Thigh")?.getWorldPosition(new V3());
  const rThighPos = byName.get("R_Thigh")?.getWorldPosition(new V3());
  const scale = headPos ? headPos.distanceTo(hipBindPos) : 0.32;
  const hipSpan =
    lThighPos && rThighPos ? lThighPos.distanceTo(rThighPos) : 0.3 * scale;

  // Anatomical basis from skeleton bones for body-band AABB measurement.
  const upAxis = new V3(0, 1, 0);
  const sideAxis = new V3(1, 0, 0);
  const backAxis = new V3(0, 0, -1);
  if (headPos && lThighPos && rThighPos) {
    upAxis.copy(headPos).sub(hipBindPos).normalize();
    sideAxis.copy(rThighPos).sub(lThighPos);
    sideAxis.addScaledVector(upAxis, -sideAxis.dot(upAxis)).normalize();
    backAxis.crossVectors(sideAxis, upAxis).normalize();
    const eyePos = byName.get("L_Eye")?.getWorldPosition(new V3());
    if (eyePos && eyePos.sub(headPos).dot(backAxis) > 0) backAxis.negate();
  }

  const specs = [
    ["Hip", "Waist", "hip", /^(Hip|Pelvis|Waist)/, 0.075, 0.24],
    ["L_Thigh", "R_Thigh", "pelvis", /^(Hip|Pelvis)/, 0.065, 0.2],
    ["Waist", "Spine02", "torso", /^(Waist|Spine)/, 0.095, 0.27],
    ["Spine02", "NeckTwist01", "torso", /^Spine/, 0.095, 0.25],
    ["Head", "Head", "head", /^Head$/, 0.1, 0.2],
  ];
  for (const side of ["L", "R"]) {
    const re = (prefix) => new RegExp(`^${side}_${prefix}`);
    const o = side === "L" ? 0 : 2;
    specs.push(
      [
        `${side}_Upperarm`,
        `${side}_Forearm`,
        "arm",
        re("Upperarm"),
        0.045,
        0.13,
      ],
      [`${side}_Forearm`, `${side}_Hand`, "arm", re("Forearm"), 0.04, 0.11],
      [
        `${side}_Thigh`,
        `${side}_Calf`,
        "leg",
        re("Thigh"),
        0.065,
        0.21,
        legRadii[o],
      ],
      [
        `${side}_Calf`,
        `${side}_Foot`,
        "leg",
        re("Calf"),
        0.055,
        0.17,
        legRadii[o + 1],
      ],
    );
  }
  const capsuleRig = specs.flatMap(
    ([a, b, region, match, min, max, fallback]) => {
      const from = byName.get(a);
      const to = byName.get(b);
      if (!from || !to) return [];
      return [
        {
          from,
          to,
          region,
          match,
          a: from.getWorldPosition(new V3()),
          b: to.getWorldPosition(new V3()),
          min: min * scale,
          max: max * scale,
          fallback,
          samples: [],
          samplesA: [],
          samplesB: [],
          pure: [],
          pureA: [],
          pureB: [],
        },
      ];
    },
  );
  const pos = mesh.geometry.attributes.position;
  const partAttr = mesh.geometry.attributes.partId;
  const p = new V3();
  const hipBandW = [];
  const hipBandD = [];
  const pureHipW = [];
  const pureHipD = [];
  for (let i = 0; i < pos.count; i++) {
    if (garmentBindings.has(i)) continue;
    const off = i * 4;
    let k = 0;
    for (let s = 1; s < 4; s++) {
      if (origSW[off + s] > origSW[off + k]) k = s;
    }
    if (origSW[off + k] < 0.55) continue;
    const name = jointNames[origSI[off + k]] || "";
    const isPureBody = !partAttr || !clothParts?.has(partAttr.getX(i));
    p.fromBufferAttribute(pos, i).applyMatrix4(bindMeshWorld);

    // Measure hip/pelvis cross-section AABB in skeleton frame for width/depth bounds.
    const rx = p.x - hipBindPos.x;
    const ry = p.y - hipBindPos.y;
    const rz = p.z - hipBindPos.z;
    const py = rx * upAxis.x + ry * upAxis.y + rz * upAxis.z;
    if (
      py >= -0.22 * scale &&
      py <= 0.22 * scale &&
      /^(Hip|Pelvis|Waist|[LR]_Thigh)/.test(name)
    ) {
      const aw = Math.abs(rx * sideAxis.x + ry * sideAxis.y + rz * sideAxis.z);
      const ad = Math.abs(rx * backAxis.x + ry * backAxis.y + rz * backAxis.z);
      hipBandW.push(aw);
      hipBandD.push(ad);
      if (isPureBody) {
        pureHipW.push(aw);
        pureHipD.push(ad);
      }
    }

    for (const c of capsuleRig) {
      if (!c.match.test(name)) continue;
      const abx = c.b.x - c.a.x;
      const aby = c.b.y - c.a.y;
      const abz = c.b.z - c.a.z;
      const apx = p.x - c.a.x;
      const apy = p.y - c.a.y;
      const apz = p.z - c.a.z;
      const len2 = abx * abx + aby * aby + abz * abz;
      const t =
        len2 > 1e-12
          ? clamp((apx * abx + apy * aby + apz * abz) / len2, 0, 1)
          : 0;
      const dx = apx - abx * t;
      const dy = apy - aby * t;
      const dz = apz - abz * t;
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
      c.samples.push(d);
      if (t < 0.45) c.samplesA.push(d);
      else c.samplesB.push(d);
      if (isPureBody) {
        c.pure.push(d);
        if (t < 0.45) c.pureA.push(d);
        else c.pureB.push(d);
      }
    }
  }
  const pickR = (arr, fallback, pct = 0.35) => {
    if (arr.length < 12) return fallback;
    arr.sort((a, b) => a - b);
    return arr[Math.floor(pct * arr.length)];
  };
  const bodyWArr = pureHipW.length >= 20 ? pureHipW : hipBandW;
  const bodyDArr = pureHipD.length >= 20 ? pureHipD : hipBandD;
  const hipHalfW =
    bodyWArr.length >= 20 ? pickR(bodyWArr, 0.24 * scale, 0.85) : null;
  const hipHalfD =
    bodyDArr.length >= 20 ? pickR(bodyDArr, 0.18 * scale, 0.85) : null;
  const thighSpanCap = Math.max(0.13 * scale, hipSpan * 0.58);

  for (const c of capsuleRig) {
    const usePure = c.pure.length >= 12;
    const src = usePure ? c.pure : c.samples;
    const srcA = usePure && c.pureA.length >= 8 ? c.pureA : c.samplesA;
    const srcB = usePure && c.pureB.length >= 8 ? c.pureB : c.samplesB;
    const pct = c.region === "leg" ? 0.38 : c.region === "pelvis" ? 0.32 : 0.35;
    let maxCap = c.max;
    if (c.region === "pelvis") {
      if (hipHalfD) maxCap = Math.min(maxCap, hipHalfD);
      if (hipHalfW) {
        maxCap = Math.min(maxCap, Math.max(c.min, hipHalfW - hipSpan * 0.48));
      }
    } else if (c.region === "hip" && hipHalfD) {
      maxCap = Math.min(maxCap, hipHalfD * 1.05);
    } else if (c.region === "leg" && c.from.name.includes("Thigh")) {
      maxCap = Math.min(maxCap, thighSpanCap);
    }
    maxCap = Math.max(c.min, maxCap);
    const measured = pickR(src, c.fallback ?? (c.min + maxCap) / 2, pct);
    const baseR =
      c.region === "leg" && !usePure && c.fallback
        ? Math.min(measured, c.fallback)
        : measured;
    const rMid = clamp(baseR, c.min, maxCap);
    const lo = Math.max(c.min, rMid * 0.68);
    const hi = Math.min(maxCap, rMid * 1.32);
    const rawA = pickR(srcA, rMid, pct);
    const rawB = pickR(srcB, rMid, pct);
    c.r = rMid;
    c.rA = clamp(rawA, lo, hi);
    c.rB = clamp(rawB, lo, hi);
    delete c.samples;
    delete c.samplesA;
    delete c.samplesB;
    delete c.pure;
    delete c.pureA;
    delete c.pureB;
  }

  // Bind-pose cloth clearance upper bound: never let a body capsule protrude
  // outside the garment's bind-pose rest silhouette (prevents boxy hip puffing).
  if (chains?.length) {
    const margin = COLLIDE_MARGIN * worldScale;
    const capA = capsuleRig.map(() => []);
    const capB = capsuleRig.map(() => []);
    const testPoint = (px, py, pz, skipArms, skipLower) => {
      for (let ci = 0; ci < capsuleRig.length; ci++) {
        const c = capsuleRig[ci];
        if (skipArms && c.region === "arm") continue;
        if (
          skipLower &&
          (c.region === "leg" || c.region === "pelvis" || c.region === "hip")
        ) {
          continue;
        }
        const abx = c.b.x - c.a.x;
        const aby = c.b.y - c.a.y;
        const abz = c.b.z - c.a.z;
        const apx = px - c.a.x;
        const apy = py - c.a.y;
        const apz = pz - c.a.z;
        const len2 = abx * abx + aby * aby + abz * abz;
        const t =
          len2 > 1e-12
            ? clamp((apx * abx + apy * aby + apz * abz) / len2, 0, 1)
            : 0;
        const dx = apx - abx * t;
        const dy = apy - aby * t;
        const dz = apz - abz * t;
        const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
        const rEff = c.rA + (c.rB - c.rA) * t + margin;
        if (d < rEff) {
          const coreFloor = (c.region === "arm" ? 0.035 : 0.048) * scale;
          const safeR = Math.max(coreFloor, d - margin * 1.15);
          if (t < 0.5) capA[ci].push(safeR);
          else capB[ci].push(safeR);
        }
      }
    };
    for (const ch of chains) {
      const r = ch.garmentRole;
      const skipArms = isLowerBodyRole(r);
      const skipLower = r === "sleeve" || r === "hair";
      for (let m = 1; m <= ch.segCount; m++) {
        const pt = ch.restPts[m];
        testPoint(pt.x, pt.y, pt.z, skipArms, skipLower);
      }
    }
    for (const { strand, closed, role } of sleeveSheets ?? []) {
      const skipArms = isLowerBodyRole(role);
      const skipLower = role === "sleeve" || role === "hair";
      const nCols = strand.length;
      const pairCount = closed ? nCols : nCols - 1;
      for (let k = 0; k < pairCount; k++) {
        const a = strand[k];
        const b = strand[(k + 1) % nCols];
        for (let m = 1; m <= a.segCount; m++) {
          const am = a.restPts[m];
          const bm = b.restPts[m];
          testPoint(
            (am.x + bm.x) * 0.5,
            (am.y + bm.y) * 0.5,
            (am.z + bm.z) * 0.5,
            skipArms,
            skipLower,
          );
        }
      }
    }
    for (let ci = 0; ci < capsuleRig.length; ci++) {
      const c = capsuleRig[ci];
      if (capA[ci].length) {
        capA[ci].sort((a, b) => a - b);
        c.rA = Math.min(c.rA, capA[ci][Math.floor(capA[ci].length * 0.15)]);
      }
      if (capB[ci].length) {
        capB[ci].sort((a, b) => a - b);
        c.rB = Math.min(c.rB, capB[ci][Math.floor(capB[ci].length * 0.15)]);
      }
      c.r = 0.5 * (c.rA + c.rB);
    }
  }
  return capsuleRig;
}
