import { capeSurface } from "./cloth-surface.js";

// Construct hanging garment sheets in the biped's bind frame, limited to the selected part.
export function makeGarmentPanels(
  T,
  mesh,
  bones,
  bind,
  partId,
  role,
  {
    columns = 8,
    segments = 5,
    region = null,
    rootSpread = 1,
    maxGain = 0.86,
    panelIndex = 0,
  } = {},
) {
  const V = T.Vector3;
  const {
    position,
    partId: ids,
    skinIndex,
    skinWeight,
  } = mesh.geometry.attributes;
  const bone = (n) => bones.find((b) => b.name === n);
  const at = (n) => bone(n)?.getWorldPosition(new V());
  const hip = at("Hip");
  const head = at("Head");
  const l = at("L_Thigh");
  const r = at("R_Thigh");
  if (!ids || !hip || !head || !l || !r) return [];
  const span = hip.distanceTo(head);
  if (span < 1e-5) return [];
  const up = head.clone().sub(hip).normalize();
  const side = r.sub(l);
  side.addScaledVector(up, -side.dot(up));
  if (side.lengthSq() < 1e-10) return [];
  side.normalize();
  const back = new V().crossVectors(side, up).normalize();
  const eye = at("L_Eye");
  if (eye && eye.sub(head).dot(back) > 0) back.negate();

  const limbBone = bones.map((b) => /(Calf|Foot|Toe)/.test(b.name));
  const rigidEndBone = bones.map((b) =>
    /^[LR]_(Hand|Thumb|Index|Mid|Ring|Pinky|Foot|Toe)/.test(b.name),
  );
  const rigidFingerOrFootBone = bones.map((b) =>
    /^[LR]_(Thumb|Index|Mid|Ring|Pinky|Foot|Toe)/.test(b.name),
  );
  const rigidHandBone = bones.map((b) => /^[LR]_Hand$/.test(b.name));
  const headBoneMask = bones.map((b) => /^(Head|Neck)/.test(b.name));
  const boneMaskWeight = (i, mask) => {
    if (!skinIndex || !skinWeight) return 0;
    let sum = 0;
    for (let s = 0; s < 4; s++) {
      const w = skinWeight.getComponent(i, s);
      if (w > 0 && mask[skinIndex.getComponent(i, s)]) sum += w;
    }
    return sum;
  };
  const limbWeight = (i) => boneMaskWeight(i, limbBone);

  // Judge limbs per welded connected piece when building from a manual role hint.
  const coveredLimbs = (part) => {
    const out = new Set();
    const index = mesh.geometry.index?.array;
    if (!index) return out;
    const parent = new Map();
    const find = (i) => {
      let cur = i;
      while (parent.get(cur) !== cur) cur = parent.get(cur);
      let k = i;
      while (parent.get(k) !== cur) {
        const next = parent.get(k);
        parent.set(k, cur);
        k = next;
      }
      return cur;
    };
    const union = (a, b) => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent.set(ra, rb);
    };
    const weld = new Map();
    for (let i = 0; i < position.count; i++) {
      if (ids.getX(i) !== part) continue;
      parent.set(i, i);
      const key = `${Math.round(position.getX(i) * 1e5)},${Math.round(position.getY(i) * 1e5)},${Math.round(position.getZ(i) * 1e5)}`;
      if (weld.has(key)) union(i, weld.get(key));
      else weld.set(key, i);
    }
    for (let t = 0; t < index.length; t += 3) {
      if (
        parent.has(index[t]) &&
        parent.has(index[t + 1]) &&
        parent.has(index[t + 2])
      ) {
        union(index[t], index[t + 1]);
        union(index[t + 1], index[t + 2]);
      }
    }
    const pieces = new Map();
    for (const i of parent.keys()) {
      const rootIdx = find(i);
      const piece = pieces.get(rootIdx) ?? { ids: [], limb: 0 };
      piece.ids.push(i);
      piece.limb += limbWeight(i);
      pieces.set(rootIdx, piece);
    }
    for (const p of pieces.values()) {
      if (p.limb / p.ids.length > 0.5) {
        for (const i of p.ids) out.add(i);
      }
    }
    return out;
  };

  const skirtLimbs = !region && role === "skirt" ? coveredLimbs(partId) : null;
  const partMatches = (pid) =>
    region?.partIds ? region.partIds.has(pid) : pid === partId;
  const rows = [];
  for (let i = 0; i < position.count; i++) {
    // Adaptive sleeve regions already guard wrist/near-hand vertices geometrically
    // while tolerating moderate [LR]_Hand weight bleed on deep-hanging wide sleeves.
    const endBoneOk =
      role === "sleeve" && region?.gain
        ? boneMaskWeight(i, rigidFingerOrFootBone) <= 0.15 &&
          boneMaskWeight(i, rigidHandBone) <= 0.55
        : boneMaskWeight(i, rigidEndBone) <= 0.15;
    if (
      partMatches(ids.getX(i)) &&
      (!region || region.indices.has(i)) &&
      !skirtLimbs?.has(i) &&
      endBoneOk &&
      (role === "hair" || boneMaskWeight(i, headBoneMask) <= 0.25)
    ) {
      const p = new V().fromBufferAttribute(position, i).applyMatrix4(bind);
      const q = p.clone().sub(hip).divideScalar(span);
      rows.push({ i, x: q.dot(side), y: q.dot(up), z: q.dot(back), p });
    }
  }
  const range = (a, b, x) => T.MathUtils.smoothstep(x, a, b);
  const sleeve = role === "sleeve";
  const shawl = role === "shawl";
  const split = !region && (role === "coat-tail" || sleeve);
  const hem =
    role === "skirt" ||
    (region?.sourceRole === "skirt" &&
      (role === "tabard" || role === "coat-tail" || role === "apron"));
  const twoPi = Math.PI * 2;
  const angOf = (v) => (Math.atan2(v.z, v.x) / twoPi + 1) % 1;
  const radOf = (v) => Math.hypot(v.x, v.z);

  const shawlSide = shawl
    ? rows.reduce((sum, v) => sum + v.x * range(0.17, 0.4, Math.abs(v.x)), 0)
    : 0;
  const clavicles = ["L_Clavicle", "R_Clavicle"].map(bone).filter(Boolean);
  const shoulderHost =
    shawl && Math.abs(shawlSide) > 1
      ? clavicles.sort((a, b) => {
          const score = (joint) =>
            joint.getWorldPosition(new V()).sub(hip).dot(side) *
            Math.sign(shawlSide);
          return score(b) - score(a);
        })[0]
      : undefined;

  const detachedGain =
    region?.confidence === "matched-pair" && Number.isFinite(region.score)
      ? T.MathUtils.lerp(0.28, 0.72, range(0.7, 0.84, region.score))
      : 0.28;

  const outputs = [];

  const featherPanelSeams = (bindings, widthFactor = 0.14) => {
    const idx = mesh.geometry.index?.array;
    if (!idx || !bindings.size) return;
    const partNodes = new Map();
    const vertToNode = new Map();
    const q = 1e5;
    for (const row of rows) {
      const key = `${Math.round(position.getX(row.i) * q)},${Math.round(position.getY(row.i) * q)},${Math.round(position.getZ(row.i) * q)}`;
      let node = partNodes.get(key);
      if (!node) {
        node = { p: row.p, ids: [], adj: new Map(), pinned: false };
        partNodes.set(key, node);
      }
      node.ids.push(row.i);
      if (!bindings.has(row.i)) node.pinned = true;
      vertToNode.set(row.i, node);
    }
    for (let t = 0; t < idx.length; t += 3) {
      const a = vertToNode.get(idx[t]);
      const b = vertToNode.get(idx[t + 1]);
      const c = vertToNode.get(idx[t + 2]);
      if (!a || !b || !c) continue;
      const link = (u, v) => {
        if (u === v || u.adj.has(v)) return;
        const d = u.p.distanceTo(v.p);
        u.adj.set(v, d);
        v.adj.set(u, d);
      };
      link(a, b);
      link(b, c);
      link(c, a);
    }
    const maxDist = widthFactor * span;
    const dist = new Map();
    const queue = [];
    for (const node of partNodes.values()) {
      if (node.pinned) {
        dist.set(node, 0);
        queue.push(node);
      }
    }
    if (!queue.length) return;
    for (let qHead = 0; qHead < queue.length; qHead++) {
      const u = queue[qHead];
      const du = dist.get(u);
      for (const [v, w] of u.adj) {
        const nd = du + w;
        if (nd < maxDist && nd + 1e-6 < (dist.get(v) ?? Infinity)) {
          dist.set(v, nd);
          queue.push(v);
        }
      }
    }
    for (const node of partNodes.values()) {
      const d = dist.get(node);
      if (d === undefined) continue;
      const f = range(maxDist * 0.06, maxDist, d);
      for (const i of node.ids) {
        const b = bindings.get(i);
        if (!b) continue;
        b.gain *= f;
        if (b.gain <= 0.001) bindings.delete(i);
      }
    }
  };

  for (const limb of split ? ["L", "R"] : [""]) {
    const host =
      (region ? bone(region.host) : shoulderHost) ??
      bone(
        sleeve
          ? `${limb}_Forearm`
          : role === "hair"
            ? "Head"
            : shawl
              ? "Spine02"
              : "Hip",
      );
    if (!host) continue;
    const anchor = host.getWorldPosition(new V()).sub(hip).divideScalar(span);
    const ax = anchor.dot(side);
    const ay = anchor.dot(up);
    const shoulder = (at("L_Clavicle")?.sub(hip).dot(up) ?? span * 0.65) / span;
    let selected = rows
      .map((v) => {
        const { x, y, z } = v;
        let gain;
        if (region) gain = 1;
        else if (sleeve)
          gain =
            range(0.08, 0.3, ay - y) * range(0.45, 0.72, Math.sign(ax) * x);
        else if (role === "hair")
          gain =
            range(0.06, 0.26, z) *
            range(0.04, 0.29, 1 - y) *
            (1 - range(0.18, 0.34, Math.abs(x)));
        else if (role === "shawl")
          gain = range(0.06, 0.3, shoulder - y) * range(0.17, 0.4, Math.abs(x));
        else if (role === "coat-tail")
          gain =
            range(0.03, 0.24, -y) *
            range(0.015, 0.14, (limb === "L" ? -1 : 1) * x);
        else if (role === "apron" || role === "tabard")
          gain = range(-0.02, 0.23, -y) * range(0.015, 0.16, -z);
        else gain = range(-0.04, 0.2, -y);
        return { ...v, gain };
      })
      .filter((v) => v.gain > 0.025);
    if (selected.length < 24) continue;

    // For welded head+hair meshes, region.indices contains the entire skull/face
    // (gain = 0) far above and in front of the nape. Trim the chain domain to the
    // driven rear hair plus a thin rear-only nape collar so chain roots anchor behind
    // the neck (preserving the Head collider and avoiding a shoulder-blade step cut).
    if (role === "hair" && region?.gain) {
      const driven = selected.filter(
        (v) => (region.gain.get(v.i) ?? 0) > 0.001,
      );
      if (driven.length >= 24) {
        const qPick = (xs, f) =>
          xs.sort((a, b) => a - b)[Math.floor((xs.length - 1) * f)];
        const drivenTop = qPick(
          driven.map((v) => v.y),
          0.99,
        );
        const drivenLeft = qPick(
          driven.map((v) => v.x),
          0.02,
        );
        const drivenRight = qPick(
          driven.map((v) => v.x),
          0.98,
        );
        const drivenMinZ = qPick(
          driven.map((v) => v.z),
          0.05,
        );
        const collarZ = Math.max(0.08, drivenMinZ - 0.05);
        selected = selected.filter(
          (v) =>
            (region.gain.get(v.i) ?? 0) > 0.001 ||
            (v.y >= drivenTop - 0.04 &&
              v.y <= drivenTop + 0.09 &&
              v.z >= collarZ &&
              v.x >= drivenLeft - 0.06 &&
              v.x <= drivenRight + 0.06),
        );
      }
    }

    const inv = host.matrixWorld.clone().invert();
    const qInv = host.getWorldQuaternion(new T.Quaternion()).invert();
    const colCount = T.MathUtils.clamp(Math.trunc(columns), 2, 16);
    const segCount = T.MathUtils.clamp(Math.trunc(segments), 3, 12);
    const quant = (xs, f) =>
      xs.sort((a, b) => a - b)[Math.floor((xs.length - 1) * f)];

    const toWorld = (x, y, z) =>
      hip
        .clone()
        .addScaledVector(side, x * span)
        .addScaledVector(up, y * span)
        .addScaledVector(back, z * span);

    if (region?.streamAxis) {
      const built = streamRibbon(
        T,
        selected,
        host,
        inv,
        qInv,
        toWorld,
        partId,
        role,
        colCount,
        segCount,
        quant,
        region,
        panelIndex,
      );
      const allowed = new Set(selected.map((v) => v.i));
      for (const p of built) {
        if (region?.partIds) p.partIds = region.partIds;
        attachSurfaceSamples(
          T,
          mesh,
          bind,
          p,
          partId,
          allowed,
          inv,
          region?.partIds,
        );
      }
      outputs.push(...built.filter((p) => p.bindings.size));
      continue;
    }

    const left = quant(
      selected.map((v) => v.x),
      0.02,
    );
    const right = quant(
      selected.map((v) => v.x),
      0.98,
    );
    const top = quant(
      selected.map((v) => v.y),
      0.98,
    );
    const bottom = quant(
      selected.map((v) => v.y),
      0.02,
    );
    if (right - left < 0.018 || top - bottom < 0.09) continue;

    const surface =
      region && (role === "cape" || shawl)
        ? capeSurface(
            T,
            mesh,
            selected,
            colCount,
            segCount,
            hip,
            side,
            up,
            back,
            span,
            rootSpread,
            (at("Spine02") ?? hip).sub(hip).dot(back) / span + 0.035,
          )
        : null;

    const rootBand =
      region?.confidence === "matched-pair"
        ? selected.filter((v) => v.y >= top - (top - bottom) * 0.16)
        : [];
    const rootXs = rootBand.map((v) => v.x);
    const rootMin = rootXs.length >= 8 ? quant(rootXs, 0.08) : left;
    const rootMax = rootXs.length >= 8 ? quant(rootXs, 0.92) : right;

    if (hem) {
      const arc = hemArc(selected, angOf, radOf, top, bottom);
      if (arc) {
        const built = hemSkirt(
          T,
          selected,
          host,
          inv,
          qInv,
          top,
          bottom,
          toWorld,
          partId,
          role,
          colCount,
          segCount,
          range,
          quant,
          arc,
          region,
          panelIndex,
        );
        const allowed = new Set(selected.map((v) => v.i));
        for (const p of built) {
          if (region?.partIds) p.partIds = region.partIds;
          attachSurfaceSamples(
            T,
            mesh,
            bind,
            p,
            partId,
            allowed,
            inv,
            region?.partIds,
          );
        }
        if (!region) {
          for (const p of built) featherPanelSeams(p.bindings, 0.11);
        }
        outputs.push(...built.filter((p) => p.bindings.size));
      }
      continue;
    }

    const meanZ =
      selected.reduce((s, v) => s + v.z, 0) / Math.max(1, selected.length);
    const zQuant =
      role === "apron" ||
      role === "tabard" ||
      (role === "sash" && meanZ < -0.05)
        ? 0.2
        : role === "hair" || role === "sleeve" || role === "cape" || shawl
          ? 0.75
          : 0.5;
    const strand = Array.from({ length: colCount }, (_, k) => {
      const x = T.MathUtils.lerp(left, right, k / Math.max(1, colCount - 1));
      const near = selected.filter(
        (v) =>
          Math.abs(v.x - x) <
          ((right - left) / Math.max(1, colCount - 1)) * 1.6,
      );
      const data = near.length < 10 ? selected : near;
      const points =
        surface?.[k].map((s) => s.point) ??
        Array.from({ length: segCount + 1 }, (_, m) => {
          const y = T.MathUtils.lerp(top, bottom, m / segCount);
          const slice = data.filter(
            (v) => Math.abs(v.y - y) < (top - bottom) / segCount,
          );
          const zs = (slice.length ? slice : data).map((v) => v.z);
          const z = quant(zs, zQuant);
          const rootX = T.MathUtils.lerp(
            rootMin,
            rootMax,
            k / Math.max(1, colCount - 1),
          );
          const half = ((rootMax - rootMin) / Math.max(1, colCount - 1)) * 0.49;
          const support = rootBand.filter((v) => Math.abs(v.x - rootX) <= half);
          const fitted = support.length
            ? support.reduce((sum, v) => sum + v.x, 0) / support.length
            : rootX;
          return toWorld(
            T.MathUtils.lerp(fitted, x, range(0, 0.35, m / segCount)),
            y,
            z,
          );
        });
      const h = points[0];
      return {
        surfaceSamples: surface?.[k],
        k: k + partId * 13 + panelIndex * 7,
        partId,
        garmentRole: role,
        restPts: points,
        p: points.map((p) => p.clone()),
        prev: points.map((p) => p.clone()),
        anchor: h.clone(),
        anchorPrev: h.clone(),
        headLocal: h.clone().applyMatrix4(inv),
        anchorBone: host,
        anchorBindQuatInv: qInv,
        segCount,
        segLengths: points
          .slice(1)
          .map((p, i) => Math.max(1e-4, p.distanceTo(points[i]))),
        isCapeBone: true,
        softOverlay: true,
      };
    });

    const bindings = new Map();
    for (const v of selected) {
      const t =
        T.MathUtils.clamp((top - v.y) / (top - bottom), 0, 1) * segCount;
      const m = Math.min(segCount - 1, Math.floor(t));
      const q = t - m;
      const u =
        T.MathUtils.clamp((v.x - left) / (right - left), 0, 1) * (colCount - 1);
      const k = Math.min(colCount - 2, Math.floor(u));
      const f = u - k;
      const corners = [
        [k, m, (1 - f) * (1 - q)],
        [k, m + 1, (1 - f) * q],
        [k + 1, m, f * (1 - q)],
        [k + 1, m + 1, f * q],
      ];
      const rest = new V();
      for (const [a, b, w] of corners)
        rest.addScaledVector(strand[a].restPts[b], w);
      const gain = region?.gain
        ? (region.gain.get(v.i) ?? 0)
        : v.gain *
          range(0.01, region?.host ? 0.58 : 0.28, t / segCount) *
          (region?.host
            ? detachedGain
            : role === "hair"
              ? 0.7
              : shawl
                ? 0.28
                : maxGain);
      if (gain > 0.001) {
        bindings.set(v.i, {
          corners,
          strand,
          rest: rest.applyMatrix4(inv),
          gain,
        });
      }
    }
    if (!region) featherPanelSeams(bindings, role === "sleeve" ? 0.16 : 0.13);
    const panel = {
      strand,
      bindings,
      across: [],
      shear: [],
      partId,
      ...(region?.partIds ? { partIds: region.partIds } : {}),
      role,
      softOverlay: true,
      confidence: role === "shawl" ? "manual-side-anchor" : "part-suggestion",
    };
    if (!surface) {
      attachSurfaceSamples(
        T,
        mesh,
        bind,
        panel,
        partId,
        new Set(selected.map((v) => v.i)),
        inv,
        region?.partIds,
      );
    }
    if (role === "hair" || role === "cape" || role === "shawl") {
      const barrierBone = bone("Spine02") ?? bone("Waist") ?? host;
      if (barrierBone) {
        const barrierPos = barrierBone.getWorldPosition(new V());
        const meanRestBack =
          strand.reduce(
            (s, ch) =>
              s +
              ch.restPts
                .slice(1)
                .reduce(
                  (a, pt) => a + pt.clone().sub(barrierPos).dot(back),
                  0,
                ) /
                Math.max(1, ch.segCount),
            0,
          ) / Math.max(1, strand.length);
        if (meanRestBack > 0.03 * span) {
          const barrierInv = barrierBone.matrixWorld.clone().invert();
          const lArm = at("L_Upperarm") ?? at("L_Clavicle");
          const rArm = at("R_Upperarm") ?? at("R_Clavicle");
          const shoulderHalfW =
            lArm && rArm
              ? Math.max(
                  0.28 * span,
                  Math.min(
                    0.65 * span,
                    Math.abs(rArm.clone().sub(lArm).dot(side)) * 0.55,
                  ),
                )
              : 0.44 * span;
          const nSeg = strand[0].segCount;
          const rearRestBack = new Float32Array(nSeg + 1);
          for (let m = 0; m <= nSeg; m++) {
            const ds = strand.map((ch) =>
              ch.restPts[m].clone().sub(barrierPos).dot(back),
            );
            rearRestBack[m] = quant(ds, 0.25);
          }
          panel.barrierBone = barrierBone;
          panel.backLocal = back
            .clone()
            .transformDirection(barrierInv)
            .normalize();
          panel.sideLocal = side
            .clone()
            .transformDirection(barrierInv)
            .normalize();
          panel.neckPlane = rearRestBack[1] ?? meanRestBack;
          panel.rearRestBack = rearRestBack;
          panel.shoulderHalfW = shoulderHalfW;
        }
      }
    }
    panel.across = strand
      .slice(0, -1)
      .map((a, k) =>
        a.restPts.map((p, m) =>
          Math.max(1e-4, p.distanceTo(strand[k + 1].restPts[m])),
        ),
      );
    panel.shear = strand
      .slice(0, -1)
      .map((a, k) =>
        a.restPts
          .slice(0, -1)
          .map((p, m) => [
            Math.max(1e-4, p.distanceTo(strand[k + 1].restPts[m + 1])),
            Math.max(
              1e-4,
              a.restPts[m + 1].distanceTo(strand[k + 1].restPts[m]),
            ),
          ]),
      );
    if (bindings.size) outputs.push(panel);
  }
  return outputs;
}

