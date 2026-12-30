// Pair the front and back lining sides of thin capes/shawls in bind space
// (orientation- and scale-agnostic) so linings move coherently without interpenetration.
export function pairCapeLayers(geometry, bindings, frame = null) {
  const { position: p, normal: n, partId } = geometry.attributes;
  if (!n || !partId) return [];

  const span = frame?.span > 1e-4 ? frame.span : 0.32;
  const scale = span / 0.32;
  const radius = 0.023 * scale;
  const minThick = 0.0005 * scale;
  const maxThick = 0.022 * scale;
  const maxLatSq = (0.004 * scale) ** 2;
  const invRadius = 1 / radius;

  const backX = frame?.backLocal?.x ?? -1;
  const backY = frame?.backLocal?.y ?? 0;
  const backZ = frame?.backLocal?.z ?? 0;
  const upX = frame?.upLocal?.x ?? 0;
  const upY = frame?.upLocal?.y ?? 1;
  const upZ = frame?.upLocal?.z ?? 0;
  const hipX = frame?.hipLocal?.x ?? 0;
  const hipY = frame?.hipLocal?.y ?? 0;
  const hipZ = frame?.hipLocal?.z ?? 0;
  const maxUp = frame ? 0.55 * span : 0.67;

  const cells = new Map();
  const groups = new Map();
  const key = (part, x, y, z) => `${part}:${x},${y},${z}`;
  const quant = 1e5 / scale;

  for (const i of bindings.keys()) {
    const x = p.getX(i);
    const y = p.getY(i);
    const z = p.getZ(i);
    const part = partId.getX(i);
    const nx = n.getX(i);
    const ny = n.getY(i);
    const nz = n.getZ(i);
    const alongBack = nx * backX + ny * backY + nz * backZ;
    const height = (x - hipX) * upX + (y - hipY) * upY + (z - hipZ) * upZ;
    if (Math.abs(alongBack) < 0.65 || height > maxUp) continue;

    const side = alongBack > 0 ? 1 : -1;
    const id = `${part}:${Math.round(x * quant)},${Math.round(y * quant)},${Math.round(z * quant)}:${side}`;
    let row = groups.get(id);
    if (row) {
      row.ids.push(i);
      continue;
    }
    row = { x, y, z, part, side, nx, ny, nz, ids: [i] };
    groups.set(id, row);
    const cell = key(
      part,
      Math.floor(x * invRadius),
      Math.floor(y * invRadius),
      Math.floor(z * invRadius),
    );
    let bucket = cells.get(cell);
    if (!bucket) {
      bucket = [];
      cells.set(cell, bucket);
    }
    bucket.push(row);
  }

  const nearest = new Map();
  for (const a of groups.values()) {
    const cx = Math.floor(a.x * invRadius);
    const cy = Math.floor(a.y * invRadius);
    const cz = Math.floor(a.z * invRadius);
    let best;
    let score = Infinity;
    for (let i = -1; i <= 1; i++) {
      for (let j = -1; j <= 1; j++) {
        for (let k = -1; k <= 1; k++) {
          const bucket = cells.get(key(a.part, cx + i, cy + j, cz + k));
          if (!bucket) continue;
          for (let bIdx = 0; bIdx < bucket.length; bIdx++) {
            const b = bucket[bIdx];
            if (a.side === b.side) continue;
            if (a.nx * b.nx + a.ny * b.ny + a.nz * b.nz > -0.75) continue;
            const rx = b.x - a.x;
            const ry = b.y - a.y;
            const rz = b.z - a.z;
            const thick = (rx * backX + ry * backY + rz * backZ) * -a.side;
            if (thick < minThick || thick > maxThick) continue;
            const d2 = rx * rx + ry * ry + rz * rz;
            const latSq = d2 - thick * thick;
            if (latSq > maxLatSq) continue;
            if (d2 < score) {
              score = d2;
              best = b;
            }
          }
        }
      }
    }
    if (best) nearest.set(a, best);
  }

  return [...nearest]
    .filter(([outer, inner]) => outer.side > 0 && nearest.get(inner) === outer)
    .map(([a, b]) => [a.ids, b.ids]);
}
