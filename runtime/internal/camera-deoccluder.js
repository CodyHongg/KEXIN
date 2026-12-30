import * as THREE from "three";
import {
  cameraClearanceRadius,
  clearCameraTravelFraction,
  clearTerrainTravelFraction,
  sampleGroundHeight,
} from "./camera-internal.js";

/**
 * Post-body obstacle & terrain deoccluder with smooth inward/outward damping,
 * brief anti-pumping hold (`smoothingTime`), and solid-geometry eye clearance safety.
 */
export function createCameraDeoccluder() {
  const candidate = new THREE.Vector3();
  const origin = new THREE.Vector3();
  let boomFraction = 1;
  let obstructed = false;
  let initialized = false;
  let smoothedDistance = Infinity;
  let smoothTimer = 0;

  return {
    get boomFraction() {
      return boomFraction;
    },
    get obstructed() {
      return obstructed;
    },
    reset() {
      boomFraction = 1;
      obstructed = false;
      initialized = false;
      smoothedDistance = Infinity;
      smoothTimer = 0;
    },
    resolve({
      camera,
      config,
      obstacles,
      groundHeight,
      ready,
      dt,
      orbitCamera,
      subjectAim,
      trackingAim,
      followPosition,
      laggedAim,
      laggedPivot,
      pivot,
      physicalAnchor,
    }) {
      candidate.copy(followPosition);
      obstructed = false;
      origin.copy(trackingAim ? laggedAim : laggedPivot);

      if (config.collision) {
        const radius = cameraClearanceRadius(camera, config.collisionRadius);
        const smoothingTime = config.smoothingTime ?? 0.12;
        const clearAnchor = (point) => {
          if (clearCameraTravelFraction(point, point, obstacles, 0) < 1)
            return false;
          if (groundHeight) {
            const h = sampleGroundHeight(groundHeight, point.x, point.z);
            if (h !== null && point.y < h - 1e-4) return false;
          }
          return true;
        };
        const eyeHasClearance = (point) => {
          if (clearCameraTravelFraction(point, point, obstacles, radius) < 1)
            return false;
          if (groundHeight) {
            const h = sampleGroundHeight(groundHeight, point.x, point.z);
            if (h !== null && point.y < h + radius - 1e-4) return false;
          }
          return true;
        };
        const clearBoom = (from, to) => {
          let fraction = clearCameraTravelFraction(from, to, obstacles, radius);
          if (groundHeight) {
            fraction = Math.min(
              fraction,
              clearTerrainTravelFraction(from, to, groundHeight, radius, true),
            );
          }
          return fraction;
        };

        if (orbitCamera && subjectAim) origin.copy(physicalAnchor);
        if (!clearAnchor(origin)) {
          if (clearAnchor(laggedPivot)) origin.copy(laggedPivot);
          else if (clearAnchor(pivot)) origin.copy(pivot);
          else if (clearAnchor(physicalAnchor)) origin.copy(physicalAnchor);
        }

        const fullDist = origin.distanceTo(followPosition);
        const rawSafe = clearBoom(origin, candidate);
        const firstFrame = !ready || !initialized;
        let safe = rawSafe;

        const prevSmoothTimer = smoothTimer;
        if (smoothingTime > 0 && fullDist > 1e-4) {
          const safeDist = safe * fullDist;
          if (firstFrame) {
            smoothedDistance = safe < 1 ? safeDist : Infinity;
            smoothTimer = safe < 1 ? smoothingTime : 0;
          } else if (safe < 1 && safeDist <= smoothedDistance + 1e-4) {
            smoothedDistance = Math.min(smoothedDistance, safeDist);
            smoothTimer = smoothingTime;
          } else if (smoothTimer > 0) {
            smoothTimer = Math.max(0, smoothTimer - dt);
            if (smoothTimer > 0) {
              safe = Math.min(safe, Math.min(1, smoothedDistance / fullDist));
            } else {
              smoothedDistance = safe < 1 ? safeDist : Infinity;
              if (safe < 1) smoothTimer = smoothingTime;
            }
          } else {
            smoothedDistance = safe < 1 ? safeDist : Infinity;
            if (safe < 1) smoothTimer = smoothingTime;
          }
        } else {
          smoothedDistance =
            safe < 1 && fullDist > 1e-4 ? safe * fullDist : Infinity;
          smoothTimer = 0;
        }

        obstructed ||= rawSafe < 1;
        const inDamp = config.occlusionDamping ?? 0.06;
        const outDamp = config.recoveryDamping ?? 0.45;
        const prevBoom = boomFraction;
        if (firstFrame) {
          boomFraction = safe;
        } else if (safe < prevBoom) {
          if (inDamp <= 0) {
            boomFraction = safe;
          } else {
            const damped = THREE.MathUtils.lerp(
              prevBoom,
              safe,
              -Math.expm1(-dt / inDamp),
            );
            candidate.lerpVectors(origin, followPosition, damped);
            boomFraction = eyeHasClearance(candidate) ? damped : safe;
          }
        } else {
          const outDt =
            prevSmoothTimer > 0 && smoothTimer === 0
              ? Math.max(0, dt - prevSmoothTimer)
              : dt;
          boomFraction =
            outDamp <= 0
              ? safe
              : THREE.MathUtils.lerp(
                  prevBoom,
                  safe,
                  -Math.expm1(-outDt / outDamp),
                );
        }

        if (
          smoothTimer > 0 &&
          fullDist > 1e-4 &&
          (rawSafe >= 1 || safe >= prevBoom || inDamp <= 0)
        ) {
          boomFraction = Math.min(
            boomFraction,
            Math.min(1, smoothedDistance / fullDist),
          );
        }
        candidate.lerpVectors(origin, followPosition, boomFraction);
        if (!clearAnchor(candidate) && rawSafe < boomFraction) {
          boomFraction = rawSafe;
          candidate.lerpVectors(origin, followPosition, boomFraction);
        }
      } else {
        if (orbitCamera && subjectAim) origin.copy(physicalAnchor);
        boomFraction = 1;
        smoothedDistance = Infinity;
        smoothTimer = 0;
      }

      camera.position.copy(candidate);
      if (config.resolveObstruction && config.preset !== "fps") {
        const corrected = config.resolveObstruction(
          origin.clone(),
          camera.position.clone(),
        );
        if (corrected) {
          if (corrected.distanceToSquared(camera.position) > 1e-8)
            obstructed = true;
          camera.position.copy(corrected);
        }
      }
      initialized = true;
      return origin;
    },
  };
}