function hemArc(selected, angOf, radOf, top, bottom) {
  for (const v of selected) {
    v.a = angOf(v);
    v.r = radOf(v);
  }
  const cutoff = top - (top - bottom) * 0.42;
  const lower = selected.filter((v) => v.y <= cutoff);
  const sample = lower.length >= 40 ? lower : selected;
  const N = 72;
  const bins = new Array(N).fill(0);
  for (const v of sample) bins[Math.min(N - 1, Math.floor(v.a * N))]++;
  const floor = Math.max(1, (sample.length / N) * 0.18);
  const filled = bins.map((n) => n >= floor);
  const count = filled.filter(Boolean).length;
  if (!count) return null;
  if (count === N) return { closed: true, start: 0, arc: 1 };
  let worst = { len: 0, end: 0 };
  for (let s = 0; s < N; s++) {
    if (filled[s] || filled[(s - 1 + N) % N] === false) continue;
    let len = 0;
    while (len < N && !filled[(s + len) % N]) len++;
    if (len > worst.len) worst = { len, end: (s + len) % N };
  }
  if (worst.len <= N * 0.11) return { closed: true, start: 0, arc: 1 };
  return { closed: false, start: worst.end / N, arc: 1 - worst.len / N };
}

function hemSkirt(
  T,
  selected,
  host,
  inv,
  qInv,
  top,
  bottom,
  toWorld,
  partId,
  role,
  colCount,
  segCount,
  range,
  quant,
  arc,
  region = null,
  panelIndex = 0,
) {
  const { closed, start, arc: span } = arc;
  const cols = closed
    ? Math.min(16, Math.max(colCount, 12))
    : T.MathUtils.clamp(Math.round(Math.max(colCount, 12) * span), 3, 16);
  const angleAt = (k) => start + span * (closed ? k / cols : k / (cols - 1));
  const wrap = (d) => Math.min(Math.abs(d % 1), 1 - Math.abs(d % 1));
  const rQuant = region?.gain?.size ? 0.78 : 0.5;
  const strand = Array.from({ length: cols }, (_, k) => {
    const a = angleAt(k);
    const theta = a * Math.PI * 2;
    const near = selected.filter((v) => wrap(v.a - a) < (span / cols) * 1.6);
    const data = near.length < 10 ? selected : near;
    const points = Array.from({ length: segCount + 1 }, (_, m) => {
      const y = T.MathUtils.lerp(top, bottom, m / segCount);
      const slice = data.filter(
        (v) => Math.abs(v.y - y) < (top - bottom) / segCount,
      );
      const r = quant(
        (slice.length ? slice : data).map((v) => v.r),
        rQuant,
      );
      return toWorld(r * Math.cos(theta), y, r * Math.sin(theta));
    });
    const h = points[0];
    return {
      k: k + partId * 13 + panelIndex * 7,
      partId,
      garmentRole: role,
      restPts: points,
      p: points.map((p) => p.clone()),
      prev: points.map((p) => p.clone()),
      anchor: h.clone(),
      anchorPrev: h.clone(),
      headLocal: h.clone().applyMatrix4(inv),
      anchorBone: host,
      anchorBindQuatInv: qInv,
      segCount,
      segLengths: points
        .slice(1)
        .map((p, i) => Math.max(1e-4, p.distanceTo(points[i]))),
      isCapeBone: true,
      softOverlay: true,
    };
  });
  const bindings = new Map();
  for (const v of selected) {
    const t = T.MathUtils.clamp((top - v.y) / (top - bottom), 0, 1) * segCount;
    const m = Math.min(segCount - 1, Math.floor(t));
    const q = t - m;
    const rel = (((v.a - start) % 1) + 1) % 1;
    const u = closed
      ? (rel / span) * cols
      : T.MathUtils.clamp(rel / span, 0, 1) * (cols - 1);
    const k = closed ? Math.floor(u) % cols : Math.min(cols - 2, Math.floor(u));
    const k2 = closed ? (k + 1) % cols : k + 1;
    const f = u - Math.floor(u);
    const corners = [
      [k, m, (1 - f) * (1 - q)],
      [k, m + 1, (1 - f) * q],
      [k2, m, f * (1 - q)],
      [k2, m + 1, f * q],
    ];
    const rest = new T.Vector3();
    for (const [a, b, w] of corners)
      rest.addScaledVector(strand[a].restPts[b], w);
    const gain = region?.gain
      ? (region.gain.get(v.i) ?? 0)
      : v.gain * range(0.01, 0.28, t / segCount) * 0.72;
    if (gain > 0.001) {
      bindings.set(v.i, {
        corners,
        strand,
        rest: rest.applyMatrix4(inv),
        gain,
      });
    }
  }
  const pairs = closed ? strand.length : strand.length - 1;
  const nx = (k) => strand[(k + 1) % strand.length];
  const across = strand
    .slice(0, pairs)
    .map((a, k) =>
      a.restPts.map((p, m) => Math.max(1e-4, p.distanceTo(nx(k).restPts[m]))),
    );
  const shear = strand
    .slice(0, pairs)
    .map((a, k) =>
      a.restPts
        .slice(0, -1)
        .map((p, m) => [
          Math.max(1e-4, p.distanceTo(nx(k).restPts[m + 1])),
          Math.max(1e-4, a.restPts[m + 1].distanceTo(nx(k).restPts[m])),
        ]),
    );
  return bindings.size
    ? [
        {
          strand,
          bindings,
          across,
          shear,
          closed,
          softOverlay: true,
          hemArc: +span.toFixed(3),
          partId,
          role,
          confidence: "part-suggestion",
        },
      ]
    : [];
}

