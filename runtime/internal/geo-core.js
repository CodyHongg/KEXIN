// Pure-JS zero-dependency hard-surface & organic geometry kernel for procedural Three.js models.
// Factory: createGeo(THREE) -> geo API.

export function createGeo(T) {
  const EPS = 1e-6;

  function toNonIndexedPos(geometry) {
    const src = geometry.index ? geometry.toNonIndexed() : geometry;
    const pos = src.getAttribute("position");
    if (!pos || pos.count < 3)
      return { src, owned: src !== geometry, count: 0 };
    return { src, owned: src !== geometry, count: pos.count };
  }

  /**
   * Compute crisp hard/smooth normals by dihedral angle threshold (degrees).
   * Welds coincident vertices within spatial epsilon, averages face normals
   * within each smooth group (angle <= angleDeg), and splits sharp creases.
   */
  function creaseNormals(geometry, angleDeg = 38) {
    const { src, owned, count } = toNonIndexedPos(geometry);
    if (count < 3) return geometry;
    const pos = src.getAttribute("position");
    const uv = src.getAttribute("uv");
    const triCount = Math.floor(count / 3);
    const cosThresh = Math.cos(
      (Math.max(0, Math.min(180, angleDeg)) * Math.PI) / 180,
    );

    // Per-triangle face normals (unit) and weighted normals (area * normal).
    const fnx = new Float32Array(triCount);
    const fny = new Float32Array(triCount);
    const fnz = new Float32Array(triCount);
    const wnx = new Float32Array(triCount);
    const wny = new Float32Array(triCount);
    const wnz = new Float32Array(triCount);

    // Spatial hash bucket: quantized position -> list of triangle indices sharing this vertex.
    const quant = 1e4;
    const buckets = new Map();
    const vertKeys = new Array(count);

    for (let t = 0; t < triCount; t++) {
      const i0 = t * 3;
      const x0 = pos.getX(i0),
        y0 = pos.getY(i0),
        z0 = pos.getZ(i0);
      const x1 = pos.getX(i0 + 1),
        y1 = pos.getY(i0 + 1),
        z1 = pos.getZ(i0 + 1);
      const x2 = pos.getX(i0 + 2),
        y2 = pos.getY(i0 + 2),
        z2 = pos.getZ(i0 + 2);
      const e1x = x1 - x0,
        e1y = y1 - y0,
        e1z = z1 - z0;
      const e2x = x2 - x0,
        e2y = y2 - y0,
        e2z = z2 - z0;
      const nx = e1y * e2z - e1z * e2y;
      const ny = e1z * e2x - e1x * e2z;
      const nz = e1x * e2y - e1y * e2x;
      const len = Math.hypot(nx, ny, nz);
      if (len > 1e-12) {
        wnx[t] = nx;
        wny[t] = ny;
        wnz[t] = nz;
        fnx[t] = nx / len;
        fny[t] = ny / len;
        fnz[t] = nz / len;
      } else {
        fnx[t] = 0;
        fny[t] = 1;
        fnz[t] = 0;
      }
      for (let k = 0; k < 3; k++) {
        const idx = i0 + k;
        const key = `${Math.round(pos.getX(idx) * quant)},${Math.round(pos.getY(idx) * quant)},${Math.round(pos.getZ(idx) * quant)}`;
        vertKeys[idx] = key;
        let list = buckets.get(key);
        if (!list) {
          list = [];
          buckets.set(key, list);
        }
        list.push(t);
      }
    }

    const normals = new Float32Array(count * 3);
    for (let t = 0; t < triCount; t++) {
      const refX = fnx[t],
        refY = fny[t],
        refZ = fnz[t];
      for (let k = 0; k < 3; k++) {
        const idx = t * 3 + k;
        const neighbors = buckets.get(vertKeys[idx]);
        let sx = wnx[t],
          sy = wny[t],
          sz = wnz[t];
        for (let m = 0; m < neighbors.length; m++) {
          const nt = neighbors[m];
          if (nt === t) continue;
          const dot = refX * fnx[nt] + refY * fny[nt] + refZ * fnz[nt];
          if (dot >= cosThresh) {
            sx += wnx[nt];
            sy += wny[nt];
            sz += wnz[nt];
          }
        }
        const len = Math.hypot(sx, sy, sz);
        if (len > 1e-12) {
          normals[idx * 3] = sx / len;
          normals[idx * 3 + 1] = sy / len;
          normals[idx * 3 + 2] = sz / len;
        } else {
          normals[idx * 3] = refX;
          normals[idx * 3 + 1] = refY;
          normals[idx * 3 + 2] = refZ;
        }
      }
    }

    const out = new T.BufferGeometry();
    out.setAttribute(
      "position",
      new T.Float32BufferAttribute(new Float32Array(pos.array), 3),
    );
    out.setAttribute("normal", new T.Float32BufferAttribute(normals, 3));
    if (uv) {
      out.setAttribute(
        "uv",
        new T.Float32BufferAttribute(new Float32Array(uv.array), 2),
      );
    } else {
      assignBoxUVs(out);
    }
    if (owned) src.dispose();
    return out;
  }

  function assignBoxUVs(geometry) {
    const pos = geometry.getAttribute("position");
    const norm = geometry.getAttribute("normal");
    if (!pos) return;
    const uvs = new Float32Array(pos.count * 2);
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i),
        y = pos.getY(i),
        z = pos.getZ(i);
      const nx = norm ? Math.abs(norm.getX(i)) : 0;
      const ny = norm ? Math.abs(norm.getY(i)) : 1;
      const nz = norm ? Math.abs(norm.getZ(i)) : 0;
      if (ny >= nx && ny >= nz) {
        uvs[i * 2] = x;
        uvs[i * 2 + 1] = z;
      } else if (nx >= ny && nx >= nz) {
        uvs[i * 2] = z;
        uvs[i * 2 + 1] = y;
      } else {
        uvs[i * 2] = x;
        uvs[i * 2 + 1] = y;
      }
    }
    geometry.setAttribute("uv", new T.Float32BufferAttribute(uvs, 2));
  }

  /**
   * Drop-in beveled/rounded box centered at (0, 0, 0).
   * segs = 1 produces crisp 45-degree armor chamfers; segs = 3 produces smooth fillets.
   */
  function bevelBox(w, h, d, r, segs = 1) {
    const bw = Math.max(EPS, Number(w) || 1);
    const bh = Math.max(EPS, Number(h) || 1);
    const bd = Math.max(EPS, Number(d) || 1);
    const minSide = Math.min(bw, bh, bd);
    const radius = Math.min(
      minSide * 0.49,
      Math.max(0, r === undefined ? minSide * 0.08 : Number(r) || 0),
    );
    const segments = Math.max(1, Math.min(8, Math.round(segs)));
    if (radius <= 1e-5) {
      return new T.BoxGeometry(bw, bh, bd);
    }
    // RoundedBoxGeometry algorithm: subdivide unit cube and push corners onto radius sphere.
    const faceSegs = segments * 2 + 1;
    const g = new T.BoxGeometry(1, 1, 1, faceSegs, faceSegs, faceSegs);
    const nonIdx = g.toNonIndexed();
    g.dispose();
    const pos = nonIdx.getAttribute("position");
    const norm = nonIdx.getAttribute("normal");
    const hx = bw * 0.5 - radius;
    const hy = bh * 0.5 - radius;
    const hz = bd * 0.5 - radius;

    const p = new T.Vector3();
    const n = new T.Vector3();
    const innerHalf = 0.5 / faceSegs;
    const scaleInner = 1 / innerHalf;
    for (let i = 0; i < pos.count; i++) {
      p.fromBufferAttribute(pos, i);
      const cx = Math.max(-innerHalf, Math.min(innerHalf, p.x));
      const cy = Math.max(-innerHalf, Math.min(innerHalf, p.y));
      const cz = Math.max(-innerHalf, Math.min(innerHalf, p.z));
      n.set(p.x - cx, p.y - cy, p.z - cz);
      const nlen = n.length();
      if (nlen > 1e-8) {
        n.divideScalar(nlen);
      } else {
        n.fromBufferAttribute(norm, i).normalize();
      }
      const ix = cx * scaleInner * hx;
      const iy = cy * scaleInner * hy;
      const iz = cz * scaleInner * hz;
      pos.setXYZ(i, ix + n.x * radius, iy + n.y * radius, iz + n.z * radius);
      norm.setXYZ(i, n.x, n.y, n.z);
    }
    pos.needsUpdate = true;
    norm.needsUpdate = true;
    assignBoxUVs(nonIdx);
    // For segs===1 (crisp chamfer), crease normals give sharp bevel highlight facets.
    if (segments === 1) {
      const creased = creaseNormals(nonIdx, 28);
      nonIdx.dispose();
      return creased;
    }
    return nonIdx;
  }

  /**
   * Extrude a 2D silhouette (Array<[x, y]> or THREE.Shape) with auto-clamped bevels,
   * centered along the extrude axis so total thickness equals `depth`.
   * opts.axis: 'z' (default, profile in XY), 'x' (profile in ZY, great for car side silhouettes!),
   *            'y' (profile in XZ, great for floorplans/plates).
   */
  function bevelExtrude(points, depth, opts = {}) {
    const totalDepth = Math.max(EPS, Number(depth) || 0.2);
    const bevelSize = Math.min(
      totalDepth * 0.45,
      Math.max(0, opts.bevelSize ?? Math.min(totalDepth * 0.14, 0.03)),
    );
    const bevelThickness = Math.min(
      totalDepth * 0.45,
      Math.max(0, opts.bevelThickness ?? bevelSize),
    );
    const coreDepth = Math.max(1e-4, totalDepth - bevelThickness * 2);
    const bevelSegments = Math.max(
      1,
      Math.min(6, Math.round(opts.bevelSegments ?? 2)),
    );
    const curveSegments = Math.max(
      4,
      Math.min(32, Math.round(opts.curveSegments ?? 12)),
    );

    let shape;
    if (points instanceof T.Shape) {
      shape = points;
    } else if (Array.isArray(points) && points.length >= 3) {
      shape = new T.Shape();
      const pts = points.map((pt) =>
        Array.isArray(pt) ? [pt[0], pt[1]] : [pt.x, pt.y],
      );
      const cornerRadius = Math.max(0, Number(opts.cornerRadius) || 0);
      if (cornerRadius > 1e-5) {
        const n = pts.length;
        for (let i = 0; i < n; i++) {
          const prev = pts[(i - 1 + n) % n];
          const cur = pts[i];
          const next = pts[(i + 1) % n];
          const d1x = prev[0] - cur[0],
            d1y = prev[1] - cur[1];
          const d2x = next[0] - cur[0],
            d2y = next[1] - cur[1];
          const l1 = Math.hypot(d1x, d1y),
            l2 = Math.hypot(d2x, d2y);
          const r = Math.min(cornerRadius, l1 * 0.4, l2 * 0.4);
          const p1x = cur[0] + (d1x / (l1 || 1)) * r;
          const p1y = cur[1] + (d1y / (l1 || 1)) * r;
          const p2x = cur[0] + (d2x / (l2 || 1)) * r;
          const p2y = cur[1] + (d2y / (l2 || 1)) * r;
          if (i === 0) shape.moveTo(p1x, p1y);
          else shape.lineTo(p1x, p1y);
          shape.quadraticCurveTo(cur[0], cur[1], p2x, p2y);
        }
        shape.closePath();
      } else {
        shape.moveTo(pts[0][0], pts[0][1]);
        for (let i = 1; i < pts.length; i++) shape.lineTo(pts[i][0], pts[i][1]);
        shape.closePath();
      }
    } else {
      throw new Error(
        "geo.bevelExtrude requires at least 3 2D points or a THREE.Shape",
      );
    }

    const g = new T.ExtrudeGeometry(shape, {
      depth: coreDepth,
      bevelEnabled: bevelSize > 1e-5 && bevelThickness > 1e-5,
      bevelSize,
      bevelThickness,
      bevelSegments,
      curveSegments,
      steps: Math.max(1, Math.round(opts.steps ?? 1)),
    });
    g.translate(0, 0, -coreDepth * 0.5);

    const axis = opts.axis ?? "z";
    if (axis === "x") {
      // Input (u, v) -> (z, y), extruded across X (rotateY(-pi/2) maps +x -> +z, +z -> -x).
      g.rotateY(-Math.PI * 0.5);
    } else if (axis === "y") {
      // Input (u, v) -> (x, -z), extruded along Y.
      g.rotateX(-Math.PI * 0.5);
    }
    assignBoxUVs(g);
    const out = creaseNormals(g, opts.creaseAngle ?? 36);
    g.dispose();
    return out;
  }

  function dist3(a, b) {
    return Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
  }

  function lerp3(a, b, t) {
    return [
      a[0] + (b[0] - a[0]) * t,
      a[1] + (b[1] - a[1]) * t,
      a[2] + (b[2] - a[2]) * t,
    ];
  }

  /**
   * Centripetal Catmull-Rom (alpha = 0.5, Barry-Goldman formulation).
   * Eliminates cusps and overshoot when control points have uneven spacing.
   */
  function catmullRomPoint(p0, p1, p2, p3, u) {
    const d01 = Math.sqrt(Math.max(1e-6, dist3(p0, p1)));
    const d12 = Math.sqrt(Math.max(1e-6, dist3(p1, p2)));
    const d23 = Math.sqrt(Math.max(1e-6, dist3(p2, p3)));
    const t0 = 0;
    const t1 = t0 + d01;
    const t2 = t1 + d12;
    const t3 = t2 + d23;
    const t = t1 + u * (t2 - t1);
    const ratio = (num, den) => (Math.abs(den) < 1e-9 ? 0 : num / den);
    const A1 = lerp3(p0, p1, ratio(t - t0, t1 - t0));
    const A2 = lerp3(p1, p2, ratio(t - t1, t2 - t1));
    const A3 = lerp3(p2, p3, ratio(t - t2, t3 - t2));
    const B1 = lerp3(A1, A2, ratio(t - t0, t2 - t0));
    const B2 = lerp3(A2, A3, ratio(t - t1, t3 - t1));
    return lerp3(B1, B2, ratio(t - t1, t2 - t1));
  }

  function resampleRing(ring, closed, stepsU, sharpCos) {
    if (stepsU <= 1 || ring.length < 3)
      return ring.map((p) => [p[0], p[1], p[2]]);
    const n = ring.length;
    // Detect sharp corners on the cross-section ring so armor chines stay crisp.
    const isSharp = new Array(n).fill(false);
    for (let i = 0; i < n; i++) {
      if (!closed && (i === 0 || i === n - 1)) {
        isSharp[i] = true;
        continue;
      }
      const prev = ring[(i - 1 + n) % n];
      const cur = ring[i];
      const next = ring[(i + 1) % n];
      const ax = cur[0] - prev[0],
        ay = cur[1] - prev[1],
        az = cur[2] - prev[2];
      const bx = next[0] - cur[0],
        by = next[1] - cur[1],
        bz = next[2] - cur[2];
      const la = Math.hypot(ax, ay, az),
        lb = Math.hypot(bx, by, bz);
      if (la > 1e-8 && lb > 1e-8) {
        const dot = (ax * bx + ay * by + az * bz) / (la * lb);
        if (dot < sharpCos) isSharp[i] = true;
      }
    }
    const out = [];
    const segCount = closed ? n : n - 1;
    for (let i = 0; i < segCount; i++) {
      const i1 = i;
      const i2 = (i + 1) % n;
      const p1 = ring[i1];
      const p2 = ring[i2];
      // If either endpoint is a sharp armor corner, reflect tangent so the curve stays crisp!
      const p0 = isSharp[i1]
        ? [2 * p1[0] - p2[0], 2 * p1[1] - p2[1], 2 * p1[2] - p2[2]]
        : ring[(i1 - 1 + n) % n];
      const p3 = isSharp[i2]
        ? [2 * p2[0] - p1[0], 2 * p2[1] - p1[1], 2 * p2[2] - p1[2]]
        : ring[(i2 + 1) % n];
      for (let s = 0; s < stepsU; s++) {
        out.push(catmullRomPoint(p0, p1, p2, p3, s / stepsU));
      }
    }
    if (!closed) out.push([...ring[n - 1]]);
    return out;
  }

  /**
   * Multi-section Catmull-Rom loft with automatic sharp-chine preservation,
   * outward winding verification, end caps, continuous arc-length UVs, and crease normals.
   *
   * sections: Array of cross-section rings, each an Array<[x, y, z]> (all rings same point count).
   */
  function loft(sections, opts = {}) {
    if (!Array.isArray(sections) || sections.length < 2) {
      throw new Error("geo.loft requires at least 2 cross-section rings");
    }
    const rawRings = sections.map((ring) =>
      ring.map((pt) =>
        Array.isArray(pt)
          ? [Number(pt[0]), Number(pt[1]), Number(pt[2])]
          : [pt.x, pt.y, pt.z],
      ),
    );
    const ringLen = rawRings[0].length;
    if (ringLen < 2 || rawRings.some((r) => r.length !== ringLen)) {
      throw new Error(
        "geo.loft: all cross-section rings must have the same length (>= 2)",
      );
    }
    const closed = opts.closed ?? ringLen >= 3;
    const stepsV = Math.max(1, Math.min(12, Math.round(opts.stepsV ?? 3)));
    const stepsU = Math.max(1, Math.min(8, Math.round(opts.stepsU ?? 1)));
    const sharpDeg = opts.sharpAngle ?? 50;
    const sharpCos = Math.cos((sharpDeg * Math.PI) / 180);
    const capStart = opts.capStart ?? closed;
    const capEnd = opts.capEnd ?? closed;

    // 1. Subdivide along V (between sections) with corner-aware centripetal Catmull-Rom.
    const vRings = [];
    const secCount = rawRings.length;
    const sharpCosV = Math.cos(
      ((opts.sharpAngleV ?? sharpDeg) * Math.PI) / 180,
    );
    // Detect sharp longitudinal kinks per ring-vertex (e.g., hood -> windshield transition).
    const isSharpV = Array.from({ length: secCount }, (_, s) =>
      Array.from({ length: ringLen }, (__, k) => {
        if (s === 0 || s === secCount - 1) return true;
        const prev = rawRings[s - 1][k],
          cur = rawRings[s][k],
          next = rawRings[s + 1][k];
        const ax = cur[0] - prev[0],
          ay = cur[1] - prev[1],
          az = cur[2] - prev[2];
        const bx = next[0] - cur[0],
          by = next[1] - cur[1],
          bz = next[2] - cur[2];
        const la = Math.hypot(ax, ay, az),
          lb = Math.hypot(bx, by, bz);
        if (la < 1e-8 || lb < 1e-8) return true;
        return (ax * bx + ay * by + az * bz) / (la * lb) < sharpCosV;
      }),
    );
    for (let s = 0; s < secCount - 1; s++) {
      const r1 = rawRings[s];
      const r2 = rawRings[s + 1];
      for (let step = 0; step < stepsV; step++) {
        const t = step / stepsV;
        const ring = new Array(ringLen);
        for (let k = 0; k < ringLen; k++) {
          const p1 = r1[k],
            p2 = r2[k];
          if (isSharpV[s][k] && isSharpV[s + 1][k]) {
            ring[k] = lerp3(p1, p2, t);
          } else {
            const p0 = isSharpV[s][k]
              ? [2 * p1[0] - p2[0], 2 * p1[1] - p2[1], 2 * p1[2] - p2[2]]
              : rawRings[s - 1][k];
            const p3 = isSharpV[s + 1][k]
              ? [2 * p2[0] - p1[0], 2 * p2[1] - p1[1], 2 * p2[2] - p1[2]]
              : rawRings[s + 2][k];
            ring[k] = catmullRomPoint(p0, p1, p2, p3, t);
          }
        }
        vRings.push(ring);
      }
    }
    vRings.push(rawRings[secCount - 1].map((p) => [...p]));

    // 2. Resample along U (around each ring) while preserving sharp corners.
    const rings = vRings.map((r) => resampleRing(r, closed, stepsU, sharpCos));
    const numV = rings.length;
    const numU = rings[0].length;

    // 3. Compute arc-length V coordinates and per-ring U coordinates.
    const centroids = rings.map((r) => {
      let cx = 0,
        cy = 0,
        cz = 0;
      for (const p of r) {
        cx += p[0];
        cy += p[1];
        cz += p[2];
      }
      return [cx / r.length, cy / r.length, cz / r.length];
    });
    const vDist = [0];
    for (let i = 1; i < numV; i++) {
      const a = centroids[i - 1],
        b = centroids[i];
      vDist.push(
        vDist[i - 1] + Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]),
      );
    }
    const vTotal = Math.max(1e-6, vDist[numV - 1]);

    // Determine whether side quads face outward (relative to ring centroids).
    let outwardScore = 0;
    const uSegs = closed ? numU : numU - 1;
    for (let i = 0; i < numV - 1; i++) {
      const c = centroids[i];
      for (let j = 0; j < uSegs; j++) {
        const jNext = (j + 1) % numU;
        const a = rings[i][j],
          b = rings[i][jNext],
          d = rings[i + 1][j];
        const e1x = b[0] - a[0],
          e1y = b[1] - a[1],
          e1z = b[2] - a[2];
        const e2x = d[0] - a[0],
          e2y = d[1] - a[1],
          e2z = d[2] - a[2];
        const nx = e1y * e2z - e1z * e2y;
        const ny = e1z * e2x - e1x * e2z;
        const nz = e1x * e2y - e1y * e2x;
        const mx = (a[0] + b[0] + d[0]) / 3 - c[0];
        const my = (a[1] + b[1] + d[1]) / 3 - c[1];
        const mz = (a[2] + b[2] + d[2]) / 3 - c[2];
        outwardScore += nx * mx + ny * my + nz * mz;
      }
    }
    const flip = (opts.autoOutward ?? true) && outwardScore < 0;

    const positions = [];
    const uvs = [];
    const pushTri = (a, b, c, ua, va, ub, vb, uc, vc) => {
      if (flip) {
        positions.push(a[0], a[1], a[2], c[0], c[1], c[2], b[0], b[1], b[2]);
        uvs.push(ua, va, uc, vc, ub, vb);
      } else {
        positions.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
        uvs.push(ua, va, ub, vb, uc, vc);
      }
    };

    for (let i = 0; i < numV - 1; i++) {
      const v0 = vDist[i] / vTotal;
      const v1 = vDist[i + 1] / vTotal;
      for (let j = 0; j < uSegs; j++) {
        const jNext = (j + 1) % numU;
        const u0 = j / uSegs;
        const u1 = (j + 1) / uSegs;
        const p00 = rings[i][j];
        const p10 = rings[i][jNext];
        const p11 = rings[i + 1][jNext];
        const p01 = rings[i + 1][j];
        pushTri(p00, p10, p11, u0, v0, u1, v0, u1, v1);
        pushTri(p00, p11, p01, u0, v0, u1, v1, u0, v1);
      }
    }

    // End caps: project onto ring's Newell best-fit plane and triangulate with Earcut
    // (`ShapeUtils.triangulateShape`), preventing self-overlapping fans on concave rings.
    const addCap = (ring, center, neighborCenter) => {
      const pts = [];
      for (const p of ring) {
        if (pts.length === 0 || dist3(pts[pts.length - 1], p) > 1e-6)
          pts.push(p);
      }
      if (pts.length > 1 && dist3(pts[0], pts[pts.length - 1]) < 1e-6)
        pts.pop();
      if (pts.length < 3) return;
      let nx = 0,
        ny = 0,
        nz = 0;
      for (let i = 0; i < pts.length; i++) {
        const a = pts[i],
          b = pts[(i + 1) % pts.length];
        nx += (a[1] - b[1]) * (a[2] + b[2]);
        ny += (a[2] - b[2]) * (a[0] + b[0]);
        nz += (a[0] - b[0]) * (a[1] + b[1]);
      }
      const nLen = Math.hypot(nx, ny, nz);
      if (nLen < 1e-9) return;
      nx /= nLen;
      ny /= nLen;
      nz /= nLen;
      // Orient plane normal outward away from the adjacent ring centroid.
      const outX = center[0] - neighborCenter[0];
      const outY = center[1] - neighborCenter[1];
      const outZ = center[2] - neighborCenter[2];
      if (nx * outX + ny * outY + nz * outZ < 0) {
        nx = -nx;
        ny = -ny;
        nz = -nz;
      }
      const rx = Math.abs(nx) < 0.8 ? 1 : 0;
      const ry = Math.abs(nx) < 0.8 ? 0 : 1;
      const rz = 0;
      let ux = ry * nz - rz * ny;
      let uy = rz * nx - rx * nz;
      let uz = rx * ny - ry * nx;
      const uLen = Math.hypot(ux, uy, uz) || 1;
      ux /= uLen;
      uy /= uLen;
      uz /= uLen;
      const vx = ny * uz - nz * uy;
      const vy = nz * ux - nx * uz;
      const vz = nx * uy - ny * ux;

      const contour = pts.map((p) => {
        const dx = p[0] - center[0],
          dy = p[1] - center[1],
          dz = p[2] - center[2];
        return new T.Vector2(
          dx * ux + dy * uy + dz * uz,
          dx * vx + dy * vy + dz * vz,
        );
      });
      // Detect self-intersecting rings (common when parameterized loft formulas pinch at a tapered nose/tail).
      // Simple rings use exact Earcut; self-intersecting rings fall back to their 2D convex hull
      // so end caps stay watertight with zero self-overlapping triangles.
      const segCross = (a, b, c, d) => {
        const ccw = (p, q, r) =>
          (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
        const d1 = ccw(a, b, c),
          d2 = ccw(a, b, d),
          d3 = ccw(c, d, a),
          d4 = ccw(c, d, b);
        return (
          ((d1 > 1e-8 && d2 < -1e-8) || (d1 < -1e-8 && d2 > 1e-8)) &&
          ((d3 > 1e-8 && d4 < -1e-8) || (d3 < -1e-8 && d4 > 1e-8))
        );
      };
      let selfIntersects = false;
      for (let i = 0; i < contour.length && !selfIntersects; i++) {
        const a = contour[i],
          b = contour[(i + 1) % contour.length];
        for (let j = i + 2; j < contour.length; j++) {
          if (i === 0 && j === contour.length - 1) continue;
          if (segCross(a, b, contour[j], contour[(j + 1) % contour.length])) {
            selfIntersects = true;
            break;
          }
        }
      }
      let capPts = pts;
      let cap2D = contour;
      if (selfIntersects) {
        // Andrew's monotone chain 2D convex hull, preserving original 3D coordinates.
        const indexed = contour.map((v, i) => ({
          x: v.x,
          y: v.y,
          v,
          p: pts[i],
        }));
        indexed.sort((a, b) => (a.x !== b.x ? a.x - b.x : a.y - b.y));
        const cross2 = (o, a, b) =>
          (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
        const lower = [];
        for (const item of indexed) {
          while (
            lower.length >= 2 &&
            cross2(lower[lower.length - 2], lower[lower.length - 1], item) <=
              1e-9
          )
            lower.pop();
          lower.push(item);
        }
        const upper = [];
        for (let i = indexed.length - 1; i >= 0; i--) {
          const item = indexed[i];
          while (
            upper.length >= 2 &&
            cross2(upper[upper.length - 2], upper[upper.length - 1], item) <=
              1e-9
          )
            upper.pop();
          upper.push(item);
        }
        lower.pop();
        upper.pop();
        const hull = lower.concat(upper);
        if (hull.length < 3) return;
        capPts = hull.map((h) => h.p);
        cap2D = hull.map((h) => h.v);
      }
      // Ensure CCW winding in (U, V) so triangulated triangles face +N (outward).
      const area2D = T.ShapeUtils.area(cap2D);
      const orderedPts = area2D < 0 ? [...capPts].reverse() : capPts;
      const ordered2D = area2D < 0 ? [...cap2D].reverse() : cap2D;
      const faces = T.ShapeUtils.triangulateShape(ordered2D, []);
      for (const [ia, ib, ic] of faces) {
        const a = orderedPts[ia],
          b = orderedPts[ib],
          c = orderedPts[ic];
        const e1x = b[0] - a[0],
          e1y = b[1] - a[1],
          e1z = b[2] - a[2];
        const e2x = c[0] - a[0],
          e2y = c[1] - a[1],
          e2z = c[2] - a[2];
        const cnx = e1y * e2z - e1z * e2y;
        const cny = e1z * e2x - e1x * e2z;
        const cnz = e1x * e2y - e1y * e2x;
        const ua = ordered2D[ia],
          ub = ordered2D[ib],
          uc = ordered2D[ic];
        if (cnx * nx + cny * ny + cnz * nz >= 0) {
          positions.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
          uvs.push(ua.x, ua.y, ub.x, ub.y, uc.x, uc.y);
        } else {
          positions.push(a[0], a[1], a[2], c[0], c[1], c[2], b[0], b[1], b[2]);
          uvs.push(ua.x, ua.y, uc.x, uc.y, ub.x, ub.y);
        }
      }
    };
    if (closed && capStart) addCap(rings[0], centroids[0], centroids[1]);
    if (closed && capEnd)
      addCap(rings[numV - 1], centroids[numV - 1], centroids[numV - 2]);

    const raw = new T.BufferGeometry();
    raw.setAttribute("position", new T.Float32BufferAttribute(positions, 3));
    raw.setAttribute("uv", new T.Float32BufferAttribute(uvs, 2));
    const out = creaseNormals(raw, opts.creaseAngle ?? 38);
    raw.dispose();
    return out;
  }

  /**
   * Sweep a 2D cross-section profile along a 3D path using Parallel Transport Frames
   * (twist-free on planar curves) with corner-aware centripetal splines so sharp frame
   * corners stay laser-straight instead of overshooting into wavy arcs.
   */
  function sweep(profile, path, opts = {}) {
    if (!Array.isArray(profile) || profile.length < 2) {
      throw new Error("geo.sweep requires a 2D profile of >= 2 points");
    }
    if (!Array.isArray(path) || path.length < 2) {
      throw new Error("geo.sweep requires a 3D path of >= 2 points");
    }
    const prof2D = profile.map((p) =>
      Array.isArray(p) ? [Number(p[0]), Number(p[1])] : [p.x, p.y],
    );
    const profRadius = Math.max(
      1e-4,
      ...prof2D.map(([x, y]) => Math.hypot(x, y)),
    );

    // Deduplicate consecutive identical points; auto-detect repeated closing vertex.
    const rawPts = [];
    for (const p of path) {
      const pt = Array.isArray(p)
        ? [Number(p[0]), Number(p[1]), Number(p[2])]
        : [p.x, p.y, p.z];
      if (rawPts.length === 0 || dist3(rawPts[rawPts.length - 1], pt) > 1e-6) {
        rawPts.push(pt);
      }
    }
    let closedPath = Boolean(opts.closedPath);
    if (
      rawPts.length >= 4 &&
      dist3(rawPts[0], rawPts[rawPts.length - 1]) < 1e-5
    ) {
      closedPath = true;
      rawPts.pop();
    }
    if (rawPts.length < 2) {
      throw new Error("geo.sweep requires at least 2 distinct path points");
    }

    const sharpCos = Math.cos(((opts.sharpAngle ?? 42) * Math.PI) / 180);
    const nRaw = rawPts.length;
    const isSharp = new Array(nRaw).fill(false);
    for (let i = 0; i < nRaw; i++) {
      if (!closedPath && (i === 0 || i === nRaw - 1)) {
        isSharp[i] = true;
        continue;
      }
      const prev = rawPts[(i - 1 + nRaw) % nRaw];
      const cur = rawPts[i];
      const next = rawPts[(i + 1) % nRaw];
      const ax = cur[0] - prev[0],
        ay = cur[1] - prev[1],
        az = cur[2] - prev[2];
      const bx = next[0] - cur[0],
        by = next[1] - cur[1],
        bz = next[2] - cur[2];
      const la = Math.hypot(ax, ay, az),
        lb = Math.hypot(bx, by, bz);
      if (la < 1e-8 || lb < 1e-8) {
        isSharp[i] = true;
      } else if ((ax * bx + ay * by + az * bz) / (la * lb) < sharpCos) {
        isSharp[i] = true;
      }
    }

    // Build sampled spine: straight segments + tiny quadratic fillet at sharp corners;
    // centripetal Catmull-Rom along smooth runs.
    const totalSteps = Math.max(2, Math.min(96, Math.round(opts.steps ?? 20)));
    const segCount = closedPath ? nRaw : nRaw - 1;
    const stepsPerSeg = Math.max(1, Math.round(totalSteps / segCount));
    const sampled = [];
    const pushPt = (pt) => {
      if (
        sampled.length === 0 ||
        dist3(sampled[sampled.length - 1], pt) > 1e-6
      ) {
        sampled.push(pt);
      }
    };

    const filletOf = (i) => {
      if (!isSharp[i] || (!closedPath && (i === 0 || i === nRaw - 1))) return 0;
      const prev = rawPts[(i - 1 + nRaw) % nRaw];
      const cur = rawPts[i];
      const next = rawPts[(i + 1) % nRaw];
      const l1 = dist3(prev, cur),
        l2 = dist3(cur, next);
      return Math.min(profRadius * 1.15, l1 * 0.22, l2 * 0.22);
    };

    for (let i = 0; i < segCount; i++) {
      const i1 = i;
      const i2 = (i + 1) % nRaw;
      const p1 = rawPts[i1];
      const p2 = rawPts[i2];
      const len = Math.max(1e-6, dist3(p1, p2));
      const f1 = filletOf(i1);
      const f2 = filletOf(i2);
      const startPt = f1 > 1e-6 ? lerp3(p1, p2, f1 / len) : p1;
      const endPt = f2 > 1e-6 ? lerp3(p1, p2, 1 - f2 / len) : p2;

      if (isSharp[i1] && isSharp[i2]) {
        // Laser-straight segment between two sharp corners (zero S-curve wobble).
        pushPt(startPt);
        pushPt(endPt);
      } else {
        const p0 = isSharp[i1]
          ? [
              2 * startPt[0] - endPt[0],
              2 * startPt[1] - endPt[1],
              2 * startPt[2] - endPt[2],
            ]
          : rawPts[(i1 - 1 + nRaw) % nRaw];
        const p3 = isSharp[i2]
          ? [
              2 * endPt[0] - startPt[0],
              2 * endPt[1] - startPt[1],
              2 * endPt[2] - startPt[2],
            ]
          : rawPts[(i2 + 1) % nRaw];
        const sub = Math.max(2, stepsPerSeg);
        for (let s = 0; s <= sub; s++) {
          pushPt(catmullRomPoint(p0, startPt, endPt, p3, s / sub));
        }
      }

      // Add tight 2-step quadratic corner turn at sharp vertex i2 (prevents parallel-transport pinch).
      if (f2 > 1e-6) {
        const pNext = rawPts[(i2 + 1) % nRaw];
        const lNext = Math.max(1e-6, dist3(p2, pNext));
        const afterPt = lerp3(p2, pNext, f2 / lNext);
        const mid = [
          0.25 * endPt[0] + 0.5 * p2[0] + 0.25 * afterPt[0],
          0.25 * endPt[1] + 0.5 * p2[1] + 0.25 * afterPt[1],
          0.25 * endPt[2] + 0.5 * p2[2] + 0.25 * afterPt[2],
        ];
        pushPt(mid);
        pushPt(afterPt);
      }
    }
    if (closedPath) {
      sampled.push([...sampled[0]]);
    }

    const pts = sampled.map((p) => new T.Vector3(p[0], p[1], p[2]));
    const count = pts.length;
    const tangents = [];
    for (let i = 0; i < count; i++) {
      let t;
      if (i === 0) {
        t = closedPath
          ? new T.Vector3().subVectors(pts[1], pts[count - 2])
          : new T.Vector3().subVectors(pts[1], pts[0]);
      } else if (i === count - 1) {
        t = closedPath
          ? tangents[0].clone()
          : new T.Vector3().subVectors(pts[count - 1], pts[count - 2]);
      } else {
        const dPrev = new T.Vector3()
          .subVectors(pts[i], pts[i - 1])
          .normalize();
        const dNext = new T.Vector3()
          .subVectors(pts[i + 1], pts[i])
          .normalize();
        t = dPrev.add(dNext);
        if (t.lengthSq() < 1e-8) t = dNext;
      }
      tangents.push(t.normalize());
    }

    // Parallel transport frame initialization.
    const normals = [];
    const binormals = [];
    const t0 = tangents[0];
    const upHint =
      Math.abs(t0.y) < 0.92 ? new T.Vector3(0, 1, 0) : new T.Vector3(1, 0, 0);
    const b0 = new T.Vector3().crossVectors(t0, upHint).normalize();
    const n0 = new T.Vector3().crossVectors(b0, t0).normalize();
    normals.push(n0);
    binormals.push(b0);

    const rotAxis = new T.Vector3();
    const quat = new T.Quaternion();
    for (let i = 1; i < count; i++) {
      const prevT = tangents[i - 1];
      const curT = tangents[i];
      const prevN = normals[i - 1].clone();
      rotAxis.crossVectors(prevT, curT);
      const axisLen = rotAxis.length();
      if (axisLen > 1e-6) {
        rotAxis.divideScalar(axisLen);
        const angle = Math.acos(Math.max(-1, Math.min(1, prevT.dot(curT))));
        quat.setFromAxisAngle(rotAxis, angle);
        prevN.applyQuaternion(quat);
      }
      prevN.addScaledVector(curT, -prevN.dot(curT)).normalize();
      const curB = new T.Vector3().crossVectors(curT, prevN).normalize();
      normals.push(prevN);
      binormals.push(curB);
    }

    const scaleFn =
      typeof opts.scale === "function"
        ? opts.scale
        : Array.isArray(opts.scale) && opts.scale.length === 2
          ? (t) => opts.scale[0] + (opts.scale[1] - opts.scale[0]) * t
          : () => 1;

    const sections = [];
    for (let i = 0; i < count; i++) {
      const t = i / Math.max(1, count - 1);
      const sv = scaleFn(t);
      const sx = Array.isArray(sv) ? Number(sv[0]) || 1 : Number(sv) || 1;
      const sy = Array.isArray(sv) ? Number(sv[1]) || sx : sx;
      const center = pts[i];
      const B = binormals[i];
      const N = normals[i];
      const ring = prof2D.map(([px, py]) => [
        center.x + B.x * px * sx + N.x * py * sy,
        center.y + B.y * px * sx + N.y * py * sy,
        center.z + B.z * px * sx + N.z * py * sy,
      ]);
      sections.push(ring);
    }

    return loft(sections, {
      closed: opts.closedProfile ?? prof2D.length >= 3,
      stepsV: 1,
      stepsU: 1,
      capStart: closedPath ? false : (opts.capStart ?? true),
      capEnd: closedPath ? false : (opts.capEnd ?? true),
      creaseAngle: opts.creaseAngle ?? 40,
    });
  }

  /**
   * Merge an array of BufferGeometries safely into a single BufferGeometry (reduces draw calls).
   */
  function merge(geometries) {
    const list = (geometries ?? []).filter(Boolean);
    if (list.length === 0) return new T.BufferGeometry();
    const parts = [];
    let totalVerts = 0;
    for (const g of list) {
      const src = g.index ? g.toNonIndexed() : g;
      const pos = src.getAttribute("position");
      if (!pos || pos.count === 0) {
        if (src !== g) src.dispose();
        continue;
      }
      if (!src.getAttribute("normal")) src.computeVertexNormals();
      if (!src.getAttribute("uv")) assignBoxUVs(src);
      parts.push({ src, owned: src !== g, count: pos.count });
      totalVerts += pos.count;
    }
    const anyColor = parts.some(({ src }) =>
      Boolean(src.getAttribute("color")),
    );
    const positions = new Float32Array(totalVerts * 3);
    const normals = new Float32Array(totalVerts * 3);
    const uvs = new Float32Array(totalVerts * 2);
    const colors = anyColor ? new Float32Array(totalVerts * 3) : null;
    let offset = 0;
    for (const { src, owned, count } of parts) {
      const p = src.getAttribute("position");
      const n = src.getAttribute("normal");
      const u = src.getAttribute("uv");
      const c = anyColor ? src.getAttribute("color") : null;
      for (let i = 0; i < count; i++) {
        const o3 = (offset + i) * 3;
        const o2 = (offset + i) * 2;
        positions[o3] = p.getX(i);
        positions[o3 + 1] = p.getY(i);
        positions[o3 + 2] = p.getZ(i);
        normals[o3] = n.getX(i);
        normals[o3 + 1] = n.getY(i);
        normals[o3 + 2] = n.getZ(i);
        uvs[o2] = u.getX(i);
        uvs[o2 + 1] = u.getY(i);
        if (colors) {
          colors[o3] = c ? c.getX(i) : 1;
          colors[o3 + 1] = c ? c.getY(i) : 1;
          colors[o3 + 2] = c ? c.getZ(i) : 1;
        }
      }
      offset += count;
      if (owned) src.dispose();
    }
    const merged = new T.BufferGeometry();
    merged.setAttribute("position", new T.Float32BufferAttribute(positions, 3));
    merged.setAttribute("normal", new T.Float32BufferAttribute(normals, 3));
    merged.setAttribute("uv", new T.Float32BufferAttribute(uvs, 2));
    if (colors) {
      merged.setAttribute("color", new T.Float32BufferAttribute(colors, 3));
    }
    return merged;
  }

  /**
   * Pack static meshes inside `group` by merging geometries that share the same material.
   * Dramatically cuts draw calls (e.g. 250 -> ~8) without altering animated subtrees.
   * opts.exclude: Array/Set of Object3D or predicate (obj) => boolean to leave untouched.
   */
  function pack(group, opts = {}) {
    if (!group) return group;
    const ex = opts.exclude;
    const isExcluded =
      typeof ex === "function"
        ? ex
        : ex instanceof Set
          ? (o) => ex.has(o)
          : Array.isArray(ex)
            ? (() => {
                const s = new Set(ex);
                return (o) => s.has(o);
              })()
            : () => false;

    group.updateMatrixWorld(true);
    const invGroup = group.matrixWorld.clone().invert();
    const relMat = new T.Matrix4();

    // Bucket eligible static meshes by material reference.
    const buckets = new Map();
    const walk = (obj) => {
      if (obj !== group) {
        if (isExcluded(obj) || obj.userData?.dynamic || obj.userData?.noPack)
          return;
      }
      if (
        obj.isMesh &&
        !obj.isSkinnedMesh &&
        !obj.isInstancedMesh &&
        obj.visible &&
        obj.geometry &&
        obj.material &&
        !Array.isArray(obj.material)
      ) {
        let list = buckets.get(obj.material);
        if (!list) {
          list = [];
          buckets.set(obj.material, list);
        }
        list.push(obj);
      }
      for (let i = 0; i < obj.children.length; i++) {
        walk(obj.children[i]);
      }
    };
    walk(group);

    const packedMeshes = new Set();
    const toAdd = [];
    let bucketIdx = 0;
    for (const [material, meshes] of buckets.entries()) {
      if (meshes.length < 2) continue;
      const geoms = [];
      const sources = [];
      let triCursor = 0;
      let castShadow = false;
      let receiveShadow = false;
      for (const m of meshes) {
        if (m.castShadow) castShadow = true;
        if (m.receiveShadow) receiveShadow = true;
        relMat.multiplyMatrices(invGroup, m.matrixWorld);
        const raw = m.geometry.index
          ? m.geometry.toNonIndexed()
          : m.geometry.clone();
        const hadNormal = Boolean(raw.getAttribute("normal"));
        if (!raw.getAttribute("uv")) assignBoxUVs(raw);
        raw.applyMatrix4(relMat);
        // Negative-determinant mirror (e.g. scale.x = -1) flips triangle winding; restore CCW.
        if (relMat.determinant() < 0) {
          const flipAttr = (attr, itemSize) => {
            if (!attr) return;
            const arr = attr.array;
            for (let i = 0; i + 2 < attr.count; i += 3) {
              const a = (i + 1) * itemSize;
              const b = (i + 2) * itemSize;
              for (let k = 0; k < itemSize; k++) {
                const tmp = arr[a + k];
                arr[a + k] = arr[b + k];
                arr[b + k] = tmp;
              }
            }
            attr.needsUpdate = true;
          };
          flipAttr(raw.getAttribute("position"), 3);
          if (hadNormal) flipAttr(raw.getAttribute("normal"), 3);
          flipAttr(raw.getAttribute("uv"), 2);
          const colAttr = raw.getAttribute("color");
          if (colAttr) flipAttr(colAttr, colAttr.itemSize || 3);
        }
        if (!hadNormal) raw.computeVertexNormals();
        const rawPos = raw.getAttribute("position");
        const triCount = rawPos ? Math.floor(rawPos.count / 3) : 0;
        if (triCount > 0) {
          const partName =
            m.name ||
            (m.parent && m.parent !== group && m.parent.name
              ? m.parent.name
              : material.name || `part#${sources.length}`);
          sources.push({
            name: partName,
            startTri: triCursor,
            endTri: triCursor + triCount,
          });
          triCursor += triCount;
        }
        geoms.push(raw);
        packedMeshes.add(m);
      }
      const mergedGeo = merge(geoms);
      for (const g of geoms) g.dispose();
      const packed = new T.Mesh(mergedGeo, material);
      packed.name = `packed_${material.name || bucketIdx}`;
      packed.userData.hmPackSources = sources;
      packed.castShadow = castShadow;
      packed.receiveShadow = receiveShadow;
      toAdd.push(packed);
      bucketIdx++;
    }

    // Collect geometries still referenced by unpacked meshes before disposing replaced ones.
    const stillUsed = new Set();
    group.traverse((o) => {
      if (o.isMesh && !packedMeshes.has(o) && o.geometry)
        stillUsed.add(o.geometry);
    });
    const toDispose = new Set();
    for (const m of packedMeshes) {
      if (m.parent) m.parent.remove(m);
      if (m.geometry && !stillUsed.has(m.geometry)) toDispose.add(m.geometry);
    }
    for (const g of toDispose) g.dispose();
    for (const packed of toAdd) group.add(packed);
    return group;
  }

  /**
   * Deterministic pure-JS surface detail DataTexture (bump/roughness map) for breaking up
   * flat plastic shading across vehicles, architecture, props, and creatures without DOM APIs.
   * style: "armor" | "brushed" | "carbon" | "tread" | "wood" | "stone" | "grate" | "feather"
   */
  function surfaceTex(style = "armor", opts = {}) {
    const size = Math.max(64, Math.min(256, Math.round(opts.size ?? 128)));
    const repeat = Number(opts.repeat ?? 4);
    const data = new Uint8Array(size * size * 4);
    const hash = (x, y) => {
      let n =
        Math.imul(x + 374761393, 668265263) ^
        Math.imul(y + 1274126177, 2246822519);
      n = Math.imul(n ^ (n >>> 13), 1274126177);
      return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
    };
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        let v = 0.55;
        if (style === "brushed") {
          v = 0.45 + 0.35 * hash(x >> 3, y) + 0.12 * hash(x, y);
        } else if (style === "carbon") {
          const weave = ((x >> 2) + (y >> 2)) & 1 ? 0.68 : 0.34;
          v = weave + 0.1 * (hash(x, y) - 0.5);
        } else if (style === "tread") {
          const rib = (x + (y & 8 ? 4 : 0)) % 16 < 6 ? 0.25 : 0.78;
          v = rib + 0.12 * (hash(x, y) - 0.5);
        } else if (style === "wood") {
          const plank = y % 32 < 2 ? -0.34 : 0;
          const wave =
            Math.sin(y * 0.42 + Math.sin(x * 0.08 + (y >> 5) * 2.1) * 2.4) *
            0.14;
          const fiber = (hash(x >> 2, y) - 0.5) * 0.18;
          v = 0.56 + plank + wave + fiber;
        } else if (style === "stone") {
          const row = y >> 4;
          const ox = (x + (row & 1 ? 16 : 0)) % 32;
          const oy = y % 16;
          const mortar = ox < 2 || oy < 2 ? -0.38 : 0;
          const blockTone =
            (hash(Math.floor((x + (row & 1 ? 16 : 0)) / 32), row) - 0.5) * 0.18;
          const pit =
            (hash(x >> 1, y >> 1) - 0.5) * 0.16 + (hash(x, y) - 0.5) * 0.08;
          v = 0.6 + mortar + blockTone + pit;
        } else if (style === "grate") {
          const gx = x % 16,
            gy = y % 16;
          const bar = gx < 3 || gy < 3 ? 0.28 : -0.26;
          const diag = Math.abs(gx - gy) < 2 ? 0.14 : 0;
          v = 0.54 + bar + diag + (hash(x, y) - 0.5) * 0.08;
        } else if (style === "feather") {
          const row = y >> 4;
          const sx = ((x + (row & 1 ? 8 : 0)) % 16) / 16 - 0.5;
          const sy = (y % 16) / 16;
          const quill = Math.abs(sx) < 0.09 ? 0.18 : 0;
          const edge = Math.hypot(sx * 1.4, sy - 0.25) > 0.72 ? -0.25 : 0;
          const barb = Math.sin((sy * 12 + Math.abs(sx) * 18) * 1.6) * 0.09;
          v = 0.56 + quill + edge + barb + (hash(x, y) - 0.5) * 0.07;
        } else {
          // "armor": paneled plates with subtle seams, rivets, and weathered grit.
          const gx = x % 64,
            gy = y % 64;
          const seam = gx < 2 || gy < 2 ? -0.35 : 0;
          const rivet =
            (gx === 6 || gx === 58) && (gy === 6 || gy === 58) ? 0.28 : 0;
          const grit =
            0.16 * (hash(x >> 1, y >> 1) - 0.5) + 0.08 * (hash(x, y) - 0.5);
          v = 0.58 + seam + rivet + grit;
        }
        const byte = Math.max(0, Math.min(255, Math.round(v * 255)));
        const idx = (y * size + x) * 4;
        data[idx] = byte;
        data[idx + 1] = byte;
        data[idx + 2] = byte;
        data[idx + 3] = 255;
      }
    }
    const tex = new T.DataTexture(data, size, size, T.RGBAFormat);
    tex.wrapS = tex.wrapT = T.RepeatWrapping;
    tex.repeat.set(repeat, repeat);
    tex.needsUpdate = true;
    return tex;
  }

  /**
   * Bicubic centripetal Catmull-Rom compound-curved surface patch from an M×N grid of 3D points.
   * Ideal for sculpted automotive hoods, fenders, roofs, curved windshields, spoilers, and wings.
   * opts.thickness > 0 turns the sheet into a watertight solid panel offset inward by `thickness`.
   * opts.outward: optional [x,y,z] hint vector to auto-orient the front face outward.
   */
  function surface(grid, opts = {}) {
    if (!Array.isArray(grid) || grid.length < 2) {
      throw new Error("geo.surface requires a 2D grid of >= 2 rows");
    }
    const rawRows = grid.map((row) =>
      row.map((pt) =>
        Array.isArray(pt)
          ? [Number(pt[0]), Number(pt[1]), Number(pt[2])]
          : [pt.x, pt.y, pt.z],
      ),
    );
    const cols0 = rawRows[0].length;
    if (cols0 < 2 || rawRows.some((r) => r.length !== cols0)) {
      throw new Error("geo.surface: all rows must have the same length (>= 2)");
    }
    const stepsU = Math.max(1, Math.min(12, Math.round(opts.stepsU ?? 4)));
    const stepsV = Math.max(1, Math.min(12, Math.round(opts.stepsV ?? 4)));
    const sharpCosU = Math.cos(
      ((opts.sharpAngleU ?? opts.sharpAngle ?? 55) * Math.PI) / 180,
    );
    const sharpCosV = Math.cos(
      ((opts.sharpAngleV ?? opts.sharpAngle ?? 55) * Math.PI) / 180,
    );
    const thickness = Math.max(0, Number(opts.thickness ?? 0));

    // 1. Subdivide each row along U, then each column along V.
    const uRows = rawRows.map((row) =>
      resampleRing(row, false, stepsU, sharpCosU),
    );
    const nU = uRows[0].length;
    const cols = Array.from({ length: nU }, (_, c) =>
      resampleRing(
        uRows.map((r) => r[c]),
        false,
        stepsV,
        sharpCosV,
      ),
    );
    const nV = cols[0].length;
    const P = Array.from({ length: nV }, (_, r) =>
      Array.from({ length: nU }, (__, c) => cols[c][r]),
    );

    // 2. Smooth vertex normals from central differences; orient via opts.outward / opts.flip.
    const N = Array.from({ length: nV }, () => new Array(nU));
    let avgNx = 0,
      avgNy = 0,
      avgNz = 0;
    for (let r = 0; r < nV; r++) {
      const r0 = Math.max(0, r - 1),
        r1 = Math.min(nV - 1, r + 1);
      for (let c = 0; c < nU; c++) {
        const c0 = Math.max(0, c - 1),
          c1 = Math.min(nU - 1, c + 1);
        const duX = P[r][c1][0] - P[r][c0][0],
          duY = P[r][c1][1] - P[r][c0][1],
          duZ = P[r][c1][2] - P[r][c0][2];
        const dvX = P[r1][c][0] - P[r0][c][0],
          dvY = P[r1][c][1] - P[r0][c][1],
          dvZ = P[r1][c][2] - P[r0][c][2];
        const nx = duY * dvZ - duZ * dvY;
        const ny = duZ * dvX - duX * dvZ;
        const nz = duX * dvY - duY * dvX;
        const len = Math.hypot(nx, ny, nz) || 1;
        N[r][c] = [nx / len, ny / len, nz / len];
        avgNx += N[r][c][0];
        avgNy += N[r][c][1];
        avgNz += N[r][c][2];
      }
    }
    let flip = Boolean(opts.flip);
    if (Array.isArray(opts.outward) && opts.outward.length >= 3) {
      const dot =
        avgNx * opts.outward[0] +
        avgNy * opts.outward[1] +
        avgNz * opts.outward[2];
      if (dot < 0) flip = !flip;
    }
    if (flip) {
      for (let r = 0; r < nV; r++) {
        for (let c = 0; c < nU; c++) {
          N[r][c] = [-N[r][c][0], -N[r][c][1], -N[r][c][2]];
        }
      }
    }

    const positions = [];
    const uvs = [];
    const pushQuad = (a, b, c, d, ua, va, ub, vb, uc, vc, ud, vd, rev) => {
      if (!rev) {
        positions.push(...a, ...b, ...c, ...a, ...c, ...d);
        uvs.push(ua, va, ub, vb, uc, vc, ua, va, uc, vc, ud, vd);
      } else {
        positions.push(...a, ...c, ...b, ...a, ...d, ...c);
        uvs.push(ua, va, uc, vc, ub, vb, ua, va, ud, vd, uc, vc);
      }
    };

    for (let r = 0; r < nV - 1; r++) {
      const v0 = r / (nV - 1),
        v1 = (r + 1) / (nV - 1);
      for (let c = 0; c < nU - 1; c++) {
        const u0 = c / (nU - 1),
          u1 = (c + 1) / (nU - 1);
        // Outer sheet: normal matches (P[r][c+1]-P[r][c]) x (P[r+1][c]-P[r][c])
        pushQuad(
          P[r][c],
          P[r][c + 1],
          P[r + 1][c + 1],
          P[r + 1][c],
          u0,
          v0,
          u1,
          v0,
          u1,
          v1,
          u0,
          v1,
          flip,
        );
      }
    }

    if (thickness > 1e-5) {
      const B = Array.from({ length: nV }, (_, r) =>
        Array.from({ length: nU }, (__, c) => [
          P[r][c][0] - N[r][c][0] * thickness,
          P[r][c][1] - N[r][c][1] * thickness,
          P[r][c][2] - N[r][c][2] * thickness,
        ]),
      );
      // Inner sheet (reversed winding so normals face strictly inward/back).
      for (let r = 0; r < nV - 1; r++) {
        const v0 = r / (nV - 1),
          v1 = (r + 1) / (nV - 1);
        for (let c = 0; c < nU - 1; c++) {
          const u0 = c / (nU - 1),
            u1 = (c + 1) / (nU - 1);
          pushQuad(
            B[r][c],
            B[r][c + 1],
            B[r + 1][c + 1],
            B[r + 1][c],
            u0,
            v0,
            u1,
            v0,
            u1,
            v1,
            u0,
            v1,
            !flip,
          );
        }
      }
      // Stitch 4 perimeter rims cleanly.
      for (let c = 0; c < nU - 1; c++) {
        const u0 = c / (nU - 1),
          u1 = (c + 1) / (nU - 1);
        pushQuad(
          P[0][c],
          B[0][c],
          B[0][c + 1],
          P[0][c + 1],
          u0,
          0,
          u0,
          0.1,
          u1,
          0.1,
          u1,
          0,
          flip,
        );
        pushQuad(
          P[nV - 1][c + 1],
          B[nV - 1][c + 1],
          B[nV - 1][c],
          P[nV - 1][c],
          u1,
          1,
          u1,
          0.9,
          u0,
          0.9,
          u0,
          1,
          flip,
        );
      }
      for (let r = 0; r < nV - 1; r++) {
        const v0 = r / (nV - 1),
          v1 = (r + 1) / (nV - 1);
        pushQuad(
          P[r + 1][0],
          B[r + 1][0],
          B[r][0],
          P[r][0],
          0,
          v1,
          0.1,
          v1,
          0.1,
          v0,
          0,
          v0,
          flip,
        );
        pushQuad(
          P[r][nU - 1],
          B[r][nU - 1],
          B[r + 1][nU - 1],
          P[r + 1][nU - 1],
          1,
          v0,
          0.9,
          v0,
          0.9,
          v1,
          1,
          v1,
          flip,
        );
      }
    }

    const raw = new T.BufferGeometry();
    raw.setAttribute("position", new T.Float32BufferAttribute(positions, 3));
    raw.setAttribute("uv", new T.Float32BufferAttribute(uvs, 2));
    const out = creaseNormals(raw, opts.creaseAngle ?? 42);
    raw.dispose();
    return out;
  }

  /**
   * Revolved profile with crisp dihedral crease normals and convenient axis alignment.
   * points2D: Array<[radius, axialPos]> (radius >= 0).
   * opts.axis: 'y' (default), 'x' (car wheels, brake discs, rims), 'z' (headlamp bowls, exhausts).
   */
  function lathe(points2D, opts = {}) {
    if (!Array.isArray(points2D) || points2D.length < 2) {
      throw new Error("geo.lathe requires >= 2 [radius, axial] points");
    }
    const pts = points2D.map((p) => {
      const r = Array.isArray(p) ? Number(p[0]) : Number(p.x);
      const y = Array.isArray(p) ? Number(p[1]) : Number(p.y);
      return new T.Vector2(Math.max(0, r), y);
    });
    const segments = Math.max(8, Math.min(64, Math.round(opts.segments ?? 32)));
    const g = new T.LatheGeometry(
      pts,
      segments,
      opts.phiStart ?? 0,
      opts.phiLength ?? Math.PI * 2,
    );
    const axis = opts.axis ?? "y";
    if (axis === "x") g.rotateZ(-Math.PI * 0.5);
    else if (axis === "z") g.rotateX(Math.PI * 0.5);
    const out = creaseNormals(g, opts.creaseAngle ?? 38);
    g.dispose();
    return out;
  }

  return {
    bevelBox,
    bevelExtrude,
    loft,
    surface,
    lathe,
    sweep,
    creaseNormals,
    merge,
    pack,
    surfaceTex,
  };
}
