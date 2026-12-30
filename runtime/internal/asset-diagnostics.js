function freezeLodBucket(bucket) {
  if (!bucket) return null;
  return Object.freeze({
    total: bucket.total,
    byLevel: Object.freeze(Array.isArray(bucket.byLevel) ? bucket.byLevel.slice() : []),
    shadowOff: bucket.shadowOff,
    culled: bucket.culled,
    instancedBatches: bucket.instancedBatches
  });
}
export function scanAssetScene({ root, manifest, registeredRoots, rootSlotIds, consumedSurfaceIds, maxOwners, lod }) {
  if (!root) {
    return {
      scene: {
        unregisteredMeshCount: null,
        totalMeshCount: null,
        unplacedSlotIds: null,
        declaredSlotCount: null,
        triangles: null,
        lod: null
      },
      shadowLightCount: null
    };
  }
  let total = 0;
  let unregistered = 0;
  let shadowLights = 0;
  let sceneTriangles = 0;
  // geometry.uuid → 单件面数。去重后的合计才是**真正占显存**的那份：实例化不额外上传几何。
  const uniqueGeometry = new Map();
  // 归属键 → 累计。键优先用 slotId（声明侧稳定标识），未登记的退到 name/type。
  const owners = new Map();
  /**
   * 这一帧的场景里**真的出现过**的槽位（slotId → true）。
   *
   * ★ 判据是「在场景里」，不是「调过 create」★ create() 了却没 scene.add 的一样是没用上，
   * 而声明方最容易漏的正是那一步（建了个函数、忘了调）。
   *
   * 它的用途是**提醒**，不是告警：声明了却没摆上的资产**钱已经付了**，而回合预算可能在摆上
   * 之前就用完——owner 实测「很多资产会用不到，因为轮次不够」。所以每张截图都报一次，
   * 让声明方在还有回合的时候就看见，而不是收尾才发现。
   */
  const placedSlotIds = {};
  root.traverse(function (child) {
    if (child.isLight === true && child.castShadow === true) shadowLights += 1;
    if (child.isMesh !== true) return;
    // 沿 parent 链找登记根；若该网格位于未激活的 LOD 分支（hmLodLevel 且 visible=false）内，
    // 不重复计入当前帧场景面数、网格数或显存去重统计。
    let node = child;
    let ownerRoot = null;
    while (node) {
      if (node.userData && node.userData.hmLodLevel !== undefined && node.visible === false) {
        return;
      }
      if (registeredRoots.has(node)) {
        ownerRoot = node;
        break;
      }
      node = node.parent;
    }
    total += 1;
    if (!ownerRoot) unregistered += 1;
    const geometry = child.geometry;
    // index 优先：indexed 几何的 position.count 是顶点数而非索引数，拿它算面数会偏小。
    const vertexCount = geometry
      ? (geometry.index
        ? geometry.index.count
        : (geometry.attributes && geometry.attributes.position ? geometry.attributes.position.count : 0))
      : 0;
    const perCopy = Math.floor(vertexCount / 3);
    if (geometry && !uniqueGeometry.has(geometry.uuid)) uniqueGeometry.set(geometry.uuid, perCopy);
    // InstancedMesh 的场景面数需乘实例 count；共享几何的显存面数另计。
    const copies = child.isInstancedMesh === true ? (child.count || 0) : 1;
    const triangles = perCopy * copies;
    sceneTriangles += triangles;
    // ★ 出场登记要在面数早退**之前** ★ 下面那句 triangles <= 0 会把退化几何的槽位跳掉，
    // 而「摆上了但是空几何」与「压根没摆」是两件不同的事：混在一起会把前者误报成没用上。
    {
      const seen = ownerRoot ? rootSlotIds.get(ownerRoot) : null;
      if (seen) placedSlotIds[seen] = true;
    }
    if (triangles <= 0) return;
    const slotId = ownerRoot ? (rootSlotIds.get(ownerRoot) || null) : null;
    const label = slotId || child.name || (child.parent && child.parent.name) || child.type;
    const key = (slotId ? "slot:" + slotId : "mesh:" + label);
    const entry = owners.get(key);
    if (entry) {
      entry.copies += copies;
      entry.triangles += triangles;
      // 单件面数取最大：同一 slot 的不同层（GLB / 白盒）面数不同，报小的那个会让
      // 「份数 × 单件 = 小计」这行算术当场对不上。
      if (perCopy > entry.trianglesPerCopy) entry.trianglesPerCopy = perCopy;
      if (child.castShadow === true) entry.castShadow = true;
    } else {
      owners.set(key, {
        label: label,
        slotId: slotId,
        registered: Boolean(ownerRoot),
        trianglesPerCopy: perCopy,
        copies: copies,
        triangles: triangles,
        castShadow: child.castShadow === true
      });
    }
  });
  let uniqueTriangles = 0;
  uniqueGeometry.forEach(function (value) { uniqueTriangles += value; });
  const top = Array.from(owners.values())
    .sort(function (a, b) { return b.triangles - a.triangles; })
    .slice(0, maxOwners)
    .map(function (entry) { return Object.freeze(entry); });
  // 声明了却没出现在场景里的那些。清单还没加载完时报 null（**量不到**，不是「都用上了」）。
  const declared = manifest && manifest.slots ? Object.keys(manifest.slots) : null;
  // surface 走 consumedSurfaceIds（取过料就算在用），其余走场景图归属。
  const unplaced = declared
    ? declared.filter(function (id) {
      if (placedSlotIds[id] === true) return false;
      return consumedSurfaceIds[id] !== true;
    })
    : null;
  return {
    scene: {
      unregisteredMeshCount: unregistered,
      totalMeshCount: total,
      // 声明了但这一帧场景里没出现的槽位 id。给全量不截断：它的用途是「照名字去摆」，
      // 截断了就等于让声明方去猜剩下的是哪几个。
      unplacedSlotIds: unplaced ? Object.freeze(unplaced) : null,
      declaredSlotCount: declared ? declared.length : null,
      triangles: Object.freeze({
        sceneTriangles: sceneTriangles,
        uniqueTriangles: uniqueTriangles,
        uniqueGeometryCount: uniqueGeometry.size,
        topOwners: Object.freeze(top)
      }),
      lod: lod
        ? Object.freeze({
          model: freezeLodBucket(lod.model),
          foliage: freezeLodBucket(lod.foliage)
        })
        : null
    },
    shadowLightCount: shadowLights
  };
}