function streamRibbon(
  T,
  selected,
  host,
  inv,
  qInv,
  toWorld,
  partId,
  role,
  colCount,
  segCount,
  quant,
  region,
  panelIndex = 0,
) {
  const { origin, along, across, normal } = region.streamAxis;
  const [ox, oy, oz] = origin;
  const [ax, ay, az] = along;
  const [ux, uy, uz] = across;
  const [vx, vy, vz] = normal;
  const projected = selected.map((pt) => {
    const dx = pt.x - ox;
    const dy = pt.y - oy;
    const dz = pt.z - oz;
    return {
      ...pt,
      s: dx * ax + dy * ay + dz * az,
      u: dx * ux + dy * uy + dz * uz,
      v: dx * vx + dy * vy + dz * vz,
    };
  });
  const sMin = quant(
    projected.map((p) => p.s),
    0.02,
  );
  const sMax = quant(
    projected.map((p) => p.s),
    0.98,
  );
  const sSpan = sMax - sMin;
  if (sSpan < 0.15) return [];

  const cols = T.MathUtils.clamp(
    Math.min(4, Math.max(3, Math.round(colCount * 0.5))),
    2,
    4,
  );
  const segs = T.MathUtils.clamp(Math.max(segCount, 6), 4, 12);
  const sliceHalf = (sSpan / segs) * 0.9;
  const sliceBounds = Array.from({ length: segs + 1 }, (_, m) => {
    const sm = T.MathUtils.lerp(sMin, sMax, m / segs);
    const slice = projected.filter((p) => Math.abs(p.s - sm) <= sliceHalf);
    const data = slice.length >= 6 ? slice : projected;
    const u0 = quant(
      data.map((p) => p.u),
      0.06,
    );
    const u1 = quant(
      data.map((p) => p.u),
      0.94,
    );
    const vMid = quant(
      data.map((p) => p.v),
      0.5,
    );
    return { sm, u0, u1: Math.max(u0 + 0.02, u1), vMid };
  });

  const frameToWorld = (s, u, v) =>
    toWorld(
      ox + ax * s + ux * u + vx * v,
      oy + ay * s + uy * u + vy * v,
      oz + az * s + uz * u + vz * v,
    );

  const strand = Array.from({ length: cols }, (_, k) => {
    const frac = k / Math.max(1, cols - 1);
    const points = sliceBounds.map(({ sm, u0, u1, vMid }) =>
      frameToWorld(sm, T.MathUtils.lerp(u0, u1, frac), vMid),
    );
    const h = points[0];
    return {
      k: k + partId * 13 + panelIndex * 7,
      partId,
      garmentRole: role,
      restPts: points,
      p: points.map((p) => p.clone()),
      prev: points.map((p) => p.clone()),
      anchor: h.clone(),
      anchorPrev: h.clone(),
      headLocal: h.clone().applyMatrix4(inv),
      anchorBone: host,
      anchorBindQuatInv: qInv,
      segCount: segs,
      segLengths: points
        .slice(1)
        .map((p, i) => Math.max(1e-4, p.distanceTo(points[i]))),
      isCapeBone: true,
      softOverlay: true,
    };
  });

  const bindings = new Map();
  for (const pt of projected) {
    const t = T.MathUtils.clamp((pt.s - sMin) / sSpan, 0, 1) * segs;
    const m = Math.min(segs - 1, Math.floor(t));
    const q = t - m;
    const u0 = T.MathUtils.lerp(sliceBounds[m].u0, sliceBounds[m + 1].u0, q);
    const u1 = T.MathUtils.lerp(sliceBounds[m].u1, sliceBounds[m + 1].u1, q);
    const uNorm =
      T.MathUtils.clamp((pt.u - u0) / Math.max(1e-4, u1 - u0), 0, 1) *
      (cols - 1);
    const k = Math.min(cols - 2, Math.floor(uNorm));
    const f = uNorm - k;
    const corners = [
      [k, m, (1 - f) * (1 - q)],
      [k, m + 1, (1 - f) * q],
      [k + 1, m, f * (1 - q)],
      [k + 1, m + 1, f * q],
    ];
    const rest = new T.Vector3();
    for (const [a, b, w] of corners)
      rest.addScaledVector(strand[a].restPts[b], w);
    const gain = region?.gain ? (region.gain.get(pt.i) ?? 0) : 0;
    if (gain > 0.001) {
      bindings.set(pt.i, {
        corners,
        strand,
        rest: rest.applyMatrix4(inv),
        gain,
      });
    }
  }

  const acrossLens = strand
    .slice(0, -1)
    .map((a, k) =>
      a.restPts.map((p, m) =>
        Math.max(1e-4, p.distanceTo(strand[k + 1].restPts[m])),
      ),
    );
  const shearLens = strand
    .slice(0, -1)
    .map((a, k) =>
      a.restPts
        .slice(0, -1)
        .map((p, m) => [
          Math.max(1e-4, p.distanceTo(strand[k + 1].restPts[m + 1])),
          Math.max(1e-4, a.restPts[m + 1].distanceTo(strand[k + 1].restPts[m])),
        ]),
    );
  return bindings.size
    ? [
        {
          strand,
          bindings,
          across: acrossLens,
          shear: shearLens,
          partId,
          role,
          softOverlay: true,
          confidence: "part-suggestion",
        },
      ]
    : [];
}

