// Post-skin mesh-local cloth displacement overlay.
// Leaves original 4-slot GPU skinning untouched, computes smooth area-weighted
// shortest-arc quaternion normals (softNormQ), analytic micro-flutter (softFlutter),
// and writes back non-destructively only to affected SkinnedMesh sub-parts.

const CLOTH_SHADER_TAG = "/* HM_CLOTH_SOFT_OVERLAY_V1 */";
const attachedClothMeshes = new WeakSet();

export function isMeshClothAttached(mesh) {
  return Boolean(mesh && attachedClothMeshes.has(mesh));
}

function buildFlutterSnippet(hasSkinNormal, hasNormalVertex, isShaderMaterial) {
  const normalPerturb =
    hasSkinNormal && isShaderMaterial
      ? `  float dWave = (0.72 * cos(wPhase) + 0.4284 * cos(wPhase * 1.53 + cPhase)) * amp * kW;
  vec3 flutterN = -uClothWindDir * (dot(objectNormal, sideDir) * dWave);
  objectNormal = normalize(objectNormal + flutterN);`
      : hasSkinNormal && hasNormalVertex
        ? `#ifndef FLAT_SHADED
  float dWave = (0.72 * cos(wPhase) + 0.4284 * cos(wPhase * 1.53 + cPhase)) * amp * kW;
  vec3 flutterN = -uClothWindDir * (dot(objectNormal, sideDir) * dWave);
  vNormal = normalize(vNormal + normalMatrix * flutterN);
#endif`
        : "";
  return `#include <skinning_vertex>
vec3 clothDelta = softOffset;
if (softFlutter > 0.001 && uClothWindAmp > 0.001) {
  float invS = 1.0 / max(uClothScale, 0.2);
  float kW = 11.5 * invS;
  float wPhase = dot(transformed, uClothWindDir) * kW - uClothTime * (3.6 + 1.6 * min(uClothWindAmp, 1.2));
  float cPhase = (transformed.x - transformed.z) * (15.0 * invS) + uClothTime * 2.1;
  float waveA = 0.72 * sin(wPhase) + 0.28 * sin(wPhase * 1.53 + cPhase);
  float waveB = cos(wPhase * 1.19 + 0.7);
  float uAmp = uClothWindAmp / 0.14;
  float amp = softFlutter * uClothScale * 0.0072 * (uAmp / (1.0 + 0.65 * uAmp));
  vec3 upRef = abs(uClothWindDir.y) > 0.9 ? vec3(1.0, 0.0, 0.0) : vec3(0.0, 1.0, 0.0);
  vec3 sideDir = normalize(cross(uClothWindDir, upRef));
  clothDelta += (sideDir * waveA + upRef * (0.3 * waveB)) * amp;
${normalPerturb}
}
transformed += clothDelta;`;
}

function patchVertexShaderSource(source, isShaderMaterial) {
  if (
    typeof source !== "string" ||
    !source.includes("#include <skinning_vertex>")
  ) {
    return null;
  }
  if (source.includes(CLOTH_SHADER_TAG)) return source;
  const hasSkinNormal = source.includes("#include <skinnormal_vertex>");
  const hasNormalVertex = source.includes("#include <normal_vertex>");
  const decls = `${CLOTH_SHADER_TAG}
attribute vec3 softOffset;
attribute float softFlutter;
${hasSkinNormal ? "attribute vec3 softNormQ;\n" : ""}uniform float uClothTime;
uniform vec3 uClothWindDir;
uniform float uClothWindAmp;
uniform float uClothScale;
`;
  let vs = decls + source;
  if (hasSkinNormal) {
    vs = vs.replace(
      "#include <skinnormal_vertex>",
      `#include <skinnormal_vertex>
{
  vec3 sqv = softNormQ;
  float sqw = sqrt(max(0.0, 1.0 - dot(sqv, sqv)));
  vec3 sqt = 2.0 * cross(sqv, objectNormal);
  objectNormal = objectNormal + sqw * sqt + cross(sqv, sqt);
  #ifdef USE_TANGENT
    vec3 sqtt = 2.0 * cross(sqv, objectTangent);
    objectTangent = objectTangent + sqw * sqtt + cross(sqv, sqtt);
  #endif
}`,
    );
  }
  vs = vs.replace(
    "#include <skinning_vertex>",
    buildFlutterSnippet(hasSkinNormal, hasNormalVertex, isShaderMaterial),
  );
  return vs;
}

/**
 * Clone and patch a material (both hmLitMaterial ShaderMaterial and standard Three.js
 * materials) to read softOffset/softNormQ/softFlutter attributes without mutating the
 * source asset material or leaking cloned textures. Returns null if incompatible.
 */
export function cloneSoftOverlayMaterial(material, windUniforms) {
  if (!material) return null;
  const uniforms = windUniforms ?? {
    uClothTime: { value: 0 },
    uClothWindDir: { value: { x: -1, y: 0, z: 0 } },
    uClothWindAmp: { value: 0 },
    uClothScale: { value: 1 },
  };

  if (material.isShaderMaterial) {
    const patchedVs = patchVertexShaderSource(material.vertexShader, true);
    if (!patchedVs) return null;
    const copy = material.clone();
    // UniformsUtils.clone() inside ShaderMaterial.clone() clones texture objects;
    // restore shared source texture references so disposal never leaks or double-frees.
    if (material.uniforms && copy.uniforms) {
      for (const [key, entry] of Object.entries(material.uniforms)) {
        if (entry?.value?.isTexture && copy.uniforms[key]) {
          if (
            copy.uniforms[key].value &&
            copy.uniforms[key].value !== entry.value
          ) {
            copy.uniforms[key].value.dispose?.();
          }
          copy.uniforms[key].value = entry.value;
        }
      }
    }
    copy.uniforms.uClothTime = uniforms.uClothTime;
    copy.uniforms.uClothWindDir = uniforms.uClothWindDir;
    copy.uniforms.uClothWindAmp = uniforms.uClothWindAmp;
    copy.uniforms.uClothScale = uniforms.uClothScale;
    copy.vertexShader = patchedVs;
    const prevKey =
      typeof copy.customProgramCacheKey === "function"
        ? copy.customProgramCacheKey.bind(copy)
        : null;
    copy.customProgramCacheKey = () =>
      `${prevKey ? `${prevKey()}|` : ""}hm-cloth-lit-v1`;
    // Keep hmLitMaterial UV transforms synced on the cloned material instance.
    if (copy.userData?.hmLitMaterial === true) {
      const prevBeforeRender = material.onBeforeRender;
      copy.onBeforeRender = function (
        renderer,
        scene,
        camera,
        geometry,
        object,
        group,
      ) {
        if (typeof prevBeforeRender === "function") {
          prevBeforeRender.call(
            this,
            renderer,
            scene,
            camera,
            geometry,
            object,
            group,
          );
        }
        for (const name of ["map", "normalMap", "ormMap"]) {
          const texture = this.uniforms?.[name]?.value;
          const transform = this.uniforms?.[`${name}Transform`]?.value;
          if (!transform) continue;
          if (texture) {
            if (texture.matrixAutoUpdate) texture.updateMatrix();
            transform.copy(texture.matrix);
          } else {
            transform.identity();
          }
        }
      };
    }
    copy.needsUpdate = true;
    return copy;
  }

  // Standard Three.js built-in materials (MeshStandardMaterial, MeshPhysicalMaterial, etc.).
  const copy = material.clone();
  const prevCompile =
    typeof copy.onBeforeCompile === "function"
      ? copy.onBeforeCompile.bind(copy)
      : null;
  const prevKey =
    typeof copy.customProgramCacheKey === "function"
      ? copy.customProgramCacheKey.bind(copy)
      : null;
  copy.onBeforeCompile = (shader, renderer) => {
    if (prevCompile) prevCompile(shader, renderer);
    const patchedVs = patchVertexShaderSource(shader.vertexShader, false);
    if (!patchedVs) return;
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = patchedVs;
  };
  copy.customProgramCacheKey = () =>
    `${prevKey ? `${prevKey()}|` : ""}hm-cloth-std-v1`;
  copy.needsUpdate = true;
  return copy;
}

export function createSoftOverlayShadowMaterials(T) {
  const patch = (mat, key) => {
    mat.onBeforeCompile = (shader) => {
      if (!shader.vertexShader.includes("#include <skinning_vertex>")) return;
      shader.vertexShader =
        "attribute vec3 softOffset;\n" +
        shader.vertexShader.replace(
          "#include <skinning_vertex>",
          "#include <skinning_vertex>\ntransformed += softOffset;",
        );
    };
    mat.customProgramCacheKey = () => key;
    return mat;
  };
  const depth = patch(
    new T.MeshDepthMaterial({
      depthPacking: T.RGBADepthPacking,
      side: T.DoubleSide,
    }),
    "hm-cloth-depth-v1",
  );
  const distance = patch(
    new T.MeshDistanceMaterial({ side: T.DoubleSide }),
    "hm-cloth-dist-v1",
  );
  return {
    depth,
    distance,
    dispose() {
      depth.dispose();
      distance.dispose();
    },
  };
}

/**
 * Create a post-skin displacement overlay over the analysis mesh and bind it
 * non-destructively to only the affected source SkinnedMesh instances.
 */
