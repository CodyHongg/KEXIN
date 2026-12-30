// Find detached bilateral lower panels (coat-tails) in bind space without asset labels.
export function findLowerPanels(T, mesh, bones, bind) {
  const { position, partId, skinIndex, skinWeight } = mesh.geometry.attributes;
  const index = mesh.geometry.index;
  const bone = (name) => bones.find((b) => b.name === name);
  const at = (name) => bone(name)?.getWorldPosition(new T.Vector3());
  const hip = at("Hip");
  const head = at("Head");
  if (!partId || !index || !hip || !head) return [];
  const scale = hip.distanceTo(head);
  if (scale < 1e-5) return [];
  const up = head.clone().sub(hip).normalize();
  const points = Array.from({ length: position.count }, (_, i) =>
    new T.Vector3().fromBufferAttribute(position, i).applyMatrix4(bind),
  );
  const heights = points.map((p) => p.clone().sub(hip).dot(up) / scale);
  const parents = points.map((_, i) => i);
  const weld = new Map();
  function root(i) {
    let cur = i;
    while (parents[cur] !== cur) {
      parents[cur] = parents[parents[cur]];
      cur = parents[cur];
    }
    return cur;
  }
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    const key = `${partId.getX(i)}:${Math.round((p.x / scale) * 20000)},${Math.round((p.y / scale) * 20000)},${Math.round((p.z / scale) * 20000)}`;
    if (weld.has(key)) parents[i] = weld.get(key);
    else weld.set(key, i);
  }
  for (let k = 0; k < index.count; k += 3) {
    const a = root(index.getX(k));
    parents[root(index.getX(k + 1))] = a;
    parents[root(index.getX(k + 2))] = a;
  }
  const groups = new Map();
  for (let i = 0; i < points.length; i++) {
    const key = root(i);
    let list = groups.get(key);
    if (!list) {
      list = [];
      groups.set(key, list);
    }
    list.push(i);
  }
  const legs = ["L", "R"].map((side) => ({
    side,
    hip: at(`${side}_Thigh`),
    knee: at(`${side}_Calf`),
    foot: at(`${side}_Foot`),
  }));
  if (legs.some((l) => !l.hip || !l.knee || !l.foot)) return [];
  const sideAxis = legs[1].hip.clone().sub(legs[0].hip);
  sideAxis.addScaledVector(up, -sideAxis.dot(up));
  if (sideAxis.lengthSq() < 1e-10) return [];
  sideAxis.normalize();
  const backAxis = sideAxis.clone().cross(up).normalize();
  const isClosedLegTube = (ids, leg) => {
    const legH = leg.hip.clone().sub(hip).dot(up) / scale;
    const kneeH = leg.knee.clone().sub(hip).dot(up) / scale;
    const footH = leg.foot.clone().sub(hip).dot(up) / scale;
    const toXZ = (p) => {
      const q = p.clone().sub(hip).divideScalar(scale);
      return [q.dot(sideAxis), q.dot(backAxis)];
    };
    const [hx, hz] = toXZ(leg.hip);
    const [kx, kz] = toXZ(leg.knee);
    const [fx, fz] = toXZ(leg.foot);
    const bins = new Array(12).fill(0);
    for (let k = 0; k < ids.length; k++) {
      const idxId = ids[k];
      const y = heights[idxId];
      let lx;
      let lz;
      if (y >= kneeH) {
        const t = T.MathUtils.clamp(
          (y - legH) / Math.min(-1e-4, kneeH - legH),
          0,
          1,
        );
        lx = hx + (kx - hx) * t;
        lz = hz + (kz - hz) * t;
      } else {
        const t = T.MathUtils.clamp(
          (y - kneeH) / Math.min(-1e-4, footH - kneeH),
          0,
          1,
        );
        lx = kx + (fx - kx) * t;
        lz = kz + (fz - kz) * t;
      }
      const [px, pz] = toXZ(points[idxId]);
      const ang = (Math.atan2(pz - lz, px - lx) / (Math.PI * 2) + 1) % 1;
      bins[Math.min(11, Math.floor(ang * 12))]++;
    }
    return bins.filter((c) => c >= 2).length / 12 >= 0.8;
  };
  const weight = (i, re) => {
    let n = 0;
    for (let j = 0; j < 4; j++) {
      if (re.test(bones[skinIndex.getComponent(i, j)]?.name ?? "")) {
        n += skinWeight.getComponent(i, j);
      }
    }
    return n;
  };
  const distance = (p, a, b) => {
    const d = b.clone().sub(a);
    const q = p.clone().sub(a);
    const t = T.MathUtils.clamp(q.dot(d) / Math.max(1e-10, d.lengthSq()), 0, 1);
    return q.addScaledVector(d, -t).length() / scale;
  };
  const candidates = [];
  for (const ids of groups.values()) {
    if (ids.length < 85) continue;
    let top = -Infinity;
    let bottom = Infinity;
    for (let k = 0; k < ids.length; k++) {
      const h = heights[ids[k]];
      if (h > top) top = h;
      if (h < bottom) bottom = h;
    }
    const length = top - bottom;
    if (top < -0.22 || top > 0.45 || length < 0.43) continue;
    const seam = ids.filter(
      (i) => heights[i] >= top - Math.min(0.16, length * 0.25),
    );
    const free = ids.filter((i) => heights[i] < top - length * 0.55);
    if (seam.length < 8 || free.length < 25) continue;
    const scores = legs.map(
      (l) =>
        seam.reduce(
          (s, i) => s + weight(i, new RegExp(`^${l.side}_Thigh`)),
          0,
        ) / seam.length,
    );
    const k = scores[0] > scores[1] ? 0 : 1;
    const leg = legs[k];
    if (scores[k] < 0.5 || scores[k] - scores[1 - k] < 0.28) continue;
    if (
      free.reduce((s, i) => s + weight(i, /(Foot|Toe)/), 0) / free.length >
      0.22
    )
      continue;
    const flared =
      free.filter(
        (i) =>
          Math.min(
            distance(points[i], leg.hip, leg.knee),
            distance(points[i], leg.knee, leg.foot),
          ) > 0.16,
      ).length / free.length;
    if (flared < 0.37) continue;
    // Reject closed cylindrical shorts/trouser cuffs wrapping 360 deg around the leg axis;
    // genuine bilateral coat-tail panels stay open on the medial side (wrap <= 0.5).
    if (isClosedLegTube(ids, leg)) continue;
    candidates.push({
      partId: partId.getX(ids[0]),
      indices: new Set(ids),
      host: `${leg.side}_Thigh`,
      score: flared * scores[k],
    });
  }
  // A matched bilateral pair is stronger evidence than an isolated accessory.
  const pair = legs.map(
    (l) =>
      candidates
        .filter((c) => c.host === `${l.side}_Thigh`)
        .sort((a, b) => b.score - a.score)[0],
  );
  return pair.every(Boolean) ? pair : [];
}