function attachSurfaceSamples(
  T,
  mesh,
  bind,
  panel,
  partId,
  allowedIndices,
  inv,
  partIds = null,
) {
  const { position, partId: ids } = mesh.geometry.attributes;
  const index = mesh.geometry.index?.array;
  if (!index || !ids) return;
  const tris = [];
  const buildTris = (strict) => {
    tris.length = 0;
    for (let t = 0; t < index.length; t += 3) {
      const i0 = index[t];
      const i1 = index[t + 1];
      const i2 = index[t + 2];
      if (partIds ? !partIds.has(ids.getX(i0)) : ids.getX(i0) !== partId)
        continue;
      if (
        strict &&
        !(
          allowedIndices.has(i0) &&
          allowedIndices.has(i1) &&
          allowedIndices.has(i2)
        )
      )
        continue;
      const a = new T.Vector3()
        .fromBufferAttribute(position, i0)
        .applyMatrix4(bind);
      const b = new T.Vector3()
        .fromBufferAttribute(position, i1)
        .applyMatrix4(bind);
      const c = new T.Vector3()
        .fromBufferAttribute(position, i2)
        .applyMatrix4(bind);
      tris.push({
        ids: [i0, i1, i2],
        tri: new T.Triangle(a, b, c),
        minX: Math.min(a.x, b.x, c.x),
        maxX: Math.max(a.x, b.x, c.x),
        minY: Math.min(a.y, b.y, c.y),
        maxY: Math.max(a.y, b.y, c.y),
        minZ: Math.min(a.z, b.z, c.z),
        maxZ: Math.max(a.z, b.z, c.z),
      });
    }
  };
  buildTris(true);
  if (!tris.length) buildTris(false);
  if (!tris.length) return;
  const cand = new T.Vector3();
  const bestPt = new T.Vector3();
  const bary = new T.Vector3();
  for (const ch of panel.strand) {
    const samples = [];
    for (let j = 0; j < ch.restPts.length; j++) {
      const pt = ch.restPts[j];
      let bestD2 = Infinity;
      let best = null;
      for (let t = 0; t < tris.length; t++) {
        const tr = tris[t];
        const dx =
          pt.x < tr.minX ? tr.minX - pt.x : pt.x > tr.maxX ? pt.x - tr.maxX : 0;
        const dy =
          pt.y < tr.minY ? tr.minY - pt.y : pt.y > tr.maxY ? pt.y - tr.maxY : 0;
        const dz =
          pt.z < tr.minZ ? tr.minZ - pt.z : pt.z > tr.maxZ ? pt.z - tr.maxZ : 0;
        if (dx * dx + dy * dy + dz * dz >= bestD2) continue;
        tr.tri.closestPointToPoint(pt, cand);
        const d2 = cand.distanceToSquared(pt);
        if (d2 < bestD2) {
          bestD2 = d2;
          bestPt.copy(cand);
          best = tr;
        }
      }
      if (!best) return;
      T.Triangle.getBarycoord(bestPt, best.tri.a, best.tri.b, best.tri.c, bary);
      let w0 = Math.max(0, bary.x);
      let w1 = Math.max(0, bary.y);
      let w2 = Math.max(0, bary.z);
      const sum = w0 + w1 + w2;
      if (sum > 1e-8 && Number.isFinite(sum)) {
        w0 /= sum;
        w1 /= sum;
        w2 /= sum;
      } else {
        w0 = 1 / 3;
        w1 = 1 / 3;
        w2 = 1 / 3;
      }
      ch.restPts[j].copy(bestPt);
      ch.p[j].copy(bestPt);
      ch.prev[j].copy(bestPt);
      samples.push({
        point: bestPt.clone(),
        ids: best.ids,
        weights: [w0, w1, w2],
      });
    }
    ch.surfaceSamples = samples;
    ch.anchor.copy(ch.restPts[0]);
    ch.anchorPrev.copy(ch.restPts[0]);
    ch.headLocal.copy(ch.restPts[0]).applyMatrix4(inv);
    ch.segLengths = ch.restPts
      .slice(1)
      .map((p, i) => Math.max(1e-4, p.distanceTo(ch.restPts[i])));
  }
  const nCols = panel.strand.length;
  const closed = Boolean(panel.closed);
  const pairs = closed ? nCols : nCols - 1;
  const nx = (k) => panel.strand[(k + 1) % nCols];
  panel.across = panel.strand
    .slice(0, pairs)
    .map((a, k) =>
      a.restPts.map((p, m) => Math.max(1e-4, p.distanceTo(nx(k).restPts[m]))),
    );
  panel.shear = panel.strand
    .slice(0, pairs)
    .map((a, k) =>
      a.restPts
        .slice(0, -1)
        .map((p, m) => [
          Math.max(1e-4, p.distanceTo(nx(k).restPts[m + 1])),
          Math.max(1e-4, a.restPts[m + 1].distanceTo(nx(k).restPts[m])),
        ]),
    );
}
