import * as THREE from "three";

const _ray = new THREE.Ray();
const _hit = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _expanded = new THREE.Box3();
const _segDir = new THREE.Vector3();
const _samplePt = new THREE.Vector3();
const _terrainNormal = new THREE.Vector3();

/** Clear travel fraction in [0, 1] along `from -> to` against world-space Box3 obstacles. */
export function clearCameraTravelFraction(from, to, obstacles, radius) {
  if (!obstacles?.length) return 1;
  _dir.subVectors(to, from);
  const distance = _dir.length();
  let best = 1;
  if (distance <= 1e-6) {
    for (const box of obstacles) {
      if (!box) continue;
      _expanded.copy(box).expandByScalar(radius);
      if (_expanded.containsPoint(from)) return 0;
    }
    return 1;
  }
  _dir.divideScalar(distance);
  _ray.set(from, _dir);
  for (const box of obstacles) {
    if (!box) continue;
    _expanded.copy(box).expandByScalar(radius);
    if (_expanded.containsPoint(from)) {
      if (box.containsPoint(from)) return 0;
      const onBackFace =
        (from.x <= box.min.x + 1e-4 && _dir.x < -1e-4) ||
        (from.x >= box.max.x - 1e-4 && _dir.x > 1e-4) ||
        (from.y <= box.min.y + 1e-4 && _dir.y < -1e-4) ||
        (from.y >= box.max.y - 1e-4 && _dir.y > 1e-4) ||
        (from.z <= box.min.z + 1e-4 && _dir.z < -1e-4) ||
        (from.z >= box.max.z - 1e-4 && _dir.z > 1e-4);
      if (onBackFace) continue;
      if (
        _ray.intersectBox(box, _hit) &&
        _hit.distanceTo(from) <= distance + 1e-6
      ) {
        return 0;
      }
      continue;
    }
    if (_ray.intersectBox(_expanded, _hit)) {
      const hitDist = _hit.distanceTo(from);
      if (hitDist < distance) best = Math.min(best, hitDist / distance);
    }
  }
  return Math.max(0, best);
}

/** Sample one or more terrain heightfield callbacks and return the highest finite groundY, or null. */
export function sampleGroundHeight(groundHeight, x, z) {
  if (!groundHeight) return null;
  if (Array.isArray(groundHeight)) {
    let best = null;
    for (const fn of groundHeight) {
      if (typeof fn !== "function") continue;
      const h = fn(x, z);
      if (typeof h === "number" && Number.isFinite(h)) {
        best = best === null ? h : Math.max(best, h);
      }
    }
    return best;
  }
  if (typeof groundHeight !== "function") return null;
  const h = groundHeight(x, z);
  return typeof h === "number" && Number.isFinite(h) ? h : null;
}

function terrainNormalClearanceY(groundHeight, x, z, radius, centerH) {
  if (radius <= 0) return 0;
  const eps = Math.max(0.25, radius * 0.5);
  const hxPos = sampleGroundHeight(groundHeight, x + eps, z);
  const hxNeg = sampleGroundHeight(groundHeight, x - eps, z);
  const hzPos = sampleGroundHeight(groundHeight, x, z + eps);
  const hzNeg = sampleGroundHeight(groundHeight, x, z - eps);
  const dx =
    hxPos !== null && hxNeg !== null
      ? (hxPos - hxNeg) / (2 * eps)
      : hxPos !== null
        ? (hxPos - centerH) / eps
        : hxNeg !== null
          ? (centerH - hxNeg) / eps
          : 0;
  const dz =
    hzPos !== null && hzNeg !== null
      ? (hzPos - hzNeg) / (2 * eps)
      : hzPos !== null
        ? (hzPos - centerH) / eps
        : hzNeg !== null
          ? (centerH - hzNeg) / eps
          : 0;
  _terrainNormal.set(-dx, 1, -dz).normalize();
  return radius / Math.max(0.25, _terrainNormal.y);
}

/** Continuous terrain heightfield travel fraction in [0, 1] along `from -> to`. */
export function clearTerrainTravelFraction(
  from,
  to,
  groundHeight,
  radius,
  allowGroundedStart = false,
) {
  if (!groundHeight) return 1;
  _segDir.subVectors(to, from);
  const distance = _segDir.length();
  const marginAt = (t) => {
    _samplePt.lerpVectors(from, to, t);
    const h = sampleGroundHeight(groundHeight, _samplePt.x, _samplePt.z);
    if (h === null) return Infinity;
    const clearY = terrainNormalClearanceY(
      groundHeight,
      _samplePt.x,
      _samplePt.z,
      radius,
      h,
    );
    return _samplePt.y - (h + clearY);
  };
  if (distance <= 1e-6) return marginAt(0) < 0 ? 0 : 1;
  const startMargin = marginAt(0);
  const steps = Math.max(8, Math.min(64, Math.ceil(distance / 0.25)));
  let tStart = 0;
  if (startMargin < 0) {
    if (!allowGroundedStart) return 0;
    const h0 = sampleGroundHeight(groundHeight, from.x, from.z);
    if (h0 !== null && from.y < h0 - 1e-4) return 0;
    let cleared = false;
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      if (marginAt(t) >= 0) {
        tStart = t;
        cleared = true;
        break;
      }
    }
    if (!cleared) return 0;
  }
  let prevT = tStart;
  for (let i = 1; i <= steps; i++) {
    const t = tStart + ((1 - tStart) * i) / steps;
    if (marginAt(t) < 0) {
      let lo = prevT;
      let hi = t;
      for (let b = 0; b < 8; b++) {
        const mid = 0.5 * (lo + hi);
        if (marginAt(mid) < 0) hi = mid;
        else lo = mid;
      }
      return Math.max(0, lo);
    }
    prevT = t;
  }
  return 1;
}

const _reaimPreBase = new THREE.Quaternion();
const _reaimPostBase = new THREE.Quaternion();
const _reaimOffset = new THREE.Quaternion();

/** Re-aim a displaced camera toward `aimPoint` while preserving intentional framing offset. */
export function reaimAfterDisplacement(
  preEye,
  postEye,
  aimPoint,
  rawOrientation,
  lookAtFn,
  weight = 1,
) {
  if (weight <= 0) return;
  if (!lookAtFn(postEye, aimPoint, _reaimPostBase)) return;
  if (lookAtFn(preEye, aimPoint, _reaimPreBase)) {
    _reaimOffset.copy(_reaimPreBase).invert().multiply(rawOrientation);
    _reaimPostBase.multiply(_reaimOffset);
  }
  if (weight >= 1) rawOrientation.copy(_reaimPostBase);
  else rawOrientation.slerp(_reaimPostBase, weight);
}

/** Adapt perspective vertical FOV for portrait viewports unless `fovMode === "exact"`. */
export function cameraFovForAspect(fov, aspect, fovMode = "auto") {
  if (fovMode === "exact") return fov;
  return Math.min(
    100,
    THREE.MathUtils.radToDeg(
      2 *
        Math.atan(
          Math.tan(THREE.MathUtils.degToRad(fov / 2)) / Math.min(1, aspect),
        ),
    ),
  );
}

export function cameraClearanceRadius(camera, minimum) {
  if (!camera.isPerspectiveCamera) return minimum;
  const halfHeight =
    (camera.near * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2))) /
    Math.max(1e-4, camera.zoom || 1);
  return Math.max(
    minimum,
    Math.hypot(halfHeight, halfHeight * (camera.aspect || 1)) + 0.05,
  );
}
