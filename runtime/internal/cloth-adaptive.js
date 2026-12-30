import { findLowerPanels } from "./cloth-adaptive-lower.js";

// 8-pass bind-space geometry + skinning garment detector (opt7).
// Uses bind-space evidence only; model labels and manual part roles are not inputs.
export function detectGarmentRegions(T, mesh, bones, bind) {
  const { position, skinIndex, skinWeight, partId } = mesh.geometry.attributes;
  const index = mesh.geometry.index;
  const bone = new Map(
    bones.map((b) => [b.name, b.getWorldPosition(new T.Vector3())]),
  );
  const hip = bone.get("Hip");
  const head = bone.get("Head");
  const left = bone.get("L_Thigh");
  const right = bone.get("R_Thigh");
  if (!hip || !head || !left || !right || !partId || !index) {
    return { regions: [], rejected: [], reason: "missing-bind-frame" };
  }
  const scale = hip.distanceTo(head);
  if (scale < 1e-5) {
    return { regions: [], rejected: [], reason: "missing-bind-frame" };
  }
  const up = head.clone().sub(hip).normalize();
  const side = right.clone().sub(left);
  side.addScaledVector(up, -side.dot(up));
  if (side.lengthSq() < 1e-10) {
    return { regions: [], rejected: [], reason: "missing-bind-frame" };
  }
  side.normalize();
  const back = side.clone().cross(up).normalize();
  const eye = bone.get("L_Eye");
  if (eye && eye.clone().sub(head).dot(back) > 0) back.negate();

  const smooth = (v, a, b) => T.MathUtils.smoothstep(v, a, b);
  const rows = [];
  const nodes = [];
  const keys = new Map();
  for (let i = 0; i < position.count; i++) {
    const p = new T.Vector3()
      .fromBufferAttribute(position, i)
      .applyMatrix4(bind);
    const q = p.clone().sub(hip).divideScalar(scale);
    const part = partId.getX(i);
    const key = `${part}:${Math.round(q.x * 20000)},${Math.round(q.y * 20000)},${Math.round(q.z * 20000)}`;
    let n = keys.get(key);
    if (!n) {
      n = {
        p,
        x: q.dot(side),
        y: q.dot(up),
        z: q.dot(back),
        part,
        ids: [],
        adj: new Map(),
      };
      keys.set(key, n);
      nodes.push(n);
    }
    n.ids.push(i);
    rows.push(n);
  }
  const edgeUse = new Map();
  const nodeIds = new Map();
  for (let i = 0; i < nodes.length; i++) nodeIds.set(nodes[i], i);
  for (let i = 0; i < index.count; i += 3) {
    for (let k = 0; k < 3; k++) {
      const a = rows[index.getX(i + k)];
      const b = rows[index.getX(i + ((k + 1) % 3))];
      if (a === b || a.part !== b.part) continue;
      const length = a.p.distanceTo(b.p) / scale;
      a.adj.set(b, length);
      b.adj.set(a, length);
      const ia = nodeIds.get(a);
      const ib = nodeIds.get(b);
      const eKey = ia < ib ? `${ia}:${ib}` : `${ib}:${ia}`;
      edgeUse.set(eKey, (edgeUse.get(eKey) ?? 0) + 1);
    }
  }
  for (const [eKey, count] of edgeUse) {
    if (count !== 1) continue;
    const sep = eKey.indexOf(":");
    const ia = Number(eKey.slice(0, sep));
    const ib = Number(eKey.slice(sep + 1));
    nodes[ia]._boundary = true;
    nodes[ib]._boundary = true;
  }

  const sum = (n, re) => {
    let w = 0;
    for (let k = 0; k < 4; k++) {
      if (re.test(bones[skinIndex.getComponent(n.ids[0], k)]?.name ?? "")) {
        w += skinWeight.getComponent(n.ids[0], k);
      }
    }
    return w;
  };
  const mean = (ns, fn) =>
    ns.reduce((a, n) => a + fn(n), 0) / Math.max(1, ns.length);
  const percentile = (values, p) => {
    if (!values.length) return 0;
    values.sort((a, b) => a - b);
    return values[Math.floor((values.length - 1) * p)];
  };
  const yOf = (name) => bone.get(name)?.clone().sub(hip).dot(up) / scale;
  const shoulder = (yOf("L_Clavicle") + yOf("R_Clavicle")) / 2;
  const legSegs = ["L", "R"]
    .flatMap((s) =>
      [
        ["Thigh", "Calf"],
        ["Calf", "Foot"],
      ].map(([a, b]) => [bone.get(`${s}_${a}`), bone.get(`${s}_${b}`)]),
    )
    .filter(([a, b]) => a && b);
  const legDist = (n) => {
    if (n._legDist !== undefined) return n._legDist;
    let best = Infinity;
    for (const [start, end] of legSegs) {
      const dx = end.x - start.x;
      const dy = end.y - start.y;
      const dz = end.z - start.z;
      const len2 = dx * dx + dy * dy + dz * dz;
      const qx = n.p.x - start.x;
      const qy = n.p.y - start.y;
      const qz = n.p.z - start.z;
      const t =
        len2 > 1e-10
          ? T.MathUtils.clamp((qx * dx + qy * dy + qz * dz) / len2, 0, 1)
          : 0;
      const rx = qx - dx * t;
      const ry = qy - dy * t;
      const rz = qz - dz * t;
      const d = Math.hypot(rx, ry, rz) / scale;
      if (d < best) best = d;
    }
    n._legDist = best;
    return best;
  };

  // Pass 1: detached bilateral lower coat-tail panels.
  const regions = findLowerPanels(T, mesh, bones, bind).map((r) => ({
    ...r,
    role: "coat-tail",
    confidence: "matched-pair",
    seam: new Set(),
  }));
  const occupied = new Set(regions.flatMap((r) => [...r.indices]));

  const groups = [];
  const allGroups = [];
  const seen = new Set();
  for (const n of nodes) {
    if (seen.has(n)) continue;
    const group = [n];
    seen.add(n);
    for (let i = 0; i < group.length; i++) {
      for (const k of group[i].adj.keys()) {
        if (!seen.has(k)) {
          seen.add(k);
          group.push(k);
        }
      }
    }
    allGroups.push(group);
    if (group.length >= 75) groups.push(group);
  }

  const shoulderSkin = /^(Spine|[LR]_(Clavicle|Upperarm))/;
  const shoulderOrArmSkin = /^(Spine|[LR]_(Clavicle|Upperarm|Forearm|Elbow))/;
  const waistSkin = /^(Waist|Hip|Pelvis|Spine01|[LR]_Thigh)/;
  const headSkin = /^(Head|Neck)/;
  const hands = /^[LR]_(Hand|Thumb|Index|Mid|Ring|Pinky)/;
  const fingers = /^[LR]_(Thumb|Index|Mid|Ring|Pinky)/;
  const legEnds = /^[LR]_(Foot|Toe)/;
  const rejected = [];

  const handOrFoot = /^[LR]_(Hand|Thumb|Index|Mid|Ring|Pinky|Foot|Toe)/;
  const calfSkin = /^[LR]_Calf/;
  const legSkin = /^[LR]_(Thigh|Calf|Foot|Toe)/;

  // Spatial hash of bind-space vertices by part so stitched cut-edges between
  // different P2 parts (e.g. a continuous robe sliced vertically into multiple
  // tripo_part_* pieces) are detected and pinned instead of tearing open holes.
  // Use a tight tolerance (0.0025 * scale, ~0.8mm) so only truly coincident
  // split-seam vertices match — never separate layered garments hovering over
  // inner body/skirt layers.
  const crossCell = 0.004 * scale;
  const invCrossCell = 1 / Math.max(1e-6, crossCell);
  const crossGrid = new Map();
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    const cx = Math.floor(n.p.x * invCrossCell);
    const cy = Math.floor(n.p.y * invCrossCell);
    const cz = Math.floor(n.p.z * invCrossCell);
    const key = `${cx},${cy},${cz}`;
    let bucket = crossGrid.get(key);
    if (!bucket) {
      bucket = [];
      crossGrid.set(key, bucket);
    }
    bucket.push(n);
  }
  const crossSeamDistSq = (0.0025 * scale) ** 2;
  const findCrossPartNeighbors = (n, filterFn = null) => {
    if (!n._boundary) return [];
    const cx = Math.floor(n.p.x * invCrossCell);
    const cy = Math.floor(n.p.y * invCrossCell);
    const cz = Math.floor(n.p.z * invCrossCell);
    const hits = [];
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dz = -1; dz <= 1; dz++) {
          const bucket = crossGrid.get(`${cx + dx},${cy + dy},${cz + dz}`);
          if (!bucket) continue;
          for (let k = 0; k < bucket.length; k++) {
            const other = bucket[k];
            if (other.part === n.part) continue;
            if (filterFn && !filterFn(other)) continue;
            const ox = other.p.x - n.p.x;
            const oy = other.p.y - n.p.y;
            const oz = other.p.z - n.p.z;
            const d2 = ox * ox + oy * oy + oz * oz;
            if (d2 <= crossSeamDistSq) {
              hits.push([other, Math.sqrt(d2)]);
            }
          }
        }
      }
    }
    return hits;
  };
  const isCrossPartSeam = (n) => {
    if (!n._boundary) return false;
    if (n._crossSeam !== undefined) return n._crossSeam;
    const stitched = findCrossPartNeighbors(n).length > 0;
    n._crossSeam = stitched;
    return stitched;
  };

  // Generic region builder using geodesic BFS feathering along welded triangle edges.
  function add(
    group,
    role,
    host,
    top,
    maxGain,
    clearance = () => 1,
    {
      seedFn = null,
      rampFn = null,
      rigidEndWeightFn = null,
      featherMax = 0.33,
      minDriven = 40,
      minFrac = 0.1,
      allowCrossPartInternal = false,
      extraBridges = null,
    } = {},
  ) {
    if (!bone.has(host)) return false;
    const allowed = new Set(group);
    const rigidEndWeight = rigidEndWeightFn ?? ((n) => sum(n, handOrFoot));
    const hasExternalCrossSeam = allowCrossPartInternal
      ? (n) =>
          findCrossPartNeighbors(n, (other) => !allowed.has(other)).length > 0
      : isCrossPartSeam;
    const seeds = group.filter(
      (n) =>
        hasExternalCrossSeam(n) ||
        rigidEndWeight(n) > 0.28 ||
        (role !== "hair" && sum(n, headSkin) > 0.28) ||
        (seedFn ? seedFn(n) : n.y >= top - 0.12 || clearance(n) < 0.05),
    );
    if (seeds.length < 5) return false;
    const dist = new Map();
    const queue = [...seeds];
    for (const n of seeds) dist.set(n, 0);
    for (let i = 0; i < queue.length; i++) {
      const u = queue[i];
      const du = dist.get(u);
      for (const [k, length] of u.adj) {
        const d = du + length;
        if (
          d < featherMax + 0.02 &&
          d + 1e-6 < (dist.get(k) ?? Infinity) &&
          allowed.has(k)
        ) {
          dist.set(k, d);
          queue.push(k);
        }
      }
      const bridges = extraBridges?.get(u);
      if (bridges) {
        for (let b = 0; b < bridges.length; b++) {
          const [k, length] = bridges[b];
          const d = du + length;
          if (
            d < featherMax + 0.02 &&
            d + 1e-6 < (dist.get(k) ?? Infinity) &&
            allowed.has(k)
          ) {
            dist.set(k, d);
            queue.push(k);
          }
        }
      }
    }
    const indices = new Set();
    const seam = new Set();
    const gain = new Map();
    for (const n of group) {
      const d = dist.get(n) ?? featherMax + 0.02;
      const ramp = rampFn ? rampFn(n) : smooth(top - n.y, 0.1, 0.38);
      const rigidLock =
        (1 - smooth(rigidEndWeight(n), 0.1, 0.3)) *
        (role === "hair" ? 1 : 1 - smooth(sum(n, headSkin), 0.12, 0.32));
      const g =
        maxGain *
        smooth(d, 0.015, featherMax) *
        ramp *
        clearance(n) *
        rigidLock;
      for (const i of n.ids) {
        indices.add(i);
        gain.set(i, g);
        if (g <= 0.001) seam.add(i);
      }
    }
    let driven = 0;
    for (const g of gain.values()) {
      if (g > 0.001) driven++;
    }
    if (driven < Math.max(minDriven, Math.ceil(indices.size * minFrac))) {
      rejected.push({
        partId: group[0].part,
        role,
        reason: "insufficient-safe-coverage",
        driven,
      });
      return false;
    }
    const partIds = new Set();
    for (const n of group) partIds.add(n.part);
    regions.push({
      partId: group[0].part,
      ...(partIds.size > 1 ? { partIds } : {}),
      role,
      host,
      indices,
      seam,
      gain,
      confidence: "experimental",
    });
    for (const i of indices) occupied.add(i);
    return true;
  }

  // Precompute arm frames for Pass 5 (wide hanging sleeves).
  const armSpecs = ["L", "R"]
    .map((s) => {
      const ua = bone.get(`${s}_Upperarm`);
      const fa = bone.get(`${s}_Forearm`);
      const hd = bone.get(`${s}_Hand`);
      if (!ua || !fa || !hd) return null;
      const dir = hd.clone().sub(ua);
      const len = dir.length();
      if (len < 1e-4) return null;
      dir.divideScalar(len);
      const sign = Math.sign(fa.clone().sub(hip).dot(side)) || 1;
      return { side: s, host: `${s}_Forearm`, ua, fa, hd, dir, len, sign };
    })
    .filter(Boolean);

  const isOccupied = (group) =>
    group.some((n) => n.ids.some((i) => occupied.has(i)));

  // Pass 2..4: Capes, short capes, wide wing cloaks, front hanging scarves/stoles, and long back hair.
  for (const group of groups) {
    if (isOccupied(group)) continue;
    const top = percentile(
      group.map((n) => n.y),
      0.97,
    );
    const bottom = percentile(
      group.map((n) => n.y),
      0.03,
    );
    const length = top - bottom;
    const seam = group.filter((n) => n.y >= top - 0.16);
    const free = group.filter((n) => n.y < top - length * 0.5);
    if (length < 0.28 || seam.length < 8 || free.length < 30) continue;
    const handFrac = mean(group, (n) => sum(n, hands));
    const footFrac = mean(free, (n) => sum(n, legEnds));
    if (handFrac > 0.08 || footFrac > 0.18) continue;
    const width =
      percentile(
        free.map((n) => n.x),
        0.93,
      ) -
      percentile(
        free.map((n) => n.x),
        0.07,
      );
    const rear = mean(free, (n) => +(n.z > 0.09));
    const front = mean(free, (n) => +(n.z < -0.12));
    const rearDepth = percentile(
      free.map((n) => n.z),
      0.5,
    );
    const legClr = mean(free, (n) => +(legDist(n) > 0.2));

    // Pass 2a: Standard & short back capes / single-shoulder shawls, plus mid-back
    // trailing cloaks segmented just below heavy armor pauldrons.
    const isMidBackCloak =
      Number.isFinite(shoulder) &&
      top > Math.max(0.24, shoulder - 0.46) &&
      top <= shoulder - 0.23 &&
      length > 0.75 &&
      bottom < -0.35 &&
      width > 0.45 &&
      rear > 0.78 &&
      front < 0.12 &&
      mean(seam, (n) => sum(n, shoulderSkin)) > 0.55;
    if (
      Number.isFinite(shoulder) &&
      (top > shoulder - 0.23 || isMidBackCloak) &&
      top < shoulder + 0.32 &&
      length > 0.47 &&
      (bottom < -0.15 || rearDepth > 0.43 || (bottom < 0.1 && length > 0.7)) &&
      mean(seam, (n) => sum(n, shoulderSkin)) > 0.48 &&
      rear > 0.74 &&
      front < 0.22 &&
      width > 0.27 &&
      legClr > 0.6
    ) {
      const lateral = mean(free, (n) => n.x);
      const single = Math.abs(lateral) > width * 0.55;
      const clavicle = ["L_Clavicle", "R_Clavicle"].sort(
        (a, b) =>
          (bone.get(b)?.clone().sub(hip).dot(side) ?? 0) * lateral -
          (bone.get(a)?.clone().sub(hip).dot(side) ?? 0) * lateral,
      )[0];
      if (
        add(
          group,
          single ? "shawl" : "cape",
          single ? clavicle : "Spine02",
          top,
          single ? 0.82 : 0.85,
          (n) => smooth(n.z, 0.05, 0.2) * (1 - smooth(sum(n, hands), 0.1, 0.4)),
        )
      )
        continue;
    }

    // Pass 2b: Wide wing/mantle cloaks draped across both shoulders & arms.
    if (
      Number.isFinite(shoulder) &&
      top > shoulder - 0.25 &&
      top < shoulder + 0.32 &&
      length > 0.95 &&
      bottom < -0.2 &&
      width > 0.95 &&
      front < 0.1 &&
      rear > 0.45 &&
      mean(seam, (n) => sum(n, shoulderOrArmSkin)) > 0.55 &&
      legClr > 0.85
    ) {
      if (
        add(
          group,
          "cape",
          "Spine02",
          top,
          0.85,
          (n) =>
            smooth(n.z, -0.08, 0.08) * (1 - smooth(sum(n, hands), 0.1, 0.4)),
        )
      )
        continue;
    }

    // Pass 3: Front shoulder/neck hanging scarf, stole, or detached front tabard.
    if (
      Number.isFinite(shoulder) &&
      top > shoulder - 0.28 &&
      top < shoulder + 0.32 &&
      length > 0.65 &&
      bottom < -0.1 &&
      mean(seam, (n) => sum(n, shoulderSkin)) > 0.48 &&
      front > 0.8 &&
      rear < 0.15 &&
      width < 0.48 &&
      mean(free, (n) => +(legDist(n) > 0.18)) > 0.7
    ) {
      const role = width < 0.26 ? "sash" : "tabard";
      if (
        add(
          group,
          role,
          "Spine02",
          top,
          0.82,
          (n) => smooth(-n.z, 0.06, 0.18),
          {
            seedFn: (n) => n.y >= top - 0.2 || n.z > -0.06,
            rampFn: (n) => smooth(top - n.y, 0.2, 0.52),
            featherMax: 0.28,
          },
        )
      )
        continue;
    }

    // Pass 4: Long back hair hanging below the neck/shoulders behind the head.
    if (
      top > 1.05 &&
      bottom < 0.55 &&
      length > 0.65 &&
      mean(group, (n) => sum(n, headSkin)) >= 0.35 &&
      handFrac < 0.05 &&
      footFrac < 0.05 &&
      rear > 0.85 &&
      front < 0.1
    ) {
      const rearHairCount = group.filter(
        (n) => n.z > 0.12 && n.y < 0.9 && Math.abs(n.x) < 0.4,
      ).length;
      if (rearHairCount >= 160) {
        if (
          add(
            group,
            "hair",
            "Head",
            top,
            0.85,
            (n) => smooth(n.z, 0.08, 0.2) * smooth(0.95 - n.y, 0.08, 0.35),
            {
              seedFn: (n) => n.y >= 0.92 || n.z < 0.09,
              rampFn: (n) => smooth(0.96 - n.y, 0.06, 0.34),
              featherMax: 0.24,
            },
          )
        )
          continue;
      }
    }
  }

  // Pass 4b: Shoulder/upper-back trailing scarves and streaming ribbons modeled
  // horizontally or diagonally backward in bind pose (too little vertical drop for
  // Pass 2a's vertical length gate, yet long, flat, and clearly detached behind torso).
  if (Number.isFinite(shoulder)) {
    for (const group of groups) {
      if (isOccupied(group)) continue;
      if (
        mean(group, (n) => sum(n, shoulderOrArmSkin)) <= 0.65 ||
        mean(group, (n) => sum(n, hands)) >= 0.06 ||
        mean(group, (n) => sum(n, legEnds)) >= 0.06 ||
        mean(group, (n) => sum(n, headSkin)) >= 0.12 ||
        mean(group, (n) => sum(n, waistSkin)) >= 0.2 ||
        mean(group, (n) => +(n.z > 0.08)) <= 0.82 ||
        mean(group, (n) => +(n.z < -0.1)) >= 0.08
      ) {
        continue;
      }
      const meanX = mean(group, (n) => n.x);
      let hostName = "Spine02";
      if (Math.abs(meanX) > 0.12) {
        const clav = ["L_Clavicle", "R_Clavicle"]
          .filter((name) => bone.has(name))
          .sort(
            (a, b) =>
              (bone.get(b)?.clone().sub(hip).dot(side) ?? 0) * meanX -
              (bone.get(a)?.clone().sub(hip).dot(side) ?? 0) * meanX,
          )[0];
        if (clav) hostName = clav;
      }
      const hostWorld = bone.get(hostName);
      if (!hostWorld) continue;
      const hq = hostWorld.clone().sub(hip).divideScalar(scale);
      const hx = hq.dot(side);
      const hy = hq.dot(up);
      const hz = hq.dot(back);
      const sortedByRoot = [...group].sort(
        (a, b) =>
          Math.hypot(a.x - hx, a.y - hy, a.z - hz) -
          Math.hypot(b.x - hx, b.y - hy, b.z - hz),
      );
      const nEdge = Math.max(8, Math.floor(sortedByRoot.length * 0.12));
      let rx = 0;
      let ry = 0;
      let rz = 0;
      let tx = 0;
      let ty = 0;
      let tz = 0;
      for (let i = 0; i < nEdge; i++) {
        const a = sortedByRoot[i];
        const b = sortedByRoot[sortedByRoot.length - 1 - i];
        rx += a.x;
        ry += a.y;
        rz += a.z;
        tx += b.x;
        ty += b.y;
        tz += b.z;
      }
      rx /= nEdge;
      ry /= nEdge;
      rz /= nEdge;
      tx /= nEdge;
      ty /= nEdge;
      tz /= nEdge;
      const dx = tx - rx;
      const dy = ty - ry;
      const dz = tz - rz;
      const streamLen = Math.hypot(dx, dy, dz);
      const rootToHost = Math.hypot(rx - hx, ry - hy, rz - hz);
      if (
        streamLen <= 0.78 ||
        tz <= 0.45 ||
        ry <= shoulder - 0.35 ||
        ry >= shoulder + 0.35 ||
        rootToHost >= 0.55
      ) {
        continue;
      }
      const along = new T.Vector3(dx, dy, dz).divideScalar(streamLen);
      const across = new T.Vector3().crossVectors(
        along,
        new T.Vector3(0, 1, 0),
      );
      if (across.lengthSq() < 1e-4) {
        across.crossVectors(along, new T.Vector3(0, 0, 1));
      }
      across.normalize();
      const normal = new T.Vector3().crossVectors(along, across).normalize();
      const sOf = (n) =>
        (n.x - rx) * along.x + (n.y - ry) * along.y + (n.z - rz) * along.z;
      const uOf = (n) =>
        (n.x - rx) * across.x + (n.y - ry) * across.y + (n.z - rz) * across.z;
      const vOf = (n) =>
        (n.x - rx) * normal.x + (n.y - ry) * normal.y + (n.z - rz) * normal.z;
      const sVals = group.map(sOf);
      const sMin = percentile([...sVals], 0.02);
      const sMax = percentile([...sVals], 0.98);
      const sSpan = Math.max(1e-4, sMax - sMin);
      let populatedSlices = 0;
      const sliceWidths = [];
      const sliceThicks = [];
      const sliceRatios = [];
      for (let b = 0; b < 6; b++) {
        const s0 = sMin + (sSpan * b) / 6;
        const s1 = sMin + (sSpan * (b + 1)) / 6;
        const sl = group.filter(
          (_, idx) => sVals[idx] >= s0 && sVals[idx] <= s1,
        );
        if (sl.length < 4) continue;
        populatedSlices++;
        if (b >= 5) continue;
        const us = sl.map(uOf);
        const vs = sl.map(vOf);
        const uSpan = percentile([...us], 0.96) - percentile([...us], 0.04);
        const vSpan = percentile([...vs], 0.96) - percentile([...vs], 0.04);
        const w = Math.max(uSpan, vSpan);
        const th = Math.min(uSpan, vSpan);
        sliceWidths.push(w);
        sliceThicks.push(th);
        sliceRatios.push(w / Math.max(0.015, th));
      }
      const medW = percentile(sliceWidths, 0.5);
      const medT = percentile(sliceThicks, 0.5);
      const medRatio = percentile(sliceRatios, 0.5);
      if (
        populatedSlices < 5 ||
        medT >= 0.22 ||
        medW < 0.09 ||
        medW >= Math.min(0.55, streamLen * 0.42) ||
        medRatio < 1.35
      ) {
        continue;
      }
      const top = percentile(
        group.map((n) => n.y),
        0.97,
      );
      if (
        add(group, "sash", hostName, top, 0.9, () => 1, {
          seedFn: (n) => sOf(n) <= sMin + sSpan * 0.14,
          rampFn: (n) => smooth((sOf(n) - sMin) / sSpan, 0.08, 0.36),
          featherMax: 0.32,
          minDriven: 40,
          minFrac: 0.15,
        })
      ) {
        regions[regions.length - 1].streamAxis = {
          origin: [rx, ry, rz],
          along: [along.x, along.y, along.z],
          across: [across.x, across.y, across.z],
          normal: [normal.x, normal.y, normal.z],
        };
      }
    }
  }

  // Pass 5a: Detached wide hanging sleeves (L/R one-sided arm components hanging well below the arm bone line).
  // Effective hand-bone lock for wide hanging sleeves: Tripo's heat-diffusion rigger often
  // bleeds 0.15–0.38 [LR]_Hand weight onto wide sleeve fabric hanging far below the arm
  // (drop > 0.20). Real hands/fingers stay near the wrist axis (drop <= 0.18) and/or carry
  // dominant hand/finger weight, so relax only moderate Hand bleed on deep-hanging cloth.
  const sleeveHandWeight = (n, m) => {
    const hw = sum(n, hands);
    if (hw <= 0) return 0;
    const fw = sum(n, fingers);
    if (fw >= 0.15 || hw >= 0.55) return hw;
    const bleedFade = 1 - smooth(m.drop, 0.18, 0.3);
    const excessAboveBleed = Math.max(0, hw - 0.45);
    return Math.max(hw * bleedFade, excessAboveBleed, fw);
  };

  const sleeveArmMetrics = (group, arm) => {
    const metrics = new Map();
    const drops = [];
    for (const n of group) {
      const rx = n.p.x - arm.ua.x;
      const ry = n.p.y - arm.ua.y;
      const rz = n.p.z - arm.ua.z;
      const t = (rx * arm.dir.x + ry * arm.dir.y + rz * arm.dir.z) / arm.len;
      const ax = arm.ua.x + arm.dir.x * t * arm.len;
      const ay = arm.ua.y + arm.dir.y * t * arm.len;
      const az = arm.ua.z + arm.dir.z * t * arm.len;
      const dx = ax - n.p.x;
      const dy = ay - n.p.y;
      const dz = az - n.p.z;
      const drop = (dx * up.x + dy * up.y + dz * up.z) / scale;
      const cross =
        Math.abs(
          (n.p.x - ax) * back.x + (n.p.y - ay) * back.y + (n.p.z - az) * back.z,
        ) / scale;
      const m = { t, drop, cross };
      metrics.set(n, m);
      if (
        t >= 0.2 &&
        t <= 0.96 &&
        drop > 0.14 &&
        drop < 2.2 &&
        cross < 0.32 &&
        sleeveHandWeight(n, m) < 0.35
      ) {
        drops.push(drop);
      }
    }
    return { metrics, drops };
  };

  const sleeveMaxGain = 0.95;
  const sleeveSourceNodes = new Map();
  const armNodeMetric = (n, arm) => {
    const rx = n.p.x - arm.ua.x;
    const ry = n.p.y - arm.ua.y;
    const rz = n.p.z - arm.ua.z;
    const t = (rx * arm.dir.x + ry * arm.dir.y + rz * arm.dir.z) / arm.len;
    const ax = arm.ua.x + arm.dir.x * t * arm.len;
    const ay = arm.ua.y + arm.dir.y * t * arm.len;
    const az = arm.ua.z + arm.dir.z * t * arm.len;
    const dx = ax - n.p.x;
    const dy = ay - n.p.y;
    const dz = az - n.p.z;
    const drop = (dx * up.x + dy * up.y + dz * up.z) / scale;
    const cross =
      Math.abs(
        (n.p.x - ax) * back.x + (n.p.y - ay) * back.y + (n.p.z - az) * back.z,
      ) / scale;
    return { t, drop, cross };
  };

  for (const group of groups) {
    if (isOccupied(group)) continue;
    if (
      mean(group, (n) => sum(n, hands)) >= 0.25 ||
      mean(group, (n) => sum(n, legEnds)) >= 0.1 ||
      mean(group, (n) => sum(n, waistSkin)) >= 0.15 ||
      mean(group, (n) => sum(n, headSkin)) >= 0.15
    )
      continue;
    if (mean(group, (n) => sum(n, shoulderOrArmSkin)) < 0.12) continue;
    for (const arm of armSpecs) {
      if (mean(group, (n) => +(n.x * arm.sign > 0.05)) < 0.85) continue;
      const { metrics, drops } = sleeveArmMetrics(group, arm);
      if (drops.length < 60) continue;
      const drop90 = percentile(drops, 0.9);
      if (drop90 < 0.35) continue;
      const top = percentile(
        group.map((n) => n.y),
        0.97,
      );
      const minDrop = percentile(
        group.map((n) => metrics.get(n).drop),
        0.05,
      );
      const detachedCuff = minDrop > 0.18;
      const ok = add(
        group,
        "sleeve",
        arm.host,
        top,
        sleeveMaxGain,
        (n) => {
          const m = metrics.get(n);
          const armMask = detachedCuff
            ? smooth(top - n.y, 0.05, 0.24)
            : smooth(m.drop, 0.12, 0.3);
          return (
            armMask *
            (1 - smooth(sleeveHandWeight(n, m), 0.1, 0.38)) *
            (1 - smooth(sum(n, legSkin), 0.08, 0.3))
          );
        },
        {
          seedFn: (n) => {
            const m = metrics.get(n);
            const shw = sleeveHandWeight(n, m);
            if (sum(n, legSkin) > 0.2) return true;
            if (detachedCuff) return n.y >= top - 0.08 || shw > 0.3;
            return m.drop < 0.13 || (m.t < 0.14 && m.drop < 0.24) || shw > 0.3;
          },
          rampFn: (n) =>
            detachedCuff
              ? smooth(top - n.y, 0.05, 0.26)
              : smooth(metrics.get(n).drop, 0.12, 0.32),
          rigidEndWeightFn: (n) =>
            Math.max(sum(n, legEnds), sleeveHandWeight(n, metrics.get(n))),
          featherMax: 0.22,
          minDriven: 45,
          minFrac: 0.08,
        },
      );
      if (ok) {
        sleeveSourceNodes.set(regions[regions.length - 1], group);
        break;
      }
    }
  }

  // Pass 5b: Wide hanging sleeves welded into a larger torso/robe or hand component
  // (e.g. hanfu/kimono robes where sleeves stay welded to the torso/hands, or P2 cuts
  // a continuous wide sleeve mid-way across two parts). Extract only the strictly
  // arm-side, arm-skinned sub-region, hard-pin its weld seam, and when stitched along
  // the hanging fabric to an existing sleeve part on the same arm, merge into one
  // continuous multi-part sleeve panel so the P2 cut-edge drapes without a rigid ridge.
  const torsoOrLegSkin =
    /^(Waist|Hip|Pelvis|Spine|[LR]_(Thigh|Calf|Foot|Toe)|Head|Neck)/;
  for (const arm of armSpecs) {
    const existingIdx = regions.findIndex(
      (r) => r.role === "sleeve" && r.host === arm.host,
    );
    const existing = existingIdx >= 0 ? regions[existingIdx] : null;
    const existingNodes = existing ? sleeveSourceNodes.get(existing) : null;
    if (existing && !existingNodes) continue;
    const armOwnSkin = new RegExp(`^${arm.side}_(Upperarm|Forearm|Elbow)`);
    for (const group of groups) {
      if (
        existing &&
        (group[0].part === existing.partId ||
          existing.partIds?.has(group[0].part))
      ) {
        continue;
      }
      const freeNodes = group.filter(
        (n) => !n.ids.some((i) => occupied.has(i)),
      );
      if (freeNodes.length < 75) continue;
      const metrics = new Map();
      const coreSet = new Set();
      const coreDrops = [];
      for (const n of freeNodes) {
        const m = armNodeMetric(n, arm);
        metrics.set(n, m);
        if (
          n.x * arm.sign > 0.08 &&
          m.t >= 0.12 &&
          m.t <= 1.35 &&
          m.drop > 0.14 &&
          m.drop < 2.2 &&
          m.cross < 0.42 &&
          sum(n, armOwnSkin) >= 0.55 &&
          sleeveHandWeight(n, m) < 0.25 &&
          sum(n, legSkin) < 0.1
        ) {
          coreSet.add(n);
          coreDrops.push(m.drop);
        }
      }
      if (coreDrops.length < 60 || percentile(coreDrops, 0.9) < 0.38) continue;

      const subSet = new Set();
      for (const n of freeNodes) {
        const m = metrics.get(n);
        if (
          n.x * arm.sign > 0.05 &&
          m.t >= 0.04 &&
          m.t <= 1.8 &&
          sleeveHandWeight(n, m) < 0.25 &&
          sum(n, legSkin) < 0.15 &&
          sum(n, headSkin) < 0.15 &&
          (sum(n, armOwnSkin) >= 0.28 ||
            (m.drop > 0.1 && sum(n, shoulderOrArmSkin) >= 0.45))
        ) {
          subSet.add(n);
        }
      }
      // Keep only nodes topologically connected to the wide hanging sleeve core.
      const connected = new Set();
      const q = [];
      for (const n of coreSet) {
        if (subSet.has(n) && !connected.has(n)) {
          connected.add(n);
          q.push(n);
        }
      }
      for (let i = 0; i < q.length; i++) {
        for (const nb of q[i].adj.keys()) {
          if (subSet.has(nb) && !connected.has(nb)) {
            connected.add(nb);
            q.push(nb);
          }
        }
      }
      if (connected.size < 75) continue;

      // Any node touching outside the extracted sleeve sub-region is a torso/hand weld seam.
      const weldBoundary = new Set();
      for (const n of connected) {
        for (const nb of n.adj.keys()) {
          if (!connected.has(nb)) {
            weldBoundary.add(n);
            break;
          }
        }
      }
      const subGroup = [...connected];

      if (existing && existingNodes) {
        const existingNodeSet = new Set(existingNodes);
        const extraBridges = new Map();
        const addBridge = (a, b, d) => {
          let arr = extraBridges.get(a);
          if (!arr) {
            arr = [];
            extraBridges.set(a, arr);
          }
          arr.push([b, d]);
        };
        const stitchedSub = new Set();
        const stitchedExisting = new Set();
        let stitchedHanging = 0;
        for (const n of subGroup) {
          const hits = findCrossPartNeighbors(n, (other) =>
            existingNodeSet.has(other),
          );
          if (!hits.length) continue;
          stitchedSub.add(n);
          if (metrics.get(n).drop > 0.14) stitchedHanging++;
          for (const [other, d] of hits) {
            stitchedExisting.add(other);
            addBridge(n, other, d);
            addBridge(other, n, d);
          }
        }
        // Only merge when the two parts genuinely share a stitched cut-edge
        // across the hanging sleeve fabric (not an unrelated part or armpit contact).
        if (
          stitchedSub.size < 12 ||
          stitchedExisting.size < 12 ||
          stitchedHanging < 8
        ) {
          continue;
        }
        const combinedGroup = [...existingNodes, ...subGroup];
        const combinedMetrics = new Map(metrics);
        for (const n of existingNodes) {
          combinedMetrics.set(n, armNodeMetric(n, arm));
        }
        const combinedTop = percentile(
          combinedGroup.map((n) => n.y),
          0.97,
        );
        const combinedMinDrop = percentile(
          combinedGroup.map((n) => combinedMetrics.get(n).drop),
          0.05,
        );
        const detachedCuff = combinedMinDrop > 0.18;

        // Replace existing single-part sleeve with unified stitched multi-part sleeve.
        regions.splice(existingIdx, 1);
        for (const i of existing.indices) occupied.delete(i);
        const ok = add(
          combinedGroup,
          "sleeve",
          arm.host,
          combinedTop,
          sleeveMaxGain,
          (n) => {
            const m = combinedMetrics.get(n);
            const armMask = detachedCuff
              ? smooth(combinedTop - n.y, 0.05, 0.24)
              : smooth(m.drop, 0.12, 0.3);
            const torsoGuard = connected.has(n)
              ? 1 - smooth(sum(n, torsoOrLegSkin), 0.18, 0.42)
              : 1 - smooth(sum(n, legSkin), 0.08, 0.3);
            return (
              armMask *
              (1 - smooth(sleeveHandWeight(n, m), 0.1, 0.35)) *
              torsoGuard
            );
          },
          {
            seedFn: (n) => {
              const m = combinedMetrics.get(n);
              const shw = sleeveHandWeight(n, m);
              if (weldBoundary.has(n)) return true;
              if (connected.has(n) && sum(n, torsoOrLegSkin) > 0.25)
                return true;
              if (sum(n, legSkin) > 0.2) return true;
              if (detachedCuff) return n.y >= combinedTop - 0.08 || shw > 0.25;
              return (
                m.drop < 0.13 || (m.t < 0.16 && m.drop < 0.26) || shw > 0.25
              );
            },
            rampFn: (n) =>
              detachedCuff
                ? smooth(combinedTop - n.y, 0.05, 0.26)
                : smooth(combinedMetrics.get(n).drop, 0.12, 0.32),
            rigidEndWeightFn: (n) =>
              Math.max(
                sum(n, legEnds),
                sleeveHandWeight(n, combinedMetrics.get(n)),
              ),
            featherMax: 0.22,
            minDriven: 45,
            minFrac: 0.08,
            allowCrossPartInternal: true,
            extraBridges,
          },
        );
        if (ok) {
          sleeveSourceNodes.set(regions[regions.length - 1], combinedGroup);
          break;
        }
        // Roll back existing single-part sleeve if merged build was rejected.
        regions.splice(existingIdx, 0, existing);
        for (const i of existing.indices) occupied.add(i);
        continue;
      }

      const top = percentile(
        subGroup.map((n) => n.y),
        0.97,
      );
      const ok = add(
        subGroup,
        "sleeve",
        arm.host,
        top,
        sleeveMaxGain,
        (n) => {
          const m = metrics.get(n);
          return (
            smooth(m.drop, 0.12, 0.3) *
            (1 - smooth(sleeveHandWeight(n, m), 0.1, 0.35)) *
            (1 - smooth(sum(n, torsoOrLegSkin), 0.18, 0.42))
          );
        },
        {
          seedFn: (n) => {
            const m = metrics.get(n);
            return (
              weldBoundary.has(n) ||
              m.drop < 0.13 ||
              (m.t < 0.16 && m.drop < 0.26) ||
              sum(n, torsoOrLegSkin) > 0.25 ||
              sleeveHandWeight(n, m) > 0.25
            );
          },
          rampFn: (n) => smooth(metrics.get(n).drop, 0.12, 0.32),
          rigidEndWeightFn: (n) =>
            Math.max(sum(n, legEnds), sleeveHandWeight(n, metrics.get(n))),
          featherMax: 0.22,
          minDriven: 45,
          minFrac: 0.08,
        },
      );
      if (ok) break;
    }
  }

  // Guard against asymmetric P2 segmentation where a symmetric wide-sleeve robe
  // had one arm detached (passing Pass 5) while the opposite arm stayed welded
  // into the torso: simulating only one sleeve creates broken left/right asymmetry.
  {
    const detectedSleeves = regions.filter((r) => r.role === "sleeve");
    const sides = new Set(detectedSleeves.map((r) => r.host?.[0]));
    if (sides.size === 1 && armSpecs.length === 2) {
      const missingSide = sides.has("L") ? "R" : "L";
      const missingArm = armSpecs.find((a) => a.side === missingSide);
      if (missingArm) {
        const oppDrops = [];
        for (const n of nodes) {
          if (n.x * missingArm.sign <= 0.05) continue;
          if (sum(n, shoulderOrArmSkin) < 0.35 || sum(n, hands) >= 0.35) {
            continue;
          }
          const rx = n.p.x - missingArm.ua.x;
          const ry = n.p.y - missingArm.ua.y;
          const rz = n.p.z - missingArm.ua.z;
          const t =
            (rx * missingArm.dir.x +
              ry * missingArm.dir.y +
              rz * missingArm.dir.z) /
            missingArm.len;
          if (t < 0.2 || t > 0.96) continue;
          const ax = missingArm.ua.x + missingArm.dir.x * t * missingArm.len;
          const ay = missingArm.ua.y + missingArm.dir.y * t * missingArm.len;
          const az = missingArm.ua.z + missingArm.dir.z * t * missingArm.len;
          const drop =
            ((ax - n.p.x) * up.x + (ay - n.p.y) * up.y + (az - n.p.z) * up.z) /
            scale;
          const cross =
            Math.abs(
              (n.p.x - ax) * back.x +
                (n.p.y - ay) * back.y +
                (n.p.z - az) * back.z,
            ) / scale;
          if (drop > 0.14 && drop < 1.35 && cross < 0.32) oppDrops.push(drop);
        }
        if (oppDrops.length >= 60 && percentile(oppDrops, 0.9) >= 0.35) {
          for (let i = regions.length - 1; i >= 0; i--) {
            if (regions[i].role !== "sleeve") continue;
            const removed = regions.splice(i, 1)[0];
            for (const vi of removed.indices) occupied.delete(vi);
            rejected.push({
              partId: removed.partId,
              role: "sleeve",
              reason: "asymmetric-welded-sleeve",
            });
          }
        }
      }
    }
  }

  // Pass 6: Waist-hung narrow sashes, front aprons, and detached rear coat-tails.
  for (const group of groups) {
    if (isOccupied(group)) continue;
    const top = percentile(
      group.map((n) => n.y),
      0.97,
    );
    const bottom = percentile(
      group.map((n) => n.y),
      0.03,
    );
    const length = top - bottom;
    const seam = group.filter((n) => n.y >= top - 0.16);
    const free = group.filter((n) => n.y < top - length * 0.5);
    if (
      length < 0.34 ||
      bottom > -0.22 ||
      seam.length < 8 ||
      free.length < 30 ||
      mean(group, (n) => sum(n, hands)) > 0.08 ||
      mean(free, (n) => sum(n, legEnds)) > 0.18
    )
      continue;
    const width =
      percentile(
        free.map((n) => n.x),
        0.93,
      ) -
      percentile(
        free.map((n) => n.x),
        0.07,
      );
    const rear = mean(free, (n) => +(n.z > 0.09));
    const front = mean(free, (n) => +(n.z < -0.12));
    if (
      top > -0.15 &&
      top < 0.46 &&
      mean(seam, (n) => sum(n, waistSkin)) > 0.69 &&
      mean(free, (n) => +(legDist(n) > 0.18)) > 0.75
    ) {
      const role =
        width < 0.2
          ? "sash"
          : front > 0.88
            ? "apron"
            : rear > 0.84
              ? "coat-tail"
              : null;
      if (role) {
        add(
          group,
          role,
          "Hip",
          top,
          0.82,
          (n) => smooth(legDist(n), 0.12, 0.23),
          {
            featherMax: 0.28,
          },
        );
      }
    }
  }

  // Pass 7: Wrap-around skirts, open-front split coats, robes, and poncho lower hems.
  const legFrameBones = (() => {
    const toLocal = (name) => {
      const p = bone.get(name);
      if (!p) return null;
      const q = p.clone().sub(hip).divideScalar(scale);
      return { x: q.dot(side), y: q.dot(up), z: q.dot(back) };
    };
    const lTh = toLocal("L_Thigh");
    const lCf = toLocal("L_Calf");
    const lFt = toLocal("L_Foot");
    const rTh = toLocal("R_Thigh");
    const rCf = toLocal("R_Calf");
    const rFt = toLocal("R_Foot");
    if (!lTh || !lCf || !lFt || !rTh || !rCf || !rFt) return null;
    return {
      L: { th: lTh, cf: lCf, ft: lFt },
      R: { th: rTh, cf: rCf, ft: rFt },
    };
  })();
  const isSplitTrouserTubes = (lower, lowerBot) => {
    if (!legFrameBones) return false;
    const isClosedLegTube = (comp, sideKey) => {
      if (comp.length < 30) return false;
      if (mean(comp, (n) => sum(n, calfSkin)) < 0.5) return false;
      const { th, cf, ft } = legFrameBones[sideKey];
      const legBins = new Array(12).fill(0);
      let medial = 0;
      for (const n of comp) {
        let lx;
        let lz;
        if (n.y >= cf.y) {
          const t = T.MathUtils.clamp(
            (n.y - th.y) / Math.min(-1e-4, cf.y - th.y),
            0,
            1,
          );
          lx = th.x + (cf.x - th.x) * t;
          lz = th.z + (cf.z - th.z) * t;
        } else {
          const t = T.MathUtils.clamp(
            (n.y - cf.y) / Math.min(-1e-4, ft.y - cf.y),
            0,
            1,
          );
          lx = cf.x + (ft.x - cf.x) * t;
          lz = cf.z + (ft.z - cf.z) * t;
        }
        const dx = n.x - lx;
        const dz = n.z - lz;
        const ang = (Math.atan2(dz, dx) / (Math.PI * 2) + 1) % 1;
        legBins[Math.min(11, Math.floor(ang * 12))]++;
        const isMedial =
          sideKey === "L"
            ? dx > 0.025 && n.x < 0.02 && Math.abs(dz) < 0.18
            : dx < -0.025 && n.x > -0.02 && Math.abs(dz) < 0.18;
        if (isMedial) medial++;
      }
      const wrap = legBins.filter((c) => c >= 2).length / 12;
      return wrap >= 0.9 && medial / comp.length >= 0.08;
    };
    // Probe multiple lower-hem slices so both tall A-pose trousers (crotch above
    // 0.55*lowerBot) and short/low-crotch stylized trousers (crotch between
    // 0.55 and 0.78*lowerBot) split cleanly into their two leg tubes.
    const lowCuts = [
      Math.min(-0.35, lowerBot * 0.55),
      lowerBot * 0.68,
      lowerBot * 0.78,
    ];
    for (const lowCut of lowCuts) {
      const lowBand = lower.filter((n) => n.y < lowCut);
      if (lowBand.length < 60) continue;
      const lowSet = new Set(lowBand);
      const visited = new Set();
      const comps = [];
      for (const n of lowBand) {
        if (visited.has(n)) continue;
        const q = [n];
        visited.add(n);
        let sumX = 0;
        let leftCnt = 0;
        let rightCnt = 0;
        for (let k = 0; k < q.length; k++) {
          const u = q[k];
          sumX += u.x;
          if (u.x < -0.02) leftCnt++;
          if (u.x > 0.02) rightCnt++;
          for (const nb of u.adj.keys()) {
            if (lowSet.has(nb) && !visited.has(nb)) {
              visited.add(nb);
              q.push(nb);
            }
          }
        }
        comps.push({
          nodes: q,
          meanX: sumX / q.length,
          oneSided: Math.max(leftCnt, rightCnt) / q.length,
        });
      }
      if (comps.length < 2) continue;
      comps.sort((a, b) => b.nodes.length - a.nodes.length);
      const c0 = comps[0];
      const c1 = comps[1];
      if (
        c0.meanX * c1.meanX >= 0 ||
        c0.oneSided < 0.9 ||
        c1.oneSided < 0.9 ||
        (c0.nodes.length + c1.nodes.length) / lowBand.length < 0.85
      ) {
        continue;
      }
      const leftComp = c0.meanX < 0 ? c0.nodes : c1.nodes;
      const rightComp = c0.meanX < 0 ? c1.nodes : c0.nodes;
      if (isClosedLegTube(leftComp, "L") && isClosedLegTube(rightComp, "R")) {
        return true;
      }
    }
    return false;
  };
  const nonSleeveOccupied = new Set();
  for (const r of regions) {
    if (r.role === "sleeve") continue;
    for (const i of r.indices) nonSleeveOccupied.add(i);
  }
  for (const rawGroup of groups) {
    if (rawGroup.some((n) => n.ids.some((i) => nonSleeveOccupied.has(i)))) {
      continue;
    }
    const group = rawGroup.filter((n) => !n.ids.some((i) => occupied.has(i)));
    if (group.length < 160) continue;
    if (
      mean(group, (n) => sum(n, hands)) >= 0.1 ||
      mean(group, (n) => sum(n, headSkin)) >= 0.42
    )
      continue;
    // If a single welded component contains both a coat/skirt and the character's
    // boots/trouser legs, flood-fill upward from Foot/Toe nodes through the narrow
    // leg cylinder so boots, calves, and fitted trouser legs stay 100% rigid.
    const legTube = new Set();
    const legQueue = [];
    for (const n of group) {
      if (sum(n, legEnds) > 0.28) {
        legTube.add(n);
        legQueue.push(n);
      }
    }
    for (let qi = 0; qi < legQueue.length; qi++) {
      const u = legQueue[qi];
      for (const nb of u.adj.keys()) {
        if (!legTube.has(nb) && nb.y < 0.04 && legDist(nb) < 0.21) {
          legTube.add(nb);
          legQueue.push(nb);
        }
      }
    }
    const hasWeldedLegs = legTube.size > 0;
    const lower = group.filter(
      (n) => !legTube.has(n) && n.y < 0.04 && sum(n, legEnds) < 0.35,
    );
    if (lower.length < 160) continue;
    if (mean(lower, (n) => sum(n, headSkin)) >= 0.05) continue;
    if (mean(lower, (n) => sum(n, legEnds)) >= 0.16) continue;
    if (mean(lower, (n) => sum(n, calfSkin)) >= 0.72) continue;
    const lowerBot = percentile(
      lower.map((n) => n.y),
      0.05,
    );
    if (lowerBot > -0.45) continue;
    const hemCutoff = Math.min(-0.15, lowerBot * 0.42);
    const hemFree = lower.filter((n) => n.y < hemCutoff);
    if (hemFree.length < 70) continue;
    const leftHemFrac = mean(hemFree, (n) => +(n.x < -0.05));
    const rightHemFrac = mean(hemFree, (n) => +(n.x > 0.05));
    if (leftHemFrac < 0.15 || rightHemFrac < 0.15) continue;
    const legClr = mean(hemFree, (n) => +(legDist(n) > 0.18));
    const legMed = percentile(hemFree.map(legDist), 0.5);
    const radMed = percentile(
      hemFree.map((n) => Math.hypot(n.x, n.z)),
      0.5,
    );
    if (legClr < 0.5 || legMed < 0.185 || radMed < 0.285) continue;
    // Reject trousers with inner-thigh inseam walls between the two legs.
    const inseamFrac = mean(
      hemFree,
      (n) => +(Math.abs(n.x) < 0.065 && Math.abs(n.z) < 0.11 && n.y < -0.2),
    );
    if (inseamFrac >= 0.08) continue;
    // Reject split two-legged trousers / wide hakama whose lower hem separates below
    // the crotch into two closed leg tubes wrapping L_Leg and R_Leg (even in a wide
    // A-pose where open air between the legs bypasses narrow centerline inseam checks).
    if (isSplitTrouserTubes(lower, lowerBot)) {
      rejected.push({
        partId: group[0].part,
        role: "skirt",
        reason: "split-trouser-tubes",
      });
      continue;
    }
    const bins = new Array(36).fill(0);
    for (const n of hemFree) {
      const a = (Math.atan2(n.z, n.x) / (Math.PI * 2) + 1) % 1;
      bins[Math.min(35, Math.floor(a * 36))]++;
    }
    const arc = bins.filter((c) => c >= 2).length / 36;
    if (arc < 0.35) continue;

    const top = percentile(
      group.map((n) => n.y),
      0.97,
    );
    const seamTop = Math.min(0.06, top);
    const armSkin = /^[LR]_(Clavicle|Upperarm|Forearm|Elbow|Hand)/;
    const skirtNodes = group.filter(
      (n) =>
        !legTube.has(n) &&
        n.y <= seamTop + 0.1 &&
        sum(n, legEnds) < 0.45 &&
        sum(n, armSkin) < 0.35,
    );
    if (skirtNodes.length < 140) continue;
    const legTubeSeam = new Set();
    if (hasWeldedLegs) {
      for (const n of skirtNodes) {
        for (const nb of n.adj.keys()) {
          if (legTube.has(nb)) {
            legTubeSeam.add(n);
            break;
          }
        }
      }
    }
    const hemZone = lowerBot + Math.max(0.18, (seamTop - lowerBot) * 0.35);
    add(
      skirtNodes,
      "skirt",
      "Hip",
      seamTop,
      0.85,
      (n) =>
        hasWeldedLegs
          ? smooth(legDist(n), 0.11, 0.21)
          : n.y < hemZone
            ? Math.max(0.45, smooth(legDist(n), 0.055, 0.14))
            : smooth(legDist(n), 0.075, 0.155),
      {
        seedFn: (n) =>
          n.y >= seamTop - 0.04 ||
          legTubeSeam.has(n) ||
          (hasWeldedLegs
            ? legDist(n) < 0.12
            : n.y > hemZone && legDist(n) < 0.075) ||
          sum(n, legEnds) > 0.28,
        rampFn: (n) => smooth(seamTop - n.y, 0.04, 0.32),
        featherMax: 0.26,
        minDriven: 80,
        minFrac: 0.12,
      },
    );
  }

  // Pass 8: Attach tiny disconnected decorative islands (< 95 nodes) sitting directly
  // on a moving cloth region of the same part so studs/tassels ride along with the cloth.
  if (regions.length) {
    const byPart = new Map();
    for (const r of regions) {
      if (!r.gain) continue;
      const uniq = new Map();
      for (const i of r.indices) {
        const g = r.gain.get(i) ?? 0;
        if (g > 0.04 && !uniq.has(rows[i])) uniq.set(rows[i], g);
      }
      if (!uniq.size) continue;
      const list = [...uniq.entries()].map(([n, g]) => ({ p: n.p, g }));
      const rParts = r.partIds ? [...r.partIds] : [r.partId];
      for (const pid of rParts) {
        const arr = byPart.get(pid) ?? [];
        arr.push({ region: r, moved: list });
        byPart.set(pid, arr);
      }
    }
    const maxAttachSq = (0.065 * scale) ** 2;
    for (const group of allGroups) {
      if (group.length >= 95 || isOccupied(group)) continue;
      const cands = byPart.get(group[0].part);
      if (!cands?.length) continue;
      if (
        mean(group, (n) => sum(n, hands)) >= 0.15 ||
        mean(group, (n) => sum(n, legEnds)) >= 0.15 ||
        (mean(group, (n) => sum(n, calfSkin)) >= 0.4 &&
          mean(group, legDist) < 0.18)
      )
        continue;
      const headF = mean(group, (n) => sum(n, headSkin));
      let cx = 0;
      let cy = 0;
      let cz = 0;
      for (const n of group) {
        cx += n.p.x;
        cy += n.p.y;
        cz += n.p.z;
      }
      const invN = 1 / group.length;
      cx *= invN;
      cy *= invN;
      cz *= invN;
      let bestD2 = maxAttachSq;
      let bestRegion = null;
      let bestGain = 0;
      for (const { region, moved } of cands) {
        if (headF >= 0.5 && region.role !== "hair") continue;
        for (let k = 0; k < moved.length; k++) {
          const p = moved[k].p;
          const dx = p.x - cx;
          const dy = p.y - cy;
          const dz = p.z - cz;
          const d2 = dx * dx + dy * dy + dz * dz;
          if (d2 < bestD2) {
            bestD2 = d2;
            bestRegion = region;
            bestGain = moved[k].g;
          }
        }
      }
      if (bestRegion) {
        for (const n of group) {
          for (const i of n.ids) {
            bestRegion.indices.add(i);
            bestRegion.gain.set(i, bestGain);
            occupied.add(i);
          }
        }
      }
    }
  }

  return {
    regions,
    rejected,
    reason: regions.length
      ? ""
      : rejected.length
        ? "insufficient-safe-coverage"
        : "no-confident-region",
  };
}