export function createSoftOverlay(
  T,
  analysisMesh,
  parts,
  panels,
  layerPairs = [],
  { shadowSync = true } = {},
) {
  const geo = analysisMesh.geometry;
  const position = geo.attributes.position;
  const normalAttr = geo.attributes.normal;
  const skinIndex = geo.attributes.skinIndex;
  const skinWeight = geo.attributes.skinWeight;
  const vertCount = position.count;

  const offsetArr = new Float32Array(vertCount * 3);
  const normQArr = new Float32Array(vertCount * 3);
  const gains = new Float32Array(vertCount);
  const rawFlutter = new Float32Array(vertCount);
  const tracked = [];
  const rowByVertex = new Map();

  const grids = [];
  const allNodes = [];
  for (const panel of panels) {
    if (panel.strand.every((c) => c.surfaceSamples)) {
      tracked.push(panel);
      for (const c of panel.strand) {
        c.surfaceBase = c.restPts.map((p) => p.clone());
      }
    }
    const lengths = panel.strand
      .map((c) => c.segLengths.reduce((a, b) => a + b, 0))
      .sort((a, b) => a - b);
    const cols = panel.strand.length;
    const nodes = panel.strand.map((c) => {
      const inv = c.anchorBone.matrixWorld.clone().invert();
      return c.restPts.map((p, j) => {
        const idx = allNodes.length;
        const local = p.clone().applyMatrix4(inv);
        const node = { idx, c, j, local, peers: [] };
        allNodes.push(node);
        return node;
      });
    });
    for (let k = 0; k < cols; k++) {
      const strandNodes = nodes[k];
      const prevCol = panel.closed
        ? nodes[(k - 1 + cols) % cols]
        : nodes[k - 1];
      const nextCol = panel.closed ? nodes[(k + 1) % cols] : nodes[k + 1];
      for (let j = 1; j < strandNodes.length; j++) {
        const peers = strandNodes[j].peers;
        if (strandNodes[j - 1]) peers.push(strandNodes[j - 1].idx);
        if (strandNodes[j + 1]) peers.push(strandNodes[j + 1].idx);
        if (prevCol?.[j]) peers.push(prevCol[j].idx);
        if (nextCol?.[j]) peers.push(nextCol[j].idx);
      }
    }
    grids.push({
      nodes,
      extent: lengths[lengths.length >> 1],
      role: panel.role,
    });
    for (const [i, b] of panel.bindings) {
      gains[i] = b.gain;
      let vProg = 0;
      for (let c = 0; c < b.corners.length; c++) {
        const [col, seg, w] = b.corners[c];
        vProg += w * (seg / Math.max(1, panel.strand[col].segCount));
      }
      rawFlutter[i] = Math.min(1, b.gain * 1.45) * vProg * vProg;
      rowByVertex.set(i, {
        i,
        gain: b.gain,
        panel,
        corners: b.corners.map(([k, m, w]) => [nodes[k][m].idx, w]),
      });
    }
  }

  const totalNodes = allNodes.length;
  const nodeBaseX = new Float32Array(totalNodes);
  const nodeBaseY = new Float32Array(totalNodes);
  const nodeBaseZ = new Float32Array(totalNodes);
  const nodeOffX = new Float32Array(totalNodes);
  const nodeOffY = new Float32Array(totalNodes);
  const nodeOffZ = new Float32Array(totalNodes);
  const nodeSmX = new Float32Array(totalNodes);
  const nodeSmY = new Float32Array(totalNodes);
  const nodeSmZ = new Float32Array(totalNodes);
  const nodeCurX = new Float32Array(totalNodes);
  const nodeCurY = new Float32Array(totalNodes);
  const nodeCurZ = new Float32Array(totalNodes);
  const nodeQx = new Float32Array(totalNodes);
  const nodeQy = new Float32Array(totalNodes);
  const nodeQz = new Float32Array(totalNodes);
  const nodeQw = new Float32Array(totalNodes);
  nodeQw.fill(1);

  for (const panel of tracked) {
    for (const c of panel.strand) {
      c.bindSegLengths = c.segLengths ? Float32Array.from(c.segLengths) : null;
    }
  }

  const index = geo.index;
  const span = new T.Box3()
    .setFromBufferAttribute(position)
    .getSize(new T.Vector3()).y;
  const baseEps = Math.max(1e-6, span * 0.0004);

  // Share displacement DOFs across UV/normal splits within the same P2 part.
  const groups = new Map();
  for (const row of rowByVertex.values()) {
    groups.set(row.i, { ids: [row.i], panel: row.panel });
  }
  const partId = geo.attributes.partId;
  const weld = new Map();
  for (let i = 0; i < vertCount; i++) {
    const key = `${partId?.getX(i) ?? 0}:${Math.round(position.getX(i) * 1e5)},${Math.round(position.getY(i) * 1e5)},${Math.round(position.getZ(i) * 1e5)}`;
    let list = weld.get(key);
    if (!list) {
      list = [];
      weld.set(key, list);
    }
    list.push(i);
  }
  function share(ids) {
    const members = [...new Set(ids.flatMap((i) => groups.get(i).ids))];
    const group = { ids: members, panel: groups.get(ids[0]).panel };
    for (const i of members) groups.set(i, group);
  }
  for (const ids of weld.values()) {
    if (ids.length < 2 || !ids.some((i) => groups.has(i))) continue;
    if (ids.some((i) => !groups.has(i))) {
      for (const i of ids) {
        groups.delete(i);
        gains[i] = 0;
      }
    } else {
      share(ids);
    }
  }
  // When a single panel spans stitched P2 parts (e.g. a wide sleeve split mid-way
  // across two meshes), weld coincident cut-edge vertices into the same DOF and
  // normal group so PBD constraints and shading remain seamless across parts.
  const crossNormBuckets = [];
  const crossWeldedVerts = new Set();
  if (partId) {
    for (const panel of panels) {
      if (!panel.partIds || panel.partIds.size < 2) continue;
      const crossWeld = new Map();
      for (let i = 0; i < vertCount; i++) {
        if (!panel.partIds.has(partId.getX(i))) continue;
        const key = `${Math.round(position.getX(i) * 1e4)},${Math.round(position.getY(i) * 1e4)},${Math.round(position.getZ(i) * 1e4)}`;
        let list = crossWeld.get(key);
        if (!list) {
          list = [];
          crossWeld.set(key, list);
        }
        list.push(i);
      }
      for (const ids of crossWeld.values()) {
        if (ids.length < 2) continue;
        let hasPanel = false;
        let multiPart = false;
        const firstPart = partId.getX(ids[0]);
        for (let k = 0; k < ids.length; k++) {
          const i = ids[k];
          if (partId.getX(i) !== firstPart) multiPart = true;
          if (groups.get(i)?.panel === panel) hasPanel = true;
        }
        if (!hasPanel || !multiPart) continue;
        if (ids.some((i) => groups.get(i)?.panel !== panel)) {
          for (const i of ids) {
            if (groups.get(i)?.panel === panel) {
              groups.delete(i);
              gains[i] = 0;
            }
          }
        } else {
          share(ids);
          crossNormBuckets.push(ids);
          for (let k = 0; k < ids.length; k++) crossWeldedVerts.add(ids[k]);
        }
      }
    }
  }
  for (const [a, b] of layerPairs) {
    const ids = [...a, ...b];
    if (ids.every((i) => groups.has(i))) share(ids);
  }

  const movable = [...new Set(groups.values())];
  const groupCount = movable.length;
  const vertToGroup = new Int32Array(vertCount);
  const invGroupSize = new Float32Array(groupCount + 1);
  let totalMovableVerts = 0;
  for (let g = 0; g < groupCount; g++) {
    const gid = g + 1;
    const ids = movable[g].ids;
    invGroupSize[gid] = 1 / ids.length;
    totalMovableVerts += ids.length;
    for (let k = 0; k < ids.length; k++) vertToGroup[ids[k]] = gid;
  }

  const flutterArr = new Float32Array(vertCount);
  const groupVertStart = new Int32Array(groupCount + 2);
  const groupVerts = new Int32Array(totalMovableVerts);
  let cursor = 0;
  for (let g = 0; g < groupCount; g++) {
    groupVertStart[g + 1] = cursor;
    const ids = movable[g].ids;
    let fSum = 0;
    for (let k = 0; k < ids.length; k++) {
      const v = ids[k];
      groupVerts[cursor++] = v;
      fSum += rawFlutter[v];
    }
    const fShared = fSum / ids.length;
    for (let k = 0; k < ids.length; k++) flutterArr[ids[k]] = fShared;
  }
  groupVertStart[groupCount + 1] = cursor;

  // Build smooth normal groups for movable vertices (weld same-facing UV splits).
  const vertToNormGroup = new Int32Array(vertCount).fill(-1);
  const normGroups = [];
  const addNormBucket = (movableIds) => {
    if (!movableIds.length) return;
    const clusters = [];
    for (let k = 0; k < movableIds.length; k++) {
      const v = movableIds[k];
      const nx = normalAttr ? normalAttr.getX(v) : 0;
      const ny = normalAttr ? normalAttr.getY(v) : 1;
      const nz = normalAttr ? normalAttr.getZ(v) : 0;
      let target = null;
      for (let c = 0; c < clusters.length; c++) {
        const cl = clusters[c];
        if (!normalAttr || cl.nx * nx + cl.ny * ny + cl.nz * nz > 0.5) {
          target = cl;
          break;
        }
      }
      if (target) target.ids.push(v);
      else clusters.push({ nx, ny, nz, ids: [v] });
    }
    for (let c = 0; c < clusters.length; c++) {
      const ng = normGroups.length;
      const list = clusters[c].ids;
      normGroups.push(list);
      for (let m = 0; m < list.length; m++) vertToNormGroup[list[m]] = ng;
    }
  };
  for (const ids of crossNormBuckets) {
    addNormBucket(ids.filter((i) => vertToGroup[i] > 0));
  }
  for (const ids of weld.values()) {
    const movableIds = ids.filter(
      (i) => vertToGroup[i] > 0 && !crossWeldedVerts.has(i),
    );
    addNormBucket(movableIds);
  }
  const normGroupCount = normGroups.length;
  let totalNormVerts = 0;
  for (let g = 0; g < normGroupCount; g++)
    totalNormVerts += normGroups[g].length;
  const normGroupStart = new Int32Array(normGroupCount + 1);
  const normGroupVerts = new Int32Array(totalNormVerts);
  cursor = 0;
  for (let g = 0; g < normGroupCount; g++) {
    normGroupStart[g] = cursor;
    const list = normGroups[g];
    for (let k = 0; k < list.length; k++) normGroupVerts[cursor++] = list[k];
  }
  normGroupStart[normGroupCount] = cursor;

  const windUniforms = {
    uClothTime: { value: 0 },
    uClothWindDir: { value: new T.Vector3(-1, 0, 0) },
    uClothWindAmp: { value: 0 },
    uClothScale: { value: Math.max(0.2, span) },
  };

  // Determine which source SkinnedMeshes actually contain movable cloth vertices.
  const affectedPartIds = new Set();
  for (let g = 0; g < groupCount; g++) {
    const ids = movable[g].ids;
    for (let k = 0; k < ids.length; k++) {
      affectedPartIds.add(partId.getX(ids[k]));
    }
  }

  // Non-destructively attach overlay attributes & patched materials ONLY to affected meshes.
  const shadowMats = shadowSync ? createSoftOverlayShadowMaterials(T) : null;
  const attachedTargets = [];
  const ownedGeometries = [];
  const ownedMaterials = [];
  try {
    for (const part of parts) {
      if (!affectedPartIds.has(part.id)) continue;
      const sourceMesh = part.mesh;
      if (attachedClothMeshes.has(sourceMesh)) continue;
      const origMaterial = sourceMesh.material;
      let patchedMaterial;
      if (Array.isArray(origMaterial)) {
        patchedMaterial = origMaterial.map((mat) =>
          cloneSoftOverlayMaterial(mat, windUniforms),
        );
        if (patchedMaterial.some((mat) => !mat)) {
          for (const mat of patchedMaterial) mat?.dispose?.();
          continue;
        }
        for (const mat of patchedMaterial) ownedMaterials.push(mat);
      } else {
        patchedMaterial = cloneSoftOverlayMaterial(origMaterial, windUniforms);
        if (!patchedMaterial) continue;
        ownedMaterials.push(patchedMaterial);
      }

      const clonedGeo = sourceMesh.geometry.clone();
      ownedGeometries.push(clonedGeo);

      const n = part.vertices;
      const partOffsetArr = new Float32Array(n * 3);
      const partNormQArr = new Float32Array(n * 3);
      const partFlutterArr = new Float32Array(n);
      partFlutterArr.set(flutterArr.subarray(part.offset, part.offset + n));

      const partOffsetAttr = new T.BufferAttribute(partOffsetArr, 3).setUsage(
        T.DynamicDrawUsage,
      );
      const partNormQAttr = new T.BufferAttribute(partNormQArr, 3).setUsage(
        T.DynamicDrawUsage,
      );
      clonedGeo.setAttribute("softOffset", partOffsetAttr);
      clonedGeo.setAttribute("softNormQ", partNormQAttr);
      clonedGeo.setAttribute(
        "softFlutter",
        new T.BufferAttribute(partFlutterArr, 1),
      );

      const origGeometry = sourceMesh.geometry;
      const origDepth = sourceMesh.customDepthMaterial;
      const origDistance = sourceMesh.customDistanceMaterial;
      const origApplyBoneTransform = sourceMesh.applyBoneTransform;
      const baseOffset = part.offset;

      sourceMesh.geometry = clonedGeo;
      sourceMesh.material = patchedMaterial;
      if (shadowMats) {
        sourceMesh.customDepthMaterial = shadowMats.depth;
        sourceMesh.customDistanceMaterial = shadowMats.distance;
      }
      sourceMesh.applyBoneTransform = function (i, target) {
        origApplyBoneTransform.call(this, i, target);
        const o = (baseOffset + i) * 3;
        target.x += offsetArr[o];
        target.y += offsetArr[o + 1];
        target.z += offsetArr[o + 2];
        return target;
      };

      attachedClothMeshes.add(sourceMesh);
      attachedTargets.push({
        part,
        mesh: sourceMesh,
        origGeometry,
        origMaterial,
        origDepth,
        origDistance,
        origApplyBoneTransform,
        partOffsetArr,
        partNormQArr,
        partOffsetAttr,
        partNormQAttr,
      });
    }
  } catch (error) {
    // Roll back any partially attached target cleanly.
    for (const target of attachedTargets) {
      attachedClothMeshes.delete(target.mesh);
      target.mesh.geometry = target.origGeometry;
      target.mesh.material = target.origMaterial;
      target.mesh.customDepthMaterial = target.origDepth;
      target.mesh.customDistanceMaterial = target.origDistance;
      target.mesh.applyBoneTransform = target.origApplyBoneTransform;
    }
    for (const g of ownedGeometries) g.dispose();
    for (const m of ownedMaterials) m.dispose();
    shadowMats?.dispose();
    throw error;
  }

  if (attachedTargets.length === 0) {
    shadowMats?.dispose();
    return null;
  }

  const activeRows = [];
  let totalCorners = 0;
  for (const row of rowByVertex.values()) {
    const gid = vertToGroup[row.i];
    if (!gid) continue;
    activeRows.push(row);
    totalCorners += row.corners.length;
  }
  const rowCount = activeRows.length;
  const rowGroup = new Int32Array(rowCount);
  const rowGain = new Float32Array(rowCount);
  const rowMaxLever = new Float32Array(rowCount);
  const rowCornerStart = new Int32Array(rowCount + 1);
  const rowCornerNode = new Int32Array(totalCorners);
  const rowCornerW = new Float32Array(totalCorners);
  const panelExtentMap = new Map(
    panels.map((p, idx) => [p, grids[idx].extent]),
  );
  const meshScaleVec = new T.Vector3();
  parts[0].mesh.matrixWorld.decompose(
    new T.Vector3(),
    new T.Quaternion(),
    meshScaleVec,
  );
  const invMeshScale =
    1 /
    Math.max(
      1e-4,
      (Math.abs(meshScaleVec.x) +
        Math.abs(meshScaleVec.y) +
        Math.abs(meshScaleVec.z)) /
        3,
    );
  cursor = 0;
  for (let r = 0; r < rowCount; r++) {
    const row = activeRows[r];
    rowGroup[r] = vertToGroup[row.i];
    rowGain[r] = row.gain;
    rowMaxLever[r] = Math.max(
      0.02,
      (panelExtentMap.get(row.panel) ?? 0.25) * invMeshScale * 0.35,
    );
    rowCornerStart[r] = cursor;
    for (let c = 0; c < row.corners.length; c++) {
      rowCornerNode[cursor] = row.corners[c][0];
      rowCornerW[cursor] = row.corners[c][1];
      cursor++;
    }
  }
  rowCornerStart[rowCount] = cursor;

  const rigidBone = new Int32Array(vertCount).fill(-1);
  if (skinIndex && skinWeight) {
    for (let i = 0; i < vertCount; i++) {
      let maxW = 0;
      let maxB = -1;
      let sumW = 0;
      for (let s = 0; s < 4; s++) {
        const w = skinWeight.getComponent(i, s);
        if (w > 0) {
          sumW += w;
          if (w > maxW) {
            maxW = w;
            maxB = skinIndex.getComponent(i, s);
          }
        }
      }
      if (sumW > 0 && maxW >= 0.995 * sumW) rigidBone[i] = maxB;
    }
  }

  const seen = new Set();
  const rawEdges = [];
  const rawNormTris = [];
  const dynVertSet = new Set();
  const edgeA = new T.Vector3();
  const edgeB = new T.Vector3();
  for (let t = 0; t < index.count; t += 3) {
    const v0 = index.getX(t);
    const v1 = index.getX(t + 1);
    const v2 = index.getX(t + 2);
    const ng0 = vertToNormGroup[v0];
    const ng1 = vertToNormGroup[v1];
    const ng2 = vertToNormGroup[v2];
    if (ng0 >= 0 || ng1 >= 0 || ng2 >= 0) {
      rawNormTris.push(v0, v1, v2, ng0, ng1, ng2);
      dynVertSet.add(v0);
      dynVertSet.add(v1);
      dynVertSet.add(v2);
    }
    const tri = [v0, v1, v2];
    for (let k = 0; k < 3; k++) {
      const i = tri[k];
      const j = tri[(k + 1) % 3];
      if (i === j || (!gains[i] && !gains[j])) continue;
      const key = Math.min(i, j) * vertCount + Math.max(i, j);
      if (seen.has(key)) continue;
      seen.add(key);
      const a = vertToGroup[i];
      const b = vertToGroup[j];
      if (a === b) continue;
      const isRigid = rigidBone[i] >= 0 && rigidBone[i] === rigidBone[j];
      const restLen = isRigid
        ? edgeA
            .fromBufferAttribute(position, i)
            .distanceTo(edgeB.fromBufferAttribute(position, j))
        : 0;
      rawEdges.push({ i, j, a, b, isRigid, restLen });
      dynVertSet.add(i);
      dynVertSet.add(j);
    }
  }
  for (let r = 0; r < rowCount; r++) dynVertSet.add(activeRows[r].i);

  const edgeCount = rawEdges.length;

  // Compute topological BFS hop depth from pinned boundary (group 0) so PBD sweeps
  // root-to-tip with parent-weighted convex projection (3-6x faster convergence).
  const groupDepth = new Int32Array(groupCount + 1).fill(0x3fffffff);
  groupDepth[0] = 0;
  {
    const tmpDeg = new Int32Array(groupCount + 1);
    for (let k = 0; k < edgeCount; k++) {
      const e = rawEdges[k];
      if (e.a) tmpDeg[e.a]++;
      if (e.b) tmpDeg[e.b]++;
    }
    const tmpStart = new Int32Array(groupCount + 2);
    let tmpTotal = 0;
    for (let g = 1; g <= groupCount; g++) {
      tmpStart[g] = tmpTotal;
      tmpTotal += tmpDeg[g];
    }
    tmpStart[groupCount + 1] = tmpTotal;
    const tmpCur = Int32Array.from(tmpStart);
    const tmpNbr = new Int32Array(tmpTotal);
    const bfsQ = new Int32Array(groupCount + 1);
    let qHead = 0;
    let qTail = 0;
    for (let k = 0; k < edgeCount; k++) {
      const a = rawEdges[k].a;
      const b = rawEdges[k].b;
      if (a && b) {
        tmpNbr[tmpCur[a]++] = b;
        tmpNbr[tmpCur[b]++] = a;
      } else if (a && groupDepth[a] > 1) {
        groupDepth[a] = 1;
        bfsQ[qTail++] = a;
      } else if (b && groupDepth[b] > 1) {
        groupDepth[b] = 1;
        bfsQ[qTail++] = b;
      }
    }
    while (qHead < qTail) {
      const g = bfsQ[qHead++];
      const nextD = groupDepth[g] + 1;
      const s = tmpStart[g];
      const e = tmpStart[g + 1];
      for (let p = s; p < e; p++) {
        const nb = tmpNbr[p];
        if (nb && nextD < groupDepth[nb]) {
          groupDepth[nb] = nextD;
          bfsQ[qTail++] = nb;
        }
      }
    }
  }
  rawEdges.sort((x, y) => {
    const xd0 = Math.min(groupDepth[x.a], groupDepth[x.b]);
    const yd0 = Math.min(groupDepth[y.a], groupDepth[y.b]);
    if (xd0 !== yd0) return xd0 - yd0;
    return (
      Math.max(groupDepth[x.a], groupDepth[x.b]) -
      Math.max(groupDepth[y.a], groupDepth[y.b])
    );
  });

  const eA = new Int32Array(edgeCount);
  const eB = new Int32Array(edgeCount);
  const eInvMass = new Float32Array(edgeCount);
  const eWeightA = new Float32Array(edgeCount);
  const eWeightB = new Float32Array(edgeCount);
  const eRigid = new Uint8Array(edgeCount);
  const eBaseX = new Float32Array(edgeCount);
  const eBaseY = new Float32Array(edgeCount);
  const eBaseZ = new Float32Array(edgeCount);
  const eMax = new Float32Array(edgeCount);
  const eMaxSq = new Float32Array(edgeCount);
  const eGuardSq = new Float32Array(edgeCount);
  const eMin = new Float32Array(edgeCount);
  const eMinSq = new Float32Array(edgeCount);

  for (let k = 0; k < edgeCount; k++) {
    const e = rawEdges[k];
    eA[k] = e.a;
    eB[k] = e.b;
    eInvMass[k] = e.a && e.b ? 0.5 : 1.0;
    if (!e.a) {
      eWeightA[k] = 0;
      eWeightB[k] = 1;
    } else if (!e.b) {
      eWeightA[k] = 1;
      eWeightB[k] = 0;
    } else {
      const da = groupDepth[e.a];
      const db = groupDepth[e.b];
      if (da < db) {
        eWeightA[k] = 0.2;
        eWeightB[k] = 0.8;
      } else if (db < da) {
        eWeightA[k] = 0.8;
        eWeightB[k] = 0.2;
      } else {
        eWeightA[k] = 0.5;
        eWeightB[k] = 0.5;
      }
    }
    if (e.isRigid) {
      eRigid[k] = 1;
      const mx = 1.38 * e.restLen + baseEps;
      const trig = 1.41 * e.restLen + baseEps;
      const gd = 1.85 * e.restLen + baseEps + 0.006;
      const mn = 0.58 * e.restLen;
      eMax[k] = mx;
      eMaxSq[k] = trig * trig;
      eGuardSq[k] = gd * gd;
      eMin[k] = mn;
      eMinSq[k] = mn * mn;
    }
  }

  // CSR adjacency from movable group -> incident edges for sparse active-queue PBD.
  const groupEdgeDeg = new Int32Array(groupCount + 1);
  for (let k = 0; k < edgeCount; k++) {
    if (eA[k]) groupEdgeDeg[eA[k]]++;
    if (eB[k]) groupEdgeDeg[eB[k]]++;
  }
  const groupEdgeStart = new Int32Array(groupCount + 2);
  let totalInc = 0;
  for (let g = 1; g <= groupCount; g++) {
    groupEdgeStart[g] = totalInc;
    totalInc += groupEdgeDeg[g];
  }
  groupEdgeStart[groupCount + 1] = totalInc;
  const groupEdgeCursor = Int32Array.from(groupEdgeStart);
  const groupEdges = new Int32Array(totalInc);
  for (let k = 0; k < edgeCount; k++) {
    const a = eA[k];
    const b = eB[k];
    if (a) groupEdges[groupEdgeCursor[a]++] = k;
    if (b) groupEdges[groupEdgeCursor[b]++] = k;
  }
  let activeQ = new Int32Array(edgeCount);
  let nextQ = new Int32Array(edgeCount);
  const edgeStamp = new Int32Array(edgeCount);
  const groupStamp = new Int32Array(groupCount + 1);
  let stampCounter = 0;
  let groupStampCounter = 0;

  for (const panel of tracked) {
    for (const c of panel.strand) {
      for (let j = 0; j < c.surfaceSamples.length; j++) {
        const ids = c.surfaceSamples[j].ids;
        dynVertSet.add(ids[0]);
        dynVertSet.add(ids[1]);
        dynVertSet.add(ids[2]);
      }
    }
  }

  const dynVertList = [...dynVertSet];
  const dynVertCount = dynVertList.length;
  const vertToDyn = new Map();
  for (let d = 0; d < dynVertCount; d++) vertToDyn.set(dynVertList[d], d);

  const normTriCount = rawNormTris.length / 6;
  const ntDv = new Int32Array(normTriCount * 3);
  const ntV3 = new Int32Array(normTriCount * 3);
  const ntNg = new Int32Array(normTriCount * 3);
  for (let t = 0; t < normTriCount; t++) {
    const src = t * 6;
    const dst = t * 3;
    const v0 = rawNormTris[src];
    const v1 = rawNormTris[src + 1];
    const v2 = rawNormTris[src + 2];
    ntDv[dst] = vertToDyn.get(v0);
    ntDv[dst + 1] = vertToDyn.get(v1);
    ntDv[dst + 2] = vertToDyn.get(v2);
    ntV3[dst] = v0 * 3;
    ntV3[dst + 1] = v1 * 3;
    ntV3[dst + 2] = v2 * 3;
    ntNg[dst] = rawNormTris[src + 3];
    ntNg[dst + 1] = rawNormTris[src + 4];
    ntNg[dst + 2] = rawNormTris[src + 5];
  }
  const nBaseX = new Float32Array(normGroupCount);
  const nBaseY = new Float32Array(normGroupCount);
  const nBaseZ = new Float32Array(normGroupCount);
  const nFinX = new Float32Array(normGroupCount);
  const nFinY = new Float32Array(normGroupCount);
  const nFinZ = new Float32Array(normGroupCount);

  const eVi = new Int32Array(edgeCount);
  const eVj = new Int32Array(edgeCount);
  for (let k = 0; k < edgeCount; k++) {
    eVi[k] = vertToDyn.get(rawEdges[k].i);
    eVj[k] = vertToDyn.get(rawEdges[k].j);
  }
  const rowDv = new Int32Array(rowCount);
  for (let r = 0; r < rowCount; r++) {
    rowDv[r] = vertToDyn.get(activeRows[r].i);
  }

  const boneToLocal = new Map();
  const usedBoneList = [];
  const dvRestX = new Float32Array(dynVertCount);
  const dvRestY = new Float32Array(dynVertCount);
  const dvRestZ = new Float32Array(dynVertCount);
  const dvPosedX = new Float32Array(dynVertCount);
  const dvPosedY = new Float32Array(dynVertCount);
  const dvPosedZ = new Float32Array(dynVertCount);
  const dvSlotStart = new Int32Array(dynVertCount + 1);
  const dvBoneBuf = [];
  const dvWeightBuf = [];

  for (let d = 0; d < dynVertCount; d++) {
    const v = dynVertList[d];
    dvRestX[d] = position.getX(v);
    dvRestY[d] = position.getY(v);
    dvRestZ[d] = position.getZ(v);
    dvSlotStart[d] = dvBoneBuf.length;
    if (skinIndex && skinWeight) {
      for (let s = 0; s < 4; s++) {
        const w = skinWeight.getComponent(v, s);
        if (w === 0) continue;
        const b = skinIndex.getComponent(v, s);
        let local = boneToLocal.get(b);
        if (local === undefined) {
          local = usedBoneList.length;
          boneToLocal.set(b, local);
          usedBoneList.push(b);
        }
        dvBoneBuf.push(local);
        dvWeightBuf.push(w);
      }
    }
  }
  dvSlotStart[dynVertCount] = dvBoneBuf.length;

  const dvBone = new Int32Array(dvBoneBuf);
  const dvWeight = new Float32Array(dvWeightBuf);
  const usedBoneCount = usedBoneList.length;
  const usedBones = new Int32Array(usedBoneList);
  const skinMats = new Float32Array(usedBoneCount * 16);

  for (const panel of tracked) {
    for (const c of panel.strand) {
      for (let j = 0; j < c.surfaceSamples.length; j++) {
        const s = c.surfaceSamples[j];
        s.dynIds = [
          vertToDyn.get(s.ids[0]),
          vertToDyn.get(s.ids[1]),
          vertToDyn.get(s.ids[2]),
        ];
      }
    }
  }

  const valX = new Float32Array(groupCount + 1);
  const valY = new Float32Array(groupCount + 1);
  const valZ = new Float32Array(groupCount + 1);

  const tmpMatA = new T.Matrix4();
  const tmpMatB = new T.Matrix4();
  const worldToMesh = new T.Matrix4();
  const restVec = new T.Vector3();
  const primaryMesh = parts[0].mesh;

  function syncTargetBuffers(syncNormals = true) {
    for (let i = 0; i < attachedTargets.length; i++) {
      const t = attachedTargets[i];
      const start3 = t.part.offset * 3;
      const len3 = t.part.vertices * 3;
      t.partOffsetArr.set(offsetArr.subarray(start3, start3 + len3));
      t.partOffsetAttr.needsUpdate = true;
      if (syncNormals) {
        t.partNormQArr.set(normQArr.subarray(start3, start3 + len3));
        t.partNormQAttr.needsUpdate = true;
      }
    }
  }

  function refreshSkinMatrices() {
    if (!usedBoneCount) return;
    const bones = primaryMesh.skeleton.bones;
    const inverses = primaryMesh.skeleton.boneInverses;
    const bindM = primaryMesh.bindMatrix;
    const bindInv = primaryMesh.bindMatrixInverse;
    for (let u = 0; u < usedBoneCount; u++) {
      const b = usedBones[u];
      tmpMatA.multiplyMatrices(bones[b].matrixWorld, inverses[b]);
      tmpMatB.multiplyMatrices(bindInv, tmpMatA).multiply(bindM);
      const e = tmpMatB.elements;
      const o = u * 16;
      for (let m = 0; m < 16; m++) skinMats[o + m] = e[m];
    }
  }

  function skinAllDynVertices() {
    for (let d = 0; d < dynVertCount; d++) {
      const start = dvSlotStart[d];
      const end = dvSlotStart[d + 1];
      const rx = dvRestX[d];
      const ry = dvRestY[d];
      const rz = dvRestZ[d];
      let px = 0;
      let py = 0;
      let pz = 0;
      for (let s = start; s < end; s++) {
        const o = dvBone[s] * 16;
        const w = dvWeight[s];
        px +=
          (skinMats[o] * rx +
            skinMats[o + 4] * ry +
            skinMats[o + 8] * rz +
            skinMats[o + 12]) *
          w;
        py +=
          (skinMats[o + 1] * rx +
            skinMats[o + 5] * ry +
            skinMats[o + 9] * rz +
            skinMats[o + 13]) *
          w;
        pz +=
          (skinMats[o + 2] * rx +
            skinMats[o + 6] * ry +
            skinMats[o + 10] * rz +
            skinMats[o + 14]) *
          w;
      }
      dvPosedX[d] = px;
      dvPosedY[d] = py;
      dvPosedZ[d] = pz;
    }
  }

  function sampleSurfaceFast(s, target) {
    const mw = primaryMesh.matrixWorld.elements;
    const d0 = s.dynIds[0];
    const d1 = s.dynIds[1];
    const d2 = s.dynIds[2];
    const w0 = s.weights[0];
    const w1 = s.weights[1];
    const w2 = s.weights[2];
    const lx = dvPosedX[d0] * w0 + dvPosedX[d1] * w1 + dvPosedX[d2] * w2;
    const ly = dvPosedY[d0] * w0 + dvPosedY[d1] * w1 + dvPosedY[d2] * w2;
    const lz = dvPosedZ[d0] * w0 + dvPosedZ[d1] * w1 + dvPosedZ[d2] * w2;
    target.set(
      mw[0] * lx + mw[4] * ly + mw[8] * lz + mw[12],
      mw[1] * lx + mw[5] * ly + mw[9] * lz + mw[13],
      mw[2] * lx + mw[6] * ly + mw[10] * lz + mw[14],
    );
    return target;
  }

  let skinStampedFrame = -1;
  let frameCounter = 0;

  function ensureSkinnedThisTick() {
    if (skinStampedFrame === frameCounter) return;
    refreshSkinMatrices();
    skinAllDynVertices();
    skinStampedFrame = frameCounter;
  }

  function track(reset = false) {
    frameCounter++;
    if (!tracked.length) return;
    ensureSkinnedThisTick();
    for (const panel of tracked) {
      for (const c of panel.strand) {
        const bindLens = c.bindSegLengths;
        for (let j = 0; j < c.p.length; j++) {
          sampleSurfaceFast(c.surfaceSamples[j], restVec);
          if (reset || !c.surfaceReady) {
            c.p[j].copy(restVec);
            c.prev[j].copy(restVec);
          }
          c.surfaceBase[j].copy(restVec);
          if (j) {
            const posedLen = c.surfaceBase[j - 1].distanceTo(restVec);
            if (bindLens) {
              const bl = bindLens[j - 1];
              // Keep lower floor against folded-armpit collapse without capping
              // upper length so coat/skirt chains never yank the hem upward.
              c.segLengths[j - 1] = Math.max(bl * 0.85, posedLen);
            } else {
              c.segLengths[j - 1] = posedLen;
            }
          }
          if (j >= 2 && c.bendLengths) {
            c.bendLengths[j - 2] = c.segLengths[j - 2] + c.segLengths[j - 1];
          }
        }
        if (reset || !c.surfaceReady) {
          c.anchorPrev.copy(c.surfaceBase[0]);
        }
        c.surfaceReady = true;
      }
      const nCols = panel.strand.length;
      const limit = nCols - (panel.closed ? 0 : 1);
      if (reset || !panel.acrossReady) {
        for (let k = 0; k < limit; k++) {
          const a = panel.strand[k].surfaceBase;
          const b = panel.strand[(k + 1) % nCols].surfaceBase;
          for (let j = 0; j < a.length; j++) {
            panel.across[k][j] = a[j].distanceTo(b[j]);
            if (j + 1 < a.length) {
              panel.shear[k][j][0] = a[j].distanceTo(b[j + 1]);
              panel.shear[k][j][1] = a[j + 1].distanceTo(b[j]);
            }
          }
        }
        if (panel.bendAcross) {
          for (let k = 0; k < panel.bendAcross.length; k++) {
            const a = panel.strand[k].surfaceBase;
            const b = panel.strand[(k + 2) % nCols].surfaceBase;
            for (let j = 0; j < a.length; j++) {
              panel.bendAcross[k][j] = a[j].distanceTo(b[j]);
            }
          }
        }
        panel.acrossReady = true;
      }
    }
  }

  function updateSmoothNormals() {
    if (!normTriCount) return;
    nBaseX.fill(0);
    nBaseY.fill(0);
    nBaseZ.fill(0);
    nFinX.fill(0);
    nFinY.fill(0);
    nFinZ.fill(0);
    for (let t = 0; t < normTriCount; t++) {
      const t3 = t * 3;
      const d0 = ntDv[t3];
      const d1 = ntDv[t3 + 1];
      const d2 = ntDv[t3 + 2];
      const x0 = dvPosedX[d0];
      const y0 = dvPosedY[d0];
      const z0 = dvPosedZ[d0];
      const e1x = dvPosedX[d1] - x0;
      const e1y = dvPosedY[d1] - y0;
      const e1z = dvPosedZ[d1] - z0;
      const e2x = dvPosedX[d2] - x0;
      const e2y = dvPosedY[d2] - y0;
      const e2z = dvPosedZ[d2] - z0;
      const bnx = e1y * e2z - e1z * e2y;
      const bny = e1z * e2x - e1x * e2z;
      const bnz = e1x * e2y - e1y * e2x;

      const o0 = ntV3[t3];
      const o1 = ntV3[t3 + 1];
      const o2 = ntV3[t3 + 2];
      const ox0 = offsetArr[o0];
      const oy0 = offsetArr[o0 + 1];
      const oz0 = offsetArr[o0 + 2];
      const f1x = e1x + offsetArr[o1] - ox0;
      const f1y = e1y + offsetArr[o1 + 1] - oy0;
      const f1z = e1z + offsetArr[o1 + 2] - oz0;
      const f2x = e2x + offsetArr[o2] - ox0;
      const f2y = e2y + offsetArr[o2 + 1] - oy0;
      const f2z = e2z + offsetArr[o2 + 2] - oz0;
      const fnx = f1y * f2z - f1z * f2y;
      const fny = f1z * f2x - f1x * f2z;
      const fnz = f1x * f2y - f1y * f2x;

      const g0 = ntNg[t3];
      const g1 = ntNg[t3 + 1];
      const g2 = ntNg[t3 + 2];
      if (g0 >= 0) {
        nBaseX[g0] += bnx;
        nBaseY[g0] += bny;
        nBaseZ[g0] += bnz;
        nFinX[g0] += fnx;
        nFinY[g0] += fny;
        nFinZ[g0] += fnz;
      }
      if (g1 >= 0) {
        nBaseX[g1] += bnx;
        nBaseY[g1] += bny;
        nBaseZ[g1] += bnz;
        nFinX[g1] += fnx;
        nFinY[g1] += fny;
        nFinZ[g1] += fnz;
      }
      if (g2 >= 0) {
        nBaseX[g2] += bnx;
        nBaseY[g2] += bny;
        nBaseZ[g2] += bnz;
        nFinX[g2] += fnx;
        nFinY[g2] += fny;
        nFinZ[g2] += fnz;
      }
    }

    for (let g = 0; g < normGroupCount; g++) {
      const bx0 = nBaseX[g];
      const by0 = nBaseY[g];
      const bz0 = nBaseZ[g];
      const fx0 = nFinX[g];
      const fy0 = nFinY[g];
      const fz0 = nFinZ[g];
      const bLen2 = bx0 * bx0 + by0 * by0 + bz0 * bz0;
      const fLen2 = fx0 * fx0 + fy0 * fy0 + fz0 * fz0;
      let qx = 0;
      let qy = 0;
      let qz = 0;
      if (bLen2 > 1e-18 && fLen2 > 1e-18) {
        const invB = 1 / Math.sqrt(bLen2);
        const invF = 1 / Math.sqrt(fLen2);
        const ax = bx0 * invB;
        const ay = by0 * invB;
        const az = bz0 * invB;
        const bx = fx0 * invF;
        const by = fy0 * invF;
        const bz = fz0 * invF;
        const dot = ax * bx + ay * by + az * bz;
        if (dot < 0.999999) {
          if (dot > -0.9999) {
            const cx = ay * bz - az * by;
            const cy = az * bx - ax * bz;
            const cz = ax * by - ay * bx;
            const w = 1 + dot;
            const invQ = 1 / Math.sqrt(cx * cx + cy * cy + cz * cz + w * w);
            qx = cx * invQ;
            qy = cy * invQ;
            qz = cz * invQ;
          } else {
            let ux = 1 - ax * ax;
            let uy = -ax * ay;
            let uz = -ax * az;
            if (ux * ux + uy * uy + uz * uz < 1e-6) {
              ux = -ay * ax;
              uy = 1 - ay * ay;
              uz = -ay * az;
            }
            const invU = 1 / (Math.hypot(ux, uy, uz) || 1);
            qx = ux * invU;
            qy = uy * invU;
            qz = uz * invU;
          }
        }
      }
      const start = normGroupStart[g];
      const end = normGroupStart[g + 1];
      for (let p = start; p < end; p++) {
        const o = normGroupVerts[p] * 3;
        normQArr[o] = qx;
        normQArr[o + 1] = qy;
        normQArr[o + 2] = qz;
      }
    }
  }

  function setWind(time, wx, wy, wz, amp) {
    worldToMesh.copy(primaryMesh.matrixWorld).invert();
    const lm = worldToMesh.elements;
    const lx = lm[0] * wx + lm[4] * wy + lm[8] * wz;
    const ly = lm[1] * wx + lm[5] * wy + lm[9] * wz;
    const lz = lm[2] * wx + lm[6] * wy + lm[10] * wz;
    const len = Math.hypot(lx, ly, lz);
    if (len > 1e-6) {
      windUniforms.uClothWindDir.value.set(lx / len, ly / len, lz / len);
    }
    windUniforms.uClothTime.value = time;
    windUniforms.uClothWindAmp.value = Math.max(0, amp);
  }

  function clear() {
    offsetArr.fill(0);
    normQArr.fill(0);
    windUniforms.uClothWindAmp.value = 0;
    frameCounter++;
    syncTargetBuffers();
  }

  let disposed = false;
  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const target of attachedTargets) {
      attachedClothMeshes.delete(target.mesh);
      target.mesh.geometry = target.origGeometry;
      target.mesh.material = target.origMaterial;
      target.mesh.customDepthMaterial = target.origDepth;
      target.mesh.customDistanceMaterial = target.origDistance;
      target.mesh.applyBoneTransform = target.origApplyBoneTransform;
    }
    attachedTargets.length = 0;
    for (const g of ownedGeometries) g.dispose();
    ownedGeometries.length = 0;
    for (const m of ownedMaterials) m.dispose();
    ownedMaterials.length = 0;
    shadowMats?.dispose();
  }

  return {
    gains,
    windUniforms,
    attachedMeshCount: attachedTargets.length,
    movableVertexCount: totalMovableVerts,
    setWind,
    track,
    reset() {
      if (disposed) return;
      track(true);
      clear();
    },
    clear() {
      if (disposed) return;
      clear();
    },
    update(
      follow = 1,
      maxPbdPasses = 32,
      smoothAlpha = 0.22,
      shouldUpdateNormals = true,
    ) {
      if (disposed) return;
      if (dynVertCount > 0) ensureSkinnedThisTick();
      const sAlpha = Math.max(0, Math.min(0.4, Number(smoothAlpha) || 0));
      const sSelf = 1 - sAlpha;

      worldToMesh.copy(primaryMesh.matrixWorld).invert();
      const lm = worldToMesh.elements;
      const l00 = lm[0];
      const l01 = lm[4];
      const l02 = lm[8];
      const l03 = lm[12];
      const l10 = lm[1];
      const l11 = lm[5];
      const l12 = lm[9];
      const l13 = lm[13];
      const l20 = lm[2];
      const l21 = lm[6];
      const l22 = lm[10];
      const l23 = lm[14];

      for (let g = 0; g < grids.length; g++) {
        const { nodes, extent, role } = grids[g];
        const baseLimit = Math.max(
          0.001,
          extent * (role === "sleeve" || role === "sash" ? 2.6 : 1.85),
        );
        for (let k = 0; k < nodes.length; k++) {
          const strand = nodes[k];
          for (let j = 0; j < strand.length; j++) {
            const n = strand[j];
            const idx = n.idx;
            let rx;
            let ry;
            let rz;
            const sb = n.c.surfaceBase;
            if (sb) {
              const base = sb[j];
              rx = base.x;
              ry = base.y;
              rz = base.z;
            } else {
              restVec.copy(n.local).applyMatrix4(n.c.anchorBone.matrixWorld);
              rx = restVec.x;
              ry = restVec.y;
              rz = restVec.z;
            }
            nodeBaseX[idx] = l00 * rx + l01 * ry + l02 * rz + l03;
            nodeBaseY[idx] = l10 * rx + l11 * ry + l12 * rz + l13;
            nodeBaseZ[idx] = l20 * rx + l21 * ry + l22 * rz + l23;
            if (!j) {
              nodeOffX[idx] = 0;
              nodeOffY[idx] = 0;
              nodeOffZ[idx] = 0;
              continue;
            }
            const cur = n.c.p[j];
            let ox = cur.x - rx;
            let oy = cur.y - ry;
            let oz = cur.z - rz;
            const lenSq = ox * ox + oy * oy + oz * oz;
            if (!Number.isFinite(lenSq)) {
              nodeOffX[idx] = 0;
              nodeOffY[idx] = 0;
              nodeOffZ[idx] = 0;
              continue;
            }
            if (lenSq > 1e-16) {
              const len = Math.sqrt(lenSq);
              const lim =
                baseLimit * Math.min(1, 0.45 + (0.85 * j) / n.c.segCount);
              const s = (lim * Math.tanh(len / lim)) / len;
              ox *= s;
              oy *= s;
              oz *= s;
            }
            nodeOffX[idx] = l00 * ox + l01 * oy + l02 * oz;
            nodeOffY[idx] = l10 * ox + l11 * oy + l12 * oz;
            nodeOffZ[idx] = l20 * ox + l21 * oy + l22 * oz;
          }
        }
        for (let k = 0; k < nodes.length; k++) {
          const strand = nodes[k];
          for (let j = 0; j < strand.length; j++) {
            const n = strand[j];
            const idx = n.idx;
            if (!j) {
              nodeSmX[idx] = 0;
              nodeSmY[idx] = 0;
              nodeSmZ[idx] = 0;
              nodeCurX[idx] = nodeBaseX[idx];
              nodeCurY[idx] = nodeBaseY[idx];
              nodeCurZ[idx] = nodeBaseZ[idx];
              continue;
            }
            const peers = n.peers;
            const count = peers.length;
            const ox = nodeOffX[idx];
            const oy = nodeOffY[idx];
            const oz = nodeOffZ[idx];
            if (!count) {
              nodeSmX[idx] = ox;
              nodeSmY[idx] = oy;
              nodeSmZ[idx] = oz;
            } else {
              let sx = 0;
              let sy = 0;
              let sz = 0;
              for (let p = 0; p < count; p++) {
                const pi = peers[p];
                sx += nodeOffX[pi];
                sy += nodeOffY[pi];
                sz += nodeOffZ[pi];
              }
              const inv = sAlpha / count;
              nodeSmX[idx] = ox * sSelf + sx * inv;
              nodeSmY[idx] = oy * sSelf + sy * inv;
              nodeSmZ[idx] = oz * sSelf + sz * inv;
            }
            nodeCurX[idx] = nodeBaseX[idx] + nodeSmX[idx];
            nodeCurY[idx] = nodeBaseY[idx] + nodeSmY[idx];
            nodeCurZ[idx] = nodeBaseZ[idx] + nodeSmZ[idx];
          }
          // Per-node shortest-arc rotation frame so 3D cloth volume (wide sleeves, cuffs,
          // lined capes) rotates rigidly into vertical drape instead of shearing.
          nodeQx[strand[0].idx] = 0;
          nodeQy[strand[0].idx] = 0;
          nodeQz[strand[0].idx] = 0;
          nodeQw[strand[0].idx] = 1;
          const lastJ = strand.length - 1;
          for (let j = 1; j <= lastJ; j++) {
            const iPrev = strand[j - 1].idx;
            const iCur = strand[j].idx;
            const iNext = j < lastJ ? strand[j + 1].idx : iCur;
            const ux0 = nodeBaseX[iNext] - nodeBaseX[iPrev];
            const uy0 = nodeBaseY[iNext] - nodeBaseY[iPrev];
            const uz0 = nodeBaseZ[iNext] - nodeBaseZ[iPrev];
            const vx0 = nodeCurX[iNext] - nodeCurX[iPrev];
            const vy0 = nodeCurY[iNext] - nodeCurY[iPrev];
            const vz0 = nodeCurZ[iNext] - nodeCurZ[iPrev];
            const uLen2 = ux0 * ux0 + uy0 * uy0 + uz0 * uz0;
            const vLen2 = vx0 * vx0 + vy0 * vy0 + vz0 * vz0;
            let qx = 0;
            let qy = 0;
            let qz = 0;
            let qw = 1;
            if (uLen2 > 1e-12 && vLen2 > 1e-12) {
              const invU = 1 / Math.sqrt(uLen2);
              const invV = 1 / Math.sqrt(vLen2);
              const ux = ux0 * invU;
              const uy = uy0 * invU;
              const uz = uz0 * invU;
              const vx = vx0 * invV;
              const vy = vy0 * invV;
              const vz = vz0 * invV;
              const dot = ux * vx + uy * vy + uz * vz;
              if (dot < 0.999999) {
                if (dot > -0.9999) {
                  const cx = uy * vz - uz * vy;
                  const cy = uz * vx - ux * vz;
                  const cz = ux * vy - uy * vx;
                  const w = 1 + dot;
                  const invQ =
                    1 / Math.sqrt(cx * cx + cy * cy + cz * cz + w * w);
                  qx = cx * invQ;
                  qy = cy * invQ;
                  qz = cz * invQ;
                  qw = w * invQ;
                } else {
                  let ax = 1 - ux * ux;
                  let ay = -ux * uy;
                  let az = -ux * uz;
                  if (ax * ax + ay * ay + az * az < 1e-6) {
                    ax = -uy * ux;
                    ay = 1 - uy * uy;
                    az = -uy * uz;
                  }
                  const invA = 1 / (Math.hypot(ax, ay, az) || 1);
                  qx = ax * invA;
                  qy = ay * invA;
                  qz = az * invA;
                  qw = 0;
                }
              }
            }
            nodeQx[iCur] = qx;
            nodeQy[iCur] = qy;
            nodeQz[iCur] = qz;
            nodeQw[iCur] = qw;
          }
        }
      }

      valX.fill(0, 1);
      valY.fill(0, 1);
      valZ.fill(0, 1);
      for (let r = 0; r < rowCount; r++) {
        const g = rowGroup[r];
        const gf = rowGain[r] * follow;
        const scale = gf < 1 ? gf : 1;
        let dx = 0;
        let dy = 0;
        let dz = 0;
        let bx = 0;
        let by = 0;
        let bz = 0;
        let qx = 0;
        let qy = 0;
        let qz = 0;
        let qw = 0;
        const start = rowCornerStart[r];
        const end = rowCornerStart[r + 1];
        for (let c = start; c < end; c++) {
          const ni = rowCornerNode[c];
          const w = rowCornerW[c];
          dx += nodeSmX[ni] * w;
          dy += nodeSmY[ni] * w;
          dz += nodeSmZ[ni] * w;
          bx += nodeBaseX[ni] * w;
          by += nodeBaseY[ni] * w;
          bz += nodeBaseZ[ni] * w;
          qx += nodeQx[ni] * w;
          qy += nodeQy[ni] * w;
          qz += nodeQz[ni] * w;
          qw += nodeQw[ni] * w;
        }
        let fdx = dx * scale;
        let fdy = dy * scale;
        let fdz = dz * scale;
        const qLen2 = qx * qx + qy * qy + qz * qz + qw * qw;
        if (qLen2 > 1e-12 && scale > 1e-4) {
          const invQ = 1 / Math.sqrt(qLen2);
          qx *= invQ;
          qy *= invQ;
          qz *= invQ;
          qw *= invQ;
          let sqx = qx * scale;
          let sqy = qy * scale;
          let sqz = qz * scale;
          let sqw = 1 + (qw - 1) * scale;
          const sqInv =
            1 / Math.sqrt(sqx * sqx + sqy * sqy + sqz * sqz + sqw * sqw);
          sqx *= sqInv;
          sqy *= sqInv;
          sqz *= sqInv;
          sqw *= sqInv;

          const dv = rowDv[r];
          let rx = dvPosedX[dv] - bx;
          let ry = dvPosedY[dv] - by;
          let rz = dvPosedZ[dv] - bz;
          const rLen2 = rx * rx + ry * ry + rz * rz;
          const maxLev = rowMaxLever[r];
          if (rLen2 > maxLev * maxLev) {
            const sLev = maxLev / Math.sqrt(rLen2);
            rx *= sLev;
            ry *= sLev;
            rz *= sLev;
          }
          const tx = 2 * (sqy * rz - sqz * ry);
          const ty = 2 * (sqz * rx - sqx * rz);
          const tz = 2 * (sqx * ry - sqy * rx);
          fdx += sqw * tx + (sqy * tz - sqz * ty);
          fdy += sqw * ty + (sqz * tx - sqx * tz);
          fdz += sqw * tz + (sqx * ty - sqy * tx);
        }
        valX[g] += fdx;
        valY[g] += fdy;
        valZ[g] += fdz;
      }
      for (let g = 1; g <= groupCount; g++) {
        const inv = invGroupSize[g];
        valX[g] *= inv;
        valY[g] *= inv;
        valZ[g] *= inv;
      }

      for (let k = 0; k < edgeCount; k++) {
        const vi = eVi[k];
        const vj = eVj[k];
        const bx = dvPosedX[vi] - dvPosedX[vj];
        const by = dvPosedY[vi] - dvPosedY[vj];
        const bz = dvPosedZ[vi] - dvPosedZ[vj];
        eBaseX[k] = bx;
        eBaseY[k] = by;
        eBaseZ[k] = bz;
        if (!eRigid[k]) {
          const rest = Math.sqrt(bx * bx + by * by + bz * bz);
          const mx = 1.38 * rest + baseEps;
          const trig = 1.41 * rest + baseEps;
          const gd = 1.85 * rest + baseEps + 0.006;
          const mn = 0.58 * rest;
          eMax[k] = mx;
          eMaxSq[k] = trig * trig;
          eGuardSq[k] = gd * gd;
          eMin[k] = mn;
          eMinSq[k] = mn * mn;
        }
      }

      // Step 1: 2 light anti-collapse passes BEFORE pure-convex stretch projection.
      for (let pass = 0; pass < 2; pass++) {
        let pushed = false;
        for (let k = 0; k < edgeCount; k++) {
          const a = eA[k];
          const b = eB[k];
          const ex = eBaseX[k] + (valX[a] - valX[b]);
          const ey = eBaseY[k] + (valY[a] - valY[b]);
          const ez = eBaseZ[k] + (valZ[a] - valZ[b]);
          const d2 = ex * ex + ey * ey + ez * ez;
          if (d2 >= eMinSq[k] || d2 <= 1e-14) continue;
          const d = Math.sqrt(d2);
          const f = ((eMin[k] - d) / d) * eInvMass[k] * 0.35;
          const cx = ex * f;
          const cy = ey * f;
          const cz = ez * f;
          if (a) {
            valX[a] += cx;
            valY[a] += cy;
            valZ[a] += cz;
          }
          if (b) {
            valX[b] -= cx;
            valY[b] -= cy;
            valZ[b] -= cz;
          }
          pushed = true;
        }
        if (!pushed) break;
      }

      // Step 2: Pure-convex PBD upper-bound edge-length projection via CSR active-edge queue.
      let curCount = 0;
      let nextCount = 0;
      if (++stampCounter >= 0x70000000) {
        edgeStamp.fill(0);
        stampCounter = 1;
      }
      let st = stampCounter;
      for (let k = 0; k < edgeCount; k++) {
        const a = eA[k];
        const b = eB[k];
        const ex = eBaseX[k] + (valX[a] - valX[b]);
        const ey = eBaseY[k] + (valY[a] - valY[b]);
        const ez = eBaseZ[k] + (valZ[a] - valZ[b]);
        const d2 = ex * ex + ey * ey + ez * ez;
        if (d2 <= eMaxSq[k]) continue;
        const d = Math.sqrt(d2);
        const f = (d - eMax[k]) / d;
        const cx = ex * f;
        const cy = ey * f;
        const cz = ez * f;
        const wa = eWeightA[k];
        const wb = eWeightB[k];
        if (wa > 0) {
          valX[a] -= cx * wa;
          valY[a] -= cy * wa;
          valZ[a] -= cz * wa;
          const gs = groupEdgeStart[a];
          const ge = groupEdgeStart[a + 1];
          for (let p = gs; p < ge; p++) {
            const ek = groupEdges[p];
            if (edgeStamp[ek] !== st) {
              edgeStamp[ek] = st;
              activeQ[curCount++] = ek;
            }
          }
        }
        if (wb > 0) {
          valX[b] += cx * wb;
          valY[b] += cy * wb;
          valZ[b] += cz * wb;
          const gs = groupEdgeStart[b];
          const ge = groupEdgeStart[b + 1];
          for (let p = gs; p < ge; p++) {
            const ek = groupEdges[p];
            if (edgeStamp[ek] !== st) {
              edgeStamp[ek] = st;
              activeQ[curCount++] = ek;
            }
          }
        }
      }
      const passLimit = Math.max(4, maxPbdPasses | 0);
      for (let pass = 1; pass < passLimit && curCount > 0; pass++) {
        nextCount = 0;
        if (++stampCounter >= 0x70000000) {
          edgeStamp.fill(0);
          stampCounter = 1;
        }
        st = stampCounter;
        for (let idx = 0; idx < curCount; idx++) {
          const k = activeQ[idx];
          const a = eA[k];
          const b = eB[k];
          const ex = eBaseX[k] + (valX[a] - valX[b]);
          const ey = eBaseY[k] + (valY[a] - valY[b]);
          const ez = eBaseZ[k] + (valZ[a] - valZ[b]);
          const d2 = ex * ex + ey * ey + ez * ez;
          if (d2 <= eMaxSq[k]) continue;
          const d = Math.sqrt(d2);
          const f = (d - eMax[k]) / d;
          const cx = ex * f;
          const cy = ey * f;
          const cz = ez * f;
          const wa = eWeightA[k];
          const wb = eWeightB[k];
          if (wa > 0) {
            valX[a] -= cx * wa;
            valY[a] -= cy * wa;
            valZ[a] -= cz * wa;
            const gs = groupEdgeStart[a];
            const ge = groupEdgeStart[a + 1];
            for (let p = gs; p < ge; p++) {
              const ek = groupEdges[p];
              if (edgeStamp[ek] !== st) {
                edgeStamp[ek] = st;
                nextQ[nextCount++] = ek;
              }
            }
          }
          if (wb > 0) {
            valX[b] += cx * wb;
            valY[b] += cy * wb;
            valZ[b] += cz * wb;
            const gs = groupEdgeStart[b];
            const ge = groupEdgeStart[b + 1];
            for (let p = gs; p < ge; p++) {
              const ek = groupEdges[p];
              if (edgeStamp[ek] !== st) {
                edgeStamp[ek] = st;
                nextQ[nextCount++] = ek;
              }
            }
          }
        }
        const tmp = activeQ;
        activeQ = nextQ;
        nextQ = tmp;
        curCount = nextCount;
      }
      // Localized tear-safety guard: only activate when a residual active edge
      // actually exceeds the severe-risk threshold (eGuardSq, ~1.85x rest), and
      // only contract the locally affected groups rather than snapping the whole
      // character's displacement (which otherwise creates frame-to-frame strobe pops).
      for (let guard = 0; guard < 3 && curCount > 0; guard++) {
        let hasSevere = false;
        for (let idx = 0; idx < curCount; idx++) {
          const k = activeQ[idx];
          const a = eA[k];
          const b = eB[k];
          const ex = eBaseX[k] + (valX[a] - valX[b]);
          const ey = eBaseY[k] + (valY[a] - valY[b]);
          const ez = eBaseZ[k] + (valZ[a] - valZ[b]);
          if (ex * ex + ey * ey + ez * ez > eGuardSq[k]) {
            hasSevere = true;
            break;
          }
        }
        if (!hasSevere) break;
        if (++groupStampCounter >= 0x70000000) {
          groupStamp.fill(0);
          groupStampCounter = 1;
        }
        const gst = groupStampCounter;
        for (let idx = 0; idx < curCount; idx++) {
          const k = activeQ[idx];
          const a = eA[k];
          const b = eB[k];
          if (a && groupStamp[a] !== gst) {
            groupStamp[a] = gst;
            valX[a] *= 0.88;
            valY[a] *= 0.88;
            valZ[a] *= 0.88;
          }
          if (b && groupStamp[b] !== gst) {
            groupStamp[b] = gst;
            valX[b] *= 0.88;
            valY[b] *= 0.88;
            valZ[b] *= 0.88;
          }
        }
        for (let pass = 0; pass < 10 && curCount > 0; pass++) {
          nextCount = 0;
          if (++stampCounter >= 0x70000000) {
            edgeStamp.fill(0);
            stampCounter = 1;
          }
          st = stampCounter;
          for (let idx = 0; idx < curCount; idx++) {
            const k = activeQ[idx];
            const a = eA[k];
            const b = eB[k];
            const ex = eBaseX[k] + (valX[a] - valX[b]);
            const ey = eBaseY[k] + (valY[a] - valY[b]);
            const ez = eBaseZ[k] + (valZ[a] - valZ[b]);
            const d2 = ex * ex + ey * ey + ez * ez;
            if (d2 <= eMaxSq[k]) continue;
            const d = Math.sqrt(d2);
            const f = (d - eMax[k]) / d;
            const cx = ex * f;
            const cy = ey * f;
            const cz = ez * f;
            const wa = eWeightA[k];
            const wb = eWeightB[k];
            if (wa > 0) {
              valX[a] -= cx * wa;
              valY[a] -= cy * wa;
              valZ[a] -= cz * wa;
              const gs = groupEdgeStart[a];
              const ge = groupEdgeStart[a + 1];
              for (let p = gs; p < ge; p++) {
                const ek = groupEdges[p];
                if (edgeStamp[ek] !== st) {
                  edgeStamp[ek] = st;
                  nextQ[nextCount++] = ek;
                }
              }
            }
            if (wb > 0) {
              valX[b] += cx * wb;
              valY[b] += cy * wb;
              valZ[b] += cz * wb;
              const gs = groupEdgeStart[b];
              const ge = groupEdgeStart[b + 1];
              for (let p = gs; p < ge; p++) {
                const ek = groupEdges[p];
                if (edgeStamp[ek] !== st) {
                  edgeStamp[ek] = st;
                  nextQ[nextCount++] = ek;
                }
              }
            }
          }
          const tmp = activeQ;
          activeQ = nextQ;
          nextQ = tmp;
          curCount = nextCount;
        }
      }

      for (let g = 1; g <= groupCount; g++) {
        const vx = valX[g];
        const vy = valY[g];
        const vz = valZ[g];
        const start = groupVertStart[g];
        const end = groupVertStart[g + 1];
        for (let p = start; p < end; p++) {
          const o = groupVerts[p] * 3;
          offsetArr[o] = vx;
          offsetArr[o + 1] = vy;
          offsetArr[o + 2] = vz;
        }
      }
      if (shouldUpdateNormals) updateSmoothNormals();
      syncTargetBuffers(shouldUpdateNormals);
    },
    dispose,
  };
}
