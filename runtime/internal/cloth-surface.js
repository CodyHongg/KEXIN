// Sample an outer cape directly on its triangles using 16-band Y bucketing.
export function capeSurface(
  T,
  mesh,
  rows,
  columns,
  segments,
  hip,
  side,
  up,
  back,
  span,
  rootSpread,
  rearFloor,
) {
  const byId = new Map(rows.map((r) => [r.i, r]));
  const ix = mesh.geometry.index;
  if (!ix) return null;
  const triangles = [];
  for (let j = 0; j < ix.count; j += 3) {
    const t = [
      byId.get(ix.getX(j)),
      byId.get(ix.getX(j + 1)),
      byId.get(ix.getX(j + 2)),
    ];
    if (t[0] && t[1] && t[2]) triangles.push(t);
  }
  if (!triangles.length) return null;

  const quant = (a, f) =>
    a.sort((x, y) => x - y)[Math.floor((a.length - 1) * f)];
  const l = quant(
    rows.map((r) => r.x),
    0.02,
  );
  const r = quant(
    rows.map((r) => r.x),
    0.98,
  );
  const top = quant(
    rows.map((r) => r.y),
    0.96,
  );
  const bottom = quant(
    rows.map((r) => r.y),
    0.02,
  );
  const center = quant(
    rows.filter((v) => v.y >= top - 0.15).map((v) => v.x),
    0.5,
  );
  if (!Number.isFinite(center) || r - l < 0.02 || top - bottom < 0.09) {
    return null;
  }

  const lane = (r - l) / Math.max(1, columns - 1);
  const project = new T.Triangle();
  const query = new T.Vector3();
  const hit = new T.Vector3();
  const bary = new T.Vector3();
  const original = new T.Triangle();

  // Clip in bind-space depth before projecting so a wrapped collar is excluded.
  const rearTriangles = [];
  for (const source of triangles) {
    const polygon = [];
    for (let k = 0; k < 3; k++) {
      const a = source[k];
      const b = source[(k + 1) % 3];
      if (a.z >= rearFloor) polygon.push(a.p);
      if (a.z >= rearFloor !== b.z >= rearFloor) {
        polygon.push(a.p.clone().lerp(b.p, (rearFloor - a.z) / (b.z - a.z)));
      }
    }
    for (let k = 1; k + 1 < polygon.length; k++) {
      const p0 = polygon[0];
      const p1 = polygon[k];
      const p2 = polygon[k + 1];
      project.set(p0, p1, p2);
      if (project.getArea() < 1e-10) continue;
      rearTriangles.push({
        p0,
        p1,
        p2,
        source,
        minX: Math.min(p0.x, p1.x, p2.x),
        maxX: Math.max(p0.x, p1.x, p2.x),
        minY: Math.min(p0.y, p1.y, p2.y),
        maxY: Math.max(p0.y, p1.y, p2.y),
        minZ: Math.min(p0.z, p1.z, p2.z),
        maxZ: Math.max(p0.z, p1.z, p2.z),
        yMinBind: Math.min(source[0].y, source[1].y, source[2].y),
        yMaxBind: Math.max(source[0].y, source[1].y, source[2].y),
      });
    }
  }
  if (!rearTriangles.length) return null;

  const BANDS = 16;
  const ySpan = Math.max(1e-5, top - bottom);
  const bands = Array.from({ length: BANDS }, () => []);
  const bandOf = (y) =>
    Math.max(
      0,
      Math.min(BANDS - 1, Math.floor(((y - bottom) / ySpan) * BANDS)),
    );
  for (let idx = 0; idx < rearTriangles.length; idx++) {
    const tri = rearTriangles[idx];
    const b0 = bandOf(tri.yMinBind);
    const b1 = bandOf(tri.yMaxBind);
    for (let b = b0; b <= b1; b++) bands[b].push(idx);
  }
  const visited = new Int32Array(rearTriangles.length);
  let visitStamp = 0;

  function searchList(
    indices,
    qx,
    qy,
    qz,
    previous,
    minStepSq,
    maxStepSq,
    bestState,
  ) {
    for (let t = 0; t < indices.length; t++) {
      const idx = indices[t];
      if (visited[idx] === visitStamp) continue;
      visited[idx] = visitStamp;
      const tri = rearTriangles[idx];
      const dx =
        qx < tri.minX ? tri.minX - qx : qx > tri.maxX ? qx - tri.maxX : 0;
      const dy =
        qy < tri.minY ? tri.minY - qy : qy > tri.maxY ? qy - tri.maxY : 0;
      const dz =
        qz < tri.minZ ? tri.minZ - qz : qz > tri.maxZ ? qz - tri.maxZ : 0;
      if (dx * dx + dy * dy + dz * dz >= bestState.score) continue;

      project.set(tri.p0, tri.p1, tri.p2);
      project.closestPointToPoint(query, hit);
      const d = hit.distanceToSquared(query);
      if (d >= bestState.score) continue;
      if (previous) {
        const pd = hit.distanceToSquared(previous);
        if (pd < minStepSq || pd > maxStepSq) continue;
      }
      const [a, b, c] = tri.source;
      if (!original.set(a.p, b.p, c.p).getBarycoord(hit, bary)) continue;
      bestState.score = d;
      bestState.best = {
        point: hit.clone(),
        ids: [a.i, b.i, c.i],
        weights: bary.toArray(),
      };
    }
  }

  const globalZ80 = quant(
    rows.map((v) => v.z),
    0.8,
  );
  const minStepSq = (span * 0.005) ** 2;
  const allIndices = rearTriangles.map((_, i) => i);

  const samples = Array.from({ length: columns }, (_, k) => {
    const u = k / Math.max(1, columns - 1);
    const x = T.MathUtils.lerp(l, r, u);
    const rootX =
      center + (x - center) * T.MathUtils.clamp(0.5 * rootSpread, 0.18, 0.9);
    const hem = rows.filter((v) => Math.abs(v.x - x) < lane * 0.9);
    const attach = rows.filter((v) => Math.abs(v.x - rootX) < lane * 0.8);
    const low = hem.length
      ? quant(
          hem.map((v) => v.y),
          0.05,
        )
      : bottom;
    const high = attach.length
      ? quant(
          attach.map((v) => v.y),
          0.94,
        )
      : top;
    let previous;
    let previousQuery;
    return Array.from({ length: segments + 1 }, (_, m) => {
      const t = m / segments;
      const sx = T.MathUtils.lerp(rootX, x, T.MathUtils.smoothstep(t, 0, 0.65));
      const y = T.MathUtils.lerp(high, Math.min(low, high - 0.09), t);
      const nearby = rows.filter(
        (v) => Math.abs(v.x - sx) < lane && Math.abs(v.y - y) < 0.15,
      );
      const z = nearby.length
        ? quant(
            nearby.map((v) => v.z),
            0.8,
          )
        : globalZ80;
      query
        .copy(hip)
        .addScaledVector(side, sx * span)
        .addScaledVector(up, y * span)
        .addScaledVector(back, z * span);
      const maxStep = previousQuery
        ? Math.max(
            query.distanceTo(previousQuery) * 2.6,
            (((top - bottom) * span) / segments) * 2.4,
          )
        : Infinity;
      const maxStepSq = Number.isFinite(maxStep) ? maxStep * maxStep : Infinity;
      previousQuery = query.clone();

      visitStamp++;
      const state = { best: undefined, score: Infinity };
      const bCenter = bandOf(y);
      for (let db = -1; db <= 1; db++) {
        const b = bCenter + db;
        if (b >= 0 && b < BANDS) {
          searchList(
            bands[b],
            query.x,
            query.y,
            query.z,
            previous,
            minStepSq,
            maxStepSq,
            state,
          );
        }
      }
      const bandHeightWorld = (ySpan * span) / BANDS;
      if (!state.best || state.score > bandHeightWorld * bandHeightWorld) {
        searchList(
          allIndices,
          query.x,
          query.y,
          query.z,
          previous,
          minStepSq,
          maxStepSq,
          state,
        );
      }
      previous = state.best?.point;
      return state.best;
    });
  });

  return samples.every(
    (s) =>
      s.every(Boolean) &&
      s.slice(1).every((p, i) => p.point.distanceToSquared(s[i].point) > 1e-10),
  )
    ? samples
    : null;
}
