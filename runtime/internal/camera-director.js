import * as THREE from "three";
import { shortestAngleDelta } from "./camera-axes.js";
import {
  cameraClearanceRadius,
  cameraFovForAspect,
  clearCameraTravelFraction,
  clearTerrainTravelFraction,
  reaimAfterDisplacement,
  sampleGroundHeight,
} from "./camera-internal.js";
import { createCameraRig, getCameraDirectorHook } from "./camera-rig.js";

/** Lightweight virtual-camera switcher with flat-snapshot smooth blending and `manual` handoff. */
export function createCameraDirector(camera, options = {}) {
  if (!camera.isPerspectiveCamera && !camera.isOrthographicCamera)
    throw new Error(
      "Camera director requires a perspective or orthographic camera",
    );
  const defaultTransition = options.transition ?? 0.6;
  seconds(defaultTransition);
  if (
    options.groundHeight != null &&
    typeof options.groundHeight !== "function"
  )
    throw new Error("Camera groundHeight must be a function");

  let obstacles = options.obstacles ?? [];
  let groundHeight = options.groundHeight;
  const views = new Map();
  const cameraTemplate = camera.clone();
  let externalNear = camera.near;
  let externalFar = camera.far;
  let externalZoom = camera.zoom;
  let lastWrittenNear = camera.near;
  let lastWrittenFar = camera.far;
  let lastWrittenZoom = camera.zoom;
  let active = null;
  let blend = null;
  let lastSafePosition = null;
  let width = 16;
  let height = 9;
  const lensKeys = camera.isPerspectiveCamera
    ? ["fov", "zoom", "near", "far", "aspect"]
    : ["left", "right", "top", "bottom", "zoom", "near", "far"];

  const tmpEulerA = new THREE.Euler(0, 0, 0, "YXZ");
  const tmpEulerB = new THREE.Euler(0, 0, 0, "YXZ");
  const tmpMatrix = new THREE.Matrix4();
  const tmpUp = new THREE.Vector3();
  const tmpLookDelta = new THREE.Vector3();

  function seconds(value) {
    if (!Number.isFinite(value) || value < 0)
      throw new Error("Camera time must be finite and nonnegative");
    return value;
  }

  function view(name) {
    const result = views.get(name);
    if (!result) throw new Error(`Unknown virtual camera: ${name}`);
    return result;
  }

  function syncExternalLens() {
    if (
      camera.near !== lastWrittenNear &&
      Number.isFinite(camera.near) &&
      camera.near > 0
    ) {
      externalNear = camera.near;
    }
    if (
      camera.far !== lastWrittenFar &&
      Number.isFinite(camera.far) &&
      camera.far > 0
    ) {
      externalFar = camera.far;
    }
    if (
      camera.zoom !== lastWrittenZoom &&
      Number.isFinite(camera.zoom) &&
      camera.zoom > 0
    ) {
      externalZoom = camera.zoom;
    }
  }

  function readLiveState(name) {
    syncExternalLens();
    const entry = view(name);
    const bs = getCameraDirectorHook(entry.rig).getBlendState();
    if (bs.isManual) {
      const pos = camera.position.clone();
      const rot = camera.quaternion.clone();
      return {
        position: pos,
        rotation: rot,
        lookAt: pos.clone(),
        hasLookAt: false,
        isFixed: true,
        isManual: true,
        trackingWeight: 0,
        pivot: pos.clone(),
        anchor: pos.clone(),
        collision: false,
        collisionRadius: 0.25,
        obstacles: [],
        groundHeights: [],
        orientationCorrection: new THREE.Quaternion(),
        fovMode: "exact",
        lens: Object.fromEntries(lensKeys.map((key) => [key, camera[key]])),
      };
    }
    return {
      position: bs.position,
      rotation: bs.rotation,
      lookAt: bs.lookAt,
      hasLookAt: Boolean(bs.hasLookAt),
      isFixed: Boolean(bs.isFixed),
      isManual: false,
      trackingWeight: bs.trackingWeight ?? (bs.isFixed ? 0 : 1),
      pivot: bs.pivot,
      anchor: bs.anchor,
      collision: Boolean(bs.collision),
      collisionRadius: bs.collisionRadius ?? 0.25,
      obstacles: bs.obstacles,
      groundHeights: bs.groundHeight ? [bs.groundHeight] : [],
      orientationCorrection: bs.orientationCorrection,
      fovMode: bs.fovMode ?? "auto",
      lens: Object.fromEntries(
        lensKeys.map((key) => {
          if (key === "fov") return [key, bs.lensFov];
          if (key === "near") return [key, bs.near ?? externalNear];
          if (key === "far") return [key, bs.far ?? externalFar];
          if (key === "zoom") return [key, externalZoom];
          return [key, bs.camera[key]];
        }),
      ),
    };
  }

  function cloneState(s) {
    return {
      position: s.position.clone(),
      rotation: s.rotation.clone(),
      lookAt: s.lookAt.clone(),
      hasLookAt: Boolean(s.hasLookAt),
      isFixed: Boolean(s.isFixed),
      isManual: Boolean(s.isManual),
      trackingWeight: s.trackingWeight ?? (s.isFixed ? 0 : 1),
      pivot: s.pivot.clone(),
      anchor: s.anchor.clone(),
      collision: Boolean(s.collision),
      collisionRadius: s.collisionRadius ?? 0.25,
      obstacles: s.obstacles,
      groundHeights: s.groundHeights ? [...s.groundHeights] : [],
      orientationCorrection: s.orientationCorrection.clone(),
      fovMode: s.fovMode ?? "auto",
      lens: { ...s.lens },
    };
  }

  function safeLookAtInto(eye, targetPoint, outQuat) {
    tmpLookDelta.subVectors(targetPoint, eye);
    const lenSq = tmpLookDelta.lengthSq();
    if (lenSq <= 1e-8) return false;
    const horiz = Math.hypot(tmpLookDelta.x, tmpLookDelta.z);
    if (horiz < 1e-4 * Math.sqrt(lenSq)) {
      tmpUp.set(0, 0, tmpLookDelta.y < 0 ? -1 : 1);
    } else {
      tmpUp.set(0, 1, 0);
    }
    tmpMatrix.lookAt(eye, targetPoint, tmpUp);
    outQuat.setFromRotationMatrix(tmpMatrix);
    return true;
  }

  function slerpWithReferenceUp(qA, qB, t) {
    tmpEulerA.setFromQuaternion(qA, "YXZ");
    tmpEulerB.setFromQuaternion(qB, "YXZ");
    if (
      Math.cos(tmpEulerA.x) > 0.05 &&
      Math.cos(tmpEulerB.x) > 0.05 &&
      Math.abs(tmpEulerA.z) < 0.05 &&
      Math.abs(tmpEulerB.z) < 0.05
    ) {
      const yaw =
        tmpEulerA.y + shortestAngleDelta(tmpEulerA.y, tmpEulerB.y) * t;
      const pitch = THREE.MathUtils.lerp(tmpEulerA.x, tmpEulerB.x, t);
      const roll = THREE.MathUtils.lerp(tmpEulerA.z, tmpEulerB.z, t);
      return new THREE.Quaternion().setFromEuler(
        tmpEulerA.set(pitch, yaw, roll, "YXZ"),
      );
    }
    return qA.clone().slerp(qB, t);
  }

  function blendStates(stateA, stateB, weight) {
    const position = stateA.position.clone().lerp(stateB.position, weight);
    const rotation = slerpWithReferenceUp(
      stateA.rotation,
      stateB.rotation,
      weight,
    );
    const pivot = stateA.pivot.clone().lerp(stateB.pivot, weight);
    const lookAt = stateA.lookAt.clone().lerp(stateB.lookAt, weight);
    const modeA = stateA.fovMode ?? "auto";
    const modeB = stateB.fovMode ?? "auto";
    const mixedFovModes = modeA !== modeB;
    const fovA = mixedFovModes
      ? cameraFovForAspect(stateA.lens.fov, stateA.lens.aspect, modeA)
      : stateA.lens.fov;
    const fovB = mixedFovModes
      ? cameraFovForAspect(stateB.lens.fov, stateB.lens.aspect, modeB)
      : stateB.lens.fov;
    const lens = {};
    for (const key of lensKeys) {
      lens[key] =
        key === "fov"
          ? THREE.MathUtils.lerp(fovA, fovB, weight)
          : THREE.MathUtils.lerp(stateA.lens[key], stateB.lens[key], weight);
    }
    const obsA = stateA.obstacles;
    const obsB = stateB.obstacles;
    const mergedObstacles = !obsA?.length
      ? (obsB ?? [])
      : !obsB?.length || obsA === obsB
        ? obsA
        : [...new Set([...obsA, ...obsB])];
    const ghA = stateA.groundHeights;
    const ghB = stateB.groundHeights;
    const mergedGrounds = !ghA?.length
      ? (ghB ?? [])
      : !ghB?.length
        ? ghA
        : [...new Set([...ghA, ...ghB])];

    return {
      position,
      rotation,
      lookAt,
      hasLookAt: Boolean(stateA.hasLookAt && stateB.hasLookAt),
      isFixed: Boolean(stateA.isFixed && stateB.isFixed),
      isManual: false,
      trackingWeight: THREE.MathUtils.lerp(
        stateA.trackingWeight ?? (stateA.isFixed ? 0 : 1),
        stateB.trackingWeight ?? (stateB.isFixed ? 0 : 1),
        weight,
      ),
      pivot,
      anchor: stateA.anchor.clone().lerp(stateB.anchor, weight),
      collision: Boolean(stateA.collision || stateB.collision),
      collisionRadius: Math.max(
        stateA.collisionRadius ?? 0.25,
        stateB.collisionRadius ?? 0.25,
      ),
      obstacles: mergedObstacles,
      groundHeights: mergedGrounds,
      orientationCorrection: stateA.orientationCorrection
        .clone()
        .slerp(stateB.orientationCorrection, weight),
      fovMode: mixedFovModes ? "exact" : modeA,
      lens,
    };
  }

  function computeClearanceRadius(state) {
    const lensCam = camera.isPerspectiveCamera
      ? {
          isPerspectiveCamera: true,
          near: state.lens.near,
          fov: cameraFovForAspect(
            state.lens.fov,
            state.lens.aspect,
            state.fovMode ?? "auto",
          ),
          zoom: state.lens.zoom,
          aspect: state.lens.aspect,
        }
      : {
          isPerspectiveCamera: false,
          near: state.lens.near,
          zoom: state.lens.zoom,
        };
    return cameraClearanceRadius(lensCam, state.collisionRadius ?? 0.25);
  }

  function isClearPoint(point, boxes, grounds, radius = 0) {
    if (!point) return false;
    if (
      boxes.length &&
      clearCameraTravelFraction(point, point, boxes, radius) < 1
    )
      return false;
    if (grounds?.length) {
      const h = sampleGroundHeight(grounds, point.x, point.z);
      if (h !== null && point.y < h + radius - 1e-4) return false;
    }
    return true;
  }

  function destinationBlockedByFromCollision(fromState, destState) {
    if (!fromState.collision || destState.collision) return false;
    const boxes = fromState.obstacles ?? [];
    const grounds = fromState.groundHeights ?? [];
    if (!boxes.length && !grounds.length) return false;
    const radius = computeClearanceRadius({
      ...destState,
      collisionRadius: Math.max(
        fromState.collisionRadius ?? 0.25,
        destState.collisionRadius ?? 0.25,
      ),
    });
    const anchor = [
      destState.anchor,
      destState.pivot,
      ...(destState.hasLookAt ? [destState.lookAt] : []),
    ].find((pt) => isClearPoint(pt, boxes, grounds, 0));
    if (!anchor)
      return !isClearPoint(destState.position, boxes, grounds, radius);
    if (
      boxes.length &&
      clearCameraTravelFraction(anchor, destState.position, boxes, radius) < 1
    )
      return true;
    if (
      grounds.length &&
      clearTerrainTravelFraction(
        anchor,
        destState.position,
        grounds,
        radius,
        true,
      ) < 1
    )
      return true;
    return false;
  }

  function deoccludeBlend(next, stateA, stateB, weight = 0.5) {
    if (!next.collision) return;
    const blendObstacles = next.obstacles ?? [];
    const blendGround = next.groundHeights?.length ? next.groundHeights : null;
    if (!blendObstacles.length && !blendGround) return;
    const radius = computeClearanceRadius(next);
    const clearAnchor = (pt) =>
      isClearPoint(pt, blendObstacles, blendGround, 0);
    const eyeClear = (pt) =>
      isClearPoint(pt, blendObstacles, blendGround, radius);
    const preEye = next.position.clone();
    const anchor = [
      next.anchor,
      next.pivot,
      ...(next.hasLookAt ? [next.lookAt] : []),
    ].find(clearAnchor);
    if (!anchor) {
      if (!eyeClear(next.position)) {
        const candidates =
          weight >= 0.5
            ? [lastSafePosition, stateB?.position, stateA?.position]
            : [lastSafePosition, stateA?.position, stateB?.position];
        const safePos =
          candidates.find((pt) => pt && eyeClear(pt)) ??
          candidates.find((pt) => pt && clearAnchor(pt));
        if (safePos) next.position.copy(safePos);
      }
    } else {
      let safe = blendObstacles.length
        ? clearCameraTravelFraction(
            anchor,
            next.position,
            blendObstacles,
            radius,
          )
        : 1;
      if (blendGround) {
        safe = Math.min(
          safe,
          clearTerrainTravelFraction(
            anchor,
            next.position,
            blendGround,
            radius,
            true,
          ),
        );
      }
      if (safe < 1) next.position.lerpVectors(anchor, next.position, safe);
    }
    if (
      next.hasLookAt &&
      next.position.distanceToSquared(preEye) > 1e-8 &&
      next.position.distanceToSquared(next.lookAt) > 1e-8
    ) {
      reaimAfterDisplacement(
        preEye,
        next.position,
        next.lookAt,
        next.rotation,
        safeLookAtInto,
        1,
      );
    }
  }

  function write(next) {
    if (next.isManual) return;
    Object.assign(camera, next.lens);
    if (camera.isPerspectiveCamera) {
      camera.fov = cameraFovForAspect(
        next.lens.fov,
        camera.aspect,
        next.fovMode ?? "auto",
      );
    }
    lastWrittenNear = camera.near;
    lastWrittenFar = camera.far;
    lastWrittenZoom = camera.zoom;
    camera.position.copy(next.position);
    camera.quaternion.copy(next.rotation).multiply(next.orientationCorrection);
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
  }

  function evaluateCurrentPose() {
    if (!active) return null;
    const liveTo = readLiveState(active);
    if (!blend) return liveTo;
    const t = blend.elapsed / blend.duration;
    const weight = t * t * (3 - 2 * t);
    if (destinationBlockedByFromCollision(blend.from, liveTo)) {
      blend = null;
      return liveTo;
    }
    const blended = blendStates(blend.from, liveTo, weight);
    deoccludeBlend(blended, blend.from, liveTo, weight);
    return blended;
  }

  function render() {
    const next = evaluateCurrentPose();
    if (!next) return;
    const boxes = next.obstacles ?? [];
    const grounds = next.groundHeights ?? [];
    if (
      !next.collision ||
      isClearPoint(next.position, boxes, grounds, computeClearanceRadius(next))
    ) {
      lastSafePosition = next.position.clone();
    }
    write(next);
  }

  function switchTo(name, duration) {
    const destination = view(name);
    if (name === active && !blend) {
      if (duration <= 0) {
        destination.rig.update(0);
        write(readLiveState(active));
      }
      return;
    }
    const currentPose = active ? evaluateCurrentPose() : null;
    destination.rig.update(0);
    if (duration <= 0 || !currentPose) {
      active = name;
      blend = null;
      write(readLiveState(active));
      return;
    }
    const fromState = cloneState(currentPose);
    const destState = readLiveState(name);
    if (destinationBlockedByFromCollision(fromState, destState)) {
      active = name;
      blend = null;
      write(destState);
      return;
    }
    active = name;
    blend = { from: fromState, elapsed: 0, duration };
  }

  return {
    define(name, config = {}) {
      if (typeof name !== "string" || !name.trim() || views.has(name))
        throw new Error("Virtual camera names must be nonempty and unique");
      const { inputEnabled = true, ...rigOptions } = config;
      const virtualCamera = cameraTemplate.clone();
      const rig = createCameraRig(virtualCamera, rigOptions);
      const hook = getCameraDirectorHook(rig);
      hook.setSharedObstacles(obstacles);
      hook.setSharedGroundHeight(groundHeight);
      rig.resize(width, height);
      rig.snap();
      views.set(name, { camera: virtualCamera, rig, inputEnabled });
      if (!active) switchTo(name, 0);
      return rig;
    },
    get(name) {
      return views.get(name)?.rig;
    },
    activate(name, settings = {}) {
      const destination = view(name);
      if (Object.hasOwn(settings, "duration"))
        throw new Error('Camera activate() uses "transition", not "duration"');
      if (
        settings.inheritPosition !== undefined &&
        typeof settings.inheritPosition !== "boolean"
      )
        throw new Error("Camera inheritPosition must be boolean");
      const duration = seconds(settings.transition ?? defaultTransition);
      if (settings.inheritPosition && active && name !== active) {
        const currentPose = evaluateCurrentPose();
        if (currentPose) {
          getCameraDirectorHook(destination.rig).inheritPosition(
            currentPose.position,
            currentPose.rotation,
          );
        }
      }
      switchTo(name, duration);
    },
    cutTo(name) {
      const destination = view(name);
      lastSafePosition = null;
      destination.rig.snap();
      switchTo(name, 0);
    },
    update(dt) {
      seconds(dt);
      for (const [name, entry] of views.entries()) {
        const pauseRecentering = !(
          name === active &&
          entry.inputEnabled &&
          !blend
        );
        entry.rig.update(dt, { pauseRecentering });
      }
      if (blend) {
        blend.elapsed = Math.min(blend.duration, blend.elapsed + dt);
        if (blend.elapsed >= blend.duration) blend = null;
      }
      render();
    },
    resize(w, h) {
      if (!(Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0)) return;
      const oldAspect = width / height;
      const newAspect = w / h;
      if (blend) {
        const lens = blend.from.lens;
        if (camera.isPerspectiveCamera) {
          lens.aspect = newAspect;
        } else {
          const aspectScale =
            (blend.from.fovMode ?? "auto") === "exact"
              ? 1
              : Math.min(1, oldAspect) / Math.min(1, newAspect);
          const size = (lens.top - lens.bottom) * aspectScale;
          Object.assign(lens, {
            top: size / 2,
            bottom: -size / 2,
            left: (-size * newAspect) / 2,
            right: (size * newAspect) / 2,
          });
        }
      }
      width = w;
      height = h;
      for (const { rig } of views.values()) rig.resize(w, h);
      if (active && !blend && readLiveState(active).isManual) {
        if (camera.isPerspectiveCamera) {
          camera.aspect = newAspect;
          camera.updateProjectionMatrix();
        }
        return;
      }
      render();
    },
    warpTarget(delta) {
      let vec;
      if (Array.isArray(delta)) {
        if (delta.length !== 3 || delta.some((v) => !Number.isFinite(v)))
          throw new Error(
            "Camera warp delta must be a finite [x, y, z] or Vector3",
          );
        vec = new THREE.Vector3(delta[0], delta[1], delta[2]);
      } else if (
        delta &&
        typeof delta === "object" &&
        Number.isFinite(delta.x) &&
        Number.isFinite(delta.y) &&
        Number.isFinite(delta.z)
      ) {
        vec = new THREE.Vector3(delta.x, delta.y, delta.z);
      } else {
        throw new Error(
          "Camera warp delta must be a finite [x, y, z] or Vector3",
        );
      }
      for (const { rig } of views.values()) rig.warpTarget(vec);
      if (blend) {
        const tw = blend.from.trackingWeight ?? (blend.from.isFixed ? 0 : 1);
        const preEye = blend.from.position.clone().add(vec);
        if (tw > 0) blend.from.position.addScaledVector(vec, tw);
        blend.from.lookAt.add(vec);
        blend.from.pivot.add(vec);
        blend.from.anchor.add(vec);
        if (
          tw < 1 &&
          blend.from.hasLookAt &&
          blend.from.position.distanceToSquared(blend.from.lookAt) > 1e-8
        ) {
          reaimAfterDisplacement(
            preEye,
            blend.from.position,
            blend.from.lookAt,
            blend.from.rotation,
            safeLookAtInto,
            1,
          );
        }
      }
      if (lastSafePosition) lastSafePosition.add(vec);
      render();
    },
    setObstacles(boxes) {
      obstacles = boxes;
      for (const entry of views.values()) {
        getCameraDirectorHook(entry.rig).setSharedObstacles(boxes);
      }
    },
    setGroundHeight(fn) {
      if (fn != null && typeof fn !== "function")
        throw new Error("Camera groundHeight must be a function");
      groundHeight = fn ?? undefined;
      for (const entry of views.values()) {
        getCameraDirectorHook(entry.rig).setSharedGroundHeight(groundHeight);
      }
    },
    getAimRay() {
      return new THREE.Ray(
        camera.getWorldPosition(new THREE.Vector3()),
        camera.getWorldDirection(new THREE.Vector3()),
      );
    },
    get state() {
      return {
        active,
        transitioning: Boolean(blend),
        transitionProgress: blend ? blend.elapsed / blend.duration : 1,
        inputEnabled: Boolean(active && view(active).inputEnabled && !blend),
      };
    },
  };
}
