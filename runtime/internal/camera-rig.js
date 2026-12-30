import * as THREE from "three";
import {
  createOrbitAxes,
  normalizeRecentering,
  shortestAngleDelta,
  validatePitchLimits,
  validateRecentering,
} from "./camera-axes.js";
import { createCameraDeoccluder } from "./camera-deoccluder.js";
import { createCameraEffects } from "./camera-effects.js";
import {
  cameraFovForAspect,
  reaimAfterDisplacement,
} from "./camera-internal.js";

/** Private WeakMap shared solely with `internal/camera-director.js`. */
const directorHooks = new WeakMap();
export function getCameraDirectorHook(rig) {
  return directorHooks.get(rig);
}

const CAMERA_PRESETS = Object.freeze({
  fixed: Object.freeze({
    body: "fixed",
    aim: "target",
    orbitFrame: false,
    autoScale: false,
    allowPlanarRotate: false,
    allowRotationDamping: false,
    allowRecenter: false,
    collision: false,
    fovMode: "exact",
    offset: Object.freeze([0, 5, 10]),
    height: 0,
    damping: 0.2,
  }),
  manual: Object.freeze({
    body: "manual",
    aim: "manual",
    orbitFrame: false,
    autoScale: false,
    allowPlanarRotate: false,
    allowRotationDamping: false,
    allowRecenter: false,
    collision: false,
    fovMode: "exact",
    offset: Object.freeze([0, 0, 0]),
    height: 0,
    damping: 0,
  }),
  follow: Object.freeze({
    body: "orbital",
    aim: "target",
    orbitFrame: true,
    autoScale: true,
    allowPlanarRotate: false,
    allowRotationDamping: true,
    allowRecenter: true,
    collision: true,
    fovMode: "auto",
    offset: Object.freeze([0, 1.4, 7]),
    height: 0,
    damping: 0.18,
    rotationDamping: 0.06,
  }),
  tps: Object.freeze({
    body: "tps",
    aim: "free",
    orbitFrame: true,
    autoScale: true,
    allowPlanarRotate: false,
    allowRotationDamping: false,
    allowRecenter: true,
    collision: true,
    fovMode: "auto",
    offset: Object.freeze([1.1, 0.15, 2.8]),
    height: 0,
    damping: 0,
    fov: 65,
  }),
  fps: Object.freeze({
    body: "fps",
    aim: "free",
    orbitFrame: true,
    autoScale: false,
    allowPlanarRotate: false,
    allowRotationDamping: false,
    allowRecenter: true,
    collision: false,
    fovMode: "auto",
    offset: Object.freeze([0, 0, 0]),
    height: 0,
    damping: 0,
    fov: 75,
  }),
  chase: Object.freeze({
    body: "chase",
    aim: "target",
    orbitFrame: false,
    autoScale: true,
    allowPlanarRotate: false,
    allowRotationDamping: true,
    allowRecenter: false,
    collision: true,
    fovMode: "auto",
    offset: Object.freeze([0, 2.5, 6]),
    height: 0,
    damping: 0.15,
    rotationDamping: 0.18,
  }),
  "top-down": Object.freeze({
    body: "planar",
    aim: "target",
    orbitFrame: false,
    autoScale: false,
    allowPlanarRotate: true,
    allowRotationDamping: true,
    allowRecenter: false,
    collision: false,
    fovMode: "auto",
    offset: Object.freeze([0, 12, 0.001]),
    height: 0,
    damping: 0.16,
    rotationDamping: 0.08,
  }),
  isometric: Object.freeze({
    body: "planar",
    aim: "target",
    orbitFrame: false,
    autoScale: false,
    allowPlanarRotate: true,
    allowRotationDamping: true,
    allowRecenter: false,
    collision: false,
    fovMode: "auto",
    offset: Object.freeze([8, 8, 8]),
    height: 0,
    damping: 0.18,
    rotationDamping: 0.08,
  }),
  "side-scroll": Object.freeze({
    body: "planar",
    aim: "target",
    orbitFrame: false,
    autoScale: false,
    allowPlanarRotate: false,
    allowRotationDamping: false,
    allowRecenter: false,
    collision: false,
    fovMode: "auto",
    offset: Object.freeze([0, 2, 12]),
    height: 1,
    damping: 0.18,
  }),
});

export function createCameraRig(camera, initial = {}) {
  if (!camera.isPerspectiveCamera && !camera.isOrthographicCamera)
    throw new Error("Camera rig requires a perspective or orthographic camera");

  const pivot = new THREE.Vector3();
  const trackingPoint = new THREE.Vector3();
  const laggedTrackingPoint = new THREE.Vector3();
  const followShift = new THREE.Vector3();
  const anchorDelta = new THREE.Vector3();
  const headingRotation = new THREE.Quaternion();
  const orbitRotation = new THREE.Quaternion();
  const previousPivot = new THREE.Vector3();
  const laggedPivot = new THREE.Vector3();
  const laggedAim = new THREE.Vector3();
  const velocity = new THREE.Vector3();
  const velStep = new THREE.Vector3();
  const followPosition = new THREE.Vector3().copy(camera.position);
  const physicalAnchor = new THREE.Vector3();
  const anchorBounds = new THREE.Box3();
  const desired = new THREE.Vector3();
  const aim = new THREE.Vector3();
  const rootInverse = new THREE.Matrix4();
  const relativeMatrix = new THREE.Matrix4();
  const localBounds = new THREE.Box3();
  const meshBounds = new THREE.Box3();
  const scale = new THREE.Vector3();
  const offset = new THREE.Vector3();
  const offsetProbe = new THREE.Vector3();
  const rotation = new THREE.Quaternion();
  const forward = new THREE.Vector3();
  const recenterDir = new THREE.Vector3();
  const recenterFrom = new THREE.Vector3();
  const recenterTo = new THREE.Vector3();
  const spherical = new THREE.Spherical();
  const velProbe = new THREE.Vector3();
  const lookDelta = new THREE.Vector3();
  const lookForward = new THREE.Vector3();
  const upVec = new THREE.Vector3();
  const polarPrevRight = new THREE.Vector3();
  const polarPrevUp = new THREE.Vector3();
  const polarProj = new THREE.Vector3();
  const polarWorldUp = new THREE.Vector3();
  const polarCross = new THREE.Vector3();
  const warpVec = new THREE.Vector3();
  const sightRay = new THREE.Ray();
  const sightDir = new THREE.Vector3();
  const sightHit = new THREE.Vector3();
  const orientationMatrix = new THREE.Matrix4();
  const idealRotation = new THREE.Quaternion();
  const viewAngles = new THREE.Euler(0, 0, 0, "YXZ");
  const basePosition = camera.position.clone();
  const cameraState = {
    rawOrientation: new THREE.Quaternion(),
    orientationCorrection: new THREE.Quaternion(),
  };

  const axes = createOrbitAxes();
  const deoccluder = createCameraDeoccluder();
  const effects = createCameraEffects();

  let obstacles = initial.obstacles ?? [];
  let groundHeight = initial.groundHeight ?? undefined;
  let sharedObstacles = [];
  let sharedGroundHeight;
  let hasCustomObstacles =
    Object.hasOwn(initial, "obstacles") && initial.obstacles !== undefined;
  let hasCustomGroundHeight =
    Object.hasOwn(initial, "groundHeight") &&
    initial.groundHeight !== undefined;
  let boundsCache = new WeakMap();
  let pivotInitialized = false;
  let trackingAim = false;
  let subjectAim = false;
  let aiming = false;
  let aimBlend = 0;
  let shoulder = 1;
  let shoulderBlend = 1;
  let subjectHeight = 2;
  let subjectSize = 2;
  const baseFov = camera.fov ?? 60;
  const baseSize = camera.isOrthographicCamera
    ? camera.top - camera.bottom
    : 12;

  let config;
  let descriptor = CAMERA_PRESETS.fixed;
  let ready = false;
  let polarHoldActive = false;
  let lastStepDt = 1 / 60;
  let preserveChaseYaw = false;
  let chaseYaw = Math.PI;
  let initialYaw = 0;
  let zoom = 1;
  let targetZoom = 1;
  let width = 16;
  let height = 9;

  function isShooter() {
    return descriptor.aim === "free";
  }
  function isOrbitCamera() {
    return descriptor.orbitFrame;
  }
  function validateNonnegativeFinite(value, label) {
    if (!Number.isFinite(value) || value < 0)
      throw new Error(`Camera ${label} must be finite and nonnegative`);
  }
  function validateGroundHeight(value) {
    if (value != null && typeof value !== "function")
      throw new Error("Camera groundHeight must be a function");
  }
  function isNumericTuple3(value) {
    return (
      Array.isArray(value) &&
      value.length === 3 &&
      typeof value[0] === "number" &&
      typeof value[1] === "number" &&
      typeof value[2] === "number" &&
      Number.isFinite(value[0]) &&
      Number.isFinite(value[1]) &&
      Number.isFinite(value[2])
    );
  }
  function isPlainCoordTarget(value) {
    return (
      value != null &&
      typeof value !== "function" &&
      !value.isObject3D &&
      (isNumericTuple3(value) ||
        (typeof value === "object" &&
          Number.isFinite(value.x) &&
          Number.isFinite(value.y) &&
          Number.isFinite(value.z)))
    );
  }
  function safeLookAtRotation(eye, targetPoint, outQuat) {
    lookDelta.subVectors(targetPoint, eye);
    const lenSq = lookDelta.lengthSq();
    if (lenSq <= 1e-8) return false;
    const invLen = 1 / Math.sqrt(lenSq);
    lookForward.copy(lookDelta).multiplyScalar(invLen);
    if (config?.preset === "top-down") {
      upVec.set(-Math.sin(axes.yaw), 0, -Math.cos(axes.yaw));
    } else {
      upVec.set(0, 1, 0);
    }
    const dotUp = lookForward.dot(upVec);
    const sinTheta = Math.sqrt(Math.max(0, 1 - Math.min(1, dotUp * dotUp)));
    if (ready && cameraState.rawOrientation.lengthSq() > 0.5) {
      if (sinTheta < 0.02 || polarHoldActive) {
        polarPrevRight.set(1, 0, 0).applyQuaternion(cameraState.rawOrientation);
        polarProj
          .copy(polarPrevRight)
          .addScaledVector(lookForward, -polarPrevRight.dot(lookForward));
        let hasPolarUp = false;
        if (polarProj.lengthSq() > 1e-8) {
          polarPrevUp
            .copy(polarProj)
            .normalize()
            .cross(lookForward)
            .normalize();
          hasPolarUp = true;
        } else {
          polarPrevUp.set(0, 1, 0).applyQuaternion(cameraState.rawOrientation);
          polarProj
            .copy(polarPrevUp)
            .addScaledVector(lookForward, -polarPrevUp.dot(lookForward));
          if (polarProj.lengthSq() > 1e-8) {
            polarPrevUp.copy(polarProj).normalize();
            hasPolarUp = true;
          }
        }
        if (hasPolarUp) {
          if (sinTheta < 0.02) {
            polarHoldActive = true;
            upVec.copy(polarPrevUp);
          } else {
            polarWorldUp
              .copy(upVec)
              .addScaledVector(lookForward, -dotUp)
              .normalize();
            polarCross.crossVectors(polarPrevUp, polarWorldUp);
            const rollErr = Math.atan2(
              polarCross.dot(lookForward),
              THREE.MathUtils.clamp(polarPrevUp.dot(polarWorldUp), -1, 1),
            );
            const maxStep = Math.max(0.04, lastStepDt * 4);
            if (Math.abs(rollErr) <= maxStep) {
              polarHoldActive = false;
            } else {
              const step = THREE.MathUtils.clamp(rollErr, -maxStep, maxStep);
              upVec.copy(polarPrevUp).applyAxisAngle(lookForward, step);
            }
          }
        }
      }
    } else if (sinTheta <= 1e-6) {
      const yaw = axes.yaw + (config?.headingOffset ?? 0);
      if (config?.preset === "top-down") {
        upVec.set(0, 1, 0);
      } else {
        polarProj.set(-Math.sin(yaw), 0, -Math.cos(yaw));
        polarProj.addScaledVector(lookForward, -polarProj.dot(lookForward));
        if (polarProj.lengthSq() > 1e-8) upVec.copy(polarProj).normalize();
        else upVec.set(0, 0, lookForward.y < 0 ? -1 : 1);
      }
    }
    orientationMatrix.lookAt(eye, targetPoint, upVec);
    outQuat.setFromRotationMatrix(orientationMatrix);
    return true;
  }

  function normalizePositionDamping(value, preset) {
    if (Array.isArray(value)) {
      if (
        value.length !== 3 ||
        value.some((v) => !Number.isFinite(v) || v < 0)
      ) {
        throw new Error(
          "Camera damping must be a nonnegative finite number or [x, y, z] tuple",
        );
      }
      return {
        damping: value[2],
        positionDamping: [value[0], value[1], value[2]],
        localDamping: true,
      };
    }
    if (!Number.isFinite(value) || value < 0) {
      throw new Error(
        "Camera damping must be a nonnegative finite number or [x, y, z] tuple",
      );
    }
    if (preset === "chase") {
      return {
        damping: value,
        positionDamping:
          value <= 0 ? [0, 0, 0] : [value * 0.15, value * 0.65, value],
        localDamping: true,
      };
    }
    return {
      damping: value,
      positionDamping: [value, value, value],
      localDamping: false,
    };
  }

  function dampVectorLocal(current, targetVec, basisYaw, dampingTuple, dt) {
    const backX = Math.sin(basisYaw);
    const backZ = Math.cos(basisYaw);
    const rightX = Math.cos(basisYaw);
    const rightZ = -Math.sin(basisYaw);
    const rawLagX = current.x - targetVec.x;
    const rawLagY = current.y - targetVec.y;
    const rawLagZ = current.z - targetVec.z;
    const [dx, dy, dz] = dampingTuple;
    const decayX = dx <= 0 ? 0 : Math.exp(-dt / dx);
    const decayY = dy <= 0 ? 0 : Math.exp(-dt / dy);
    const decayZ = dz <= 0 ? 0 : Math.exp(-dt / dz);
    const localLagRight = (rawLagX * rightX + rawLagZ * rightZ) * decayX;
    const localLagBack = (rawLagX * backX + rawLagZ * backZ) * decayZ;
    current.set(
      targetVec.x + localLagRight * rightX + localLagBack * backX,
      targetVec.y + rawLagY * decayY,
      targetVec.z + localLagRight * rightZ + localLagBack * backZ,
    );
  }

  function resolve(source) {
    return typeof source === "function" ? source() : source;
  }

  function hasInvertibleWorldMatrix(obj) {
    if (!obj?.isObject3D) return false;
    obj.updateWorldMatrix(true, false);
    const e = obj.matrixWorld.elements;
    for (let i = 0; i < 16; i++) {
      if (!Number.isFinite(e[i])) return false;
    }
    const sx = Math.hypot(e[0], e[1], e[2]);
    const sy = Math.hypot(e[4], e[5], e[6]);
    const sz = Math.hypot(e[8], e[9], e[10]);
    if (sx <= 1e-15 || sy <= 1e-15 || sz <= 1e-15) return false;
    const vol = sx * sy * sz;
    return (
      Number.isFinite(vol) &&
      vol > 0 &&
      Math.abs(obj.matrixWorld.determinant()) > 1e-9 * vol
    );
  }

  function safeWorldPosition(obj, out) {
    obj.updateWorldMatrix(true, false);
    const e = obj.matrixWorld.elements;
    const x = e[12];
    const y = e[13];
    const z = e[14];
    if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
      out.set(x, y, z);
    } else {
      out.set(0, 0, 0);
    }
  }

  function safeWorldQuaternion(obj, out) {
    if (!hasInvertibleWorldMatrix(obj)) {
      out.identity();
      return false;
    }
    obj.getWorldQuaternion(out);
    if (
      !Number.isFinite(out.x) ||
      !Number.isFinite(out.y) ||
      !Number.isFinite(out.z) ||
      !Number.isFinite(out.w) ||
      out.lengthSq() < 1e-8
    ) {
      out.identity();
      return false;
    }
    return true;
  }

  function safeWorldScale(obj, out) {
    out.set(1, 1, 1);
    if (!obj?.isObject3D) return;
    obj.updateWorldMatrix(true, false);
    const e = obj.matrixWorld.elements;
    const sx = Math.hypot(e[0], e[1], e[2]);
    const sy = Math.hypot(e[4], e[5], e[6]);
    const sz = Math.hypot(e[8], e[9], e[10]);
    if (Number.isFinite(sx) && Number.isFinite(sy) && Number.isFinite(sz)) {
      out.set(sx, sy, sz);
    }
  }

  function subjectBehindYaw(target) {
    if (!target?.isObject3D) return Math.PI;
    if (!safeWorldQuaternion(target, rotation)) return Math.PI;
    forward.set(0, 0, 1).applyQuaternion(rotation);
    if (Math.hypot(forward.x, forward.z) > 1e-8)
      return Math.atan2(-forward.x || 0, -forward.z || 0);
    return Math.PI;
  }

  function computePitchRange(nextConfig) {
    const custom = nextConfig.pitchLimits;
    if (nextConfig.preset === "follow") {
      const refOffset = nextConfig.offset ?? CAMERA_PRESETS.follow.offset;
      spherical.setFromVector3(offsetProbe.fromArray(refOffset));
      const phi0 = spherical.phi;
      const safeMinPhi = Math.min(0.08, phi0);
      const safeMaxPhi = Math.max(Math.PI - 0.08, phi0);
      const defaultMin = safeMinPhi - phi0;
      const defaultMax = Math.max(Math.PI * 0.68, phi0) - phi0;
      if (!custom) return [defaultMin, defaultMax];
      const lo = Math.max(safeMinPhi - phi0, custom[0]);
      const hi = Math.min(safeMaxPhi - phi0, custom[1]);
      return lo < hi ? [lo, hi] : [defaultMin, defaultMax];
    }
    if (nextConfig.preset === "tps" || nextConfig.preset === "fps") {
      if (!custom) return [-1.4, 1.4];
      const lo = Math.max(-1.55, Math.min(custom[0], 1.54));
      const hi = Math.min(1.55, Math.max(custom[1], lo + 0.01));
      return [lo, hi];
    }
    return [-1.4, 1.4];
  }

  function configure(rawOptions, reset = true, rawPatch = rawOptions) {
    const options = Object.fromEntries(
      Object.entries(rawOptions).filter(([, value]) => value !== undefined),
    );
    const preset = options.preset ?? "fixed";
    if (!Object.hasOwn(CAMERA_PRESETS, preset))
      throw new Error(`Unknown camera preset: ${preset}`);
    if (options.position !== undefined) {
      if (!isNumericTuple3(options.position))
        throw new Error("Camera position must be a finite [x, y, z] tuple");
    }
    if (options.yaw !== undefined && !Number.isFinite(options.yaw))
      throw new Error("Camera yaw must be finite");
    if (
      options.alignToTarget !== undefined &&
      typeof options.alignToTarget !== "boolean"
    )
      throw new Error("Camera alignToTarget must be boolean");
    if (options.height !== undefined && !Number.isFinite(options.height))
      throw new Error("Camera height must be finite");
    if (options.rotationDamping !== undefined)
      validateNonnegativeFinite(options.rotationDamping, "rotationDamping");
    if (options.groundHeight !== undefined)
      validateGroundHeight(options.groundHeight);
    if (
      options.collisionRadius !== undefined &&
      (!Number.isFinite(options.collisionRadius) ||
        options.collisionRadius <= 0)
    )
      throw new Error("Camera collisionRadius must be finite and positive");
    if (options.recoveryDamping !== undefined)
      validateNonnegativeFinite(options.recoveryDamping, "recoveryDamping");
    if (
      options.fov !== undefined &&
      (!Number.isFinite(options.fov) || options.fov <= 0)
    )
      throw new Error("Camera fov must be finite and positive");
    if (
      options.aimFov !== undefined &&
      (!Number.isFinite(options.aimFov) || options.aimFov <= 0)
    )
      throw new Error("Camera aimFov must be finite and positive");
    if (
      options.fovMode !== undefined &&
      options.fovMode !== "auto" &&
      options.fovMode !== "exact"
    )
      throw new Error('Camera fovMode must be "auto" or "exact"');
    if (
      options.near !== undefined &&
      (!Number.isFinite(options.near) || options.near <= 0)
    )
      throw new Error("Camera near must be finite and positive");
    if (
      options.far !== undefined &&
      (!Number.isFinite(options.far) || options.far <= 0)
    )
      throw new Error("Camera far must be finite and positive");
    if (options.near !== undefined || options.far !== undefined) {
      const effNear = options.near ?? camera.near;
      const effFar = options.far ?? camera.far;
      if (effNear >= effFar)
        throw new Error("Camera near must be less than far");
    }
    if (options.zoomDamping !== undefined)
      validateNonnegativeFinite(options.zoomDamping, "zoomDamping");
    if (
      options.viewSize !== undefined &&
      (!Number.isFinite(options.viewSize) || options.viewSize <= 0)
    )
      throw new Error("Camera viewSize must be finite and positive");
    if (
      options.shoulder !== undefined &&
      options.shoulder !== "left" &&
      options.shoulder !== "right"
    )
      throw new Error("Camera shoulder must be left or right");
    validateNonnegativeFinite(options.smoothingTime ?? 0.12, "smoothingTime");
    validateNonnegativeFinite(
      options.occlusionDamping ?? 0.06,
      "occlusionDamping",
    );
    if (options.pitchLimits !== undefined)
      validatePitchLimits(options.pitchLimits);
    validateRecentering(options.recentering);

    const presetMeta = CAMERA_PRESETS[preset];
    const dampingSpec = normalizePositionDamping(
      options.damping ?? presetMeta.damping ?? 0,
      preset,
    );
    const isExplicitZeroDamping =
      options.damping !== undefined &&
      dampingSpec.positionDamping.every((v) => v === 0);
    const defaultRotationDamping =
      preset === "chase" && isExplicitZeroDamping
        ? 0
        : (presetMeta.rotationDamping ?? 0);
    const defaultZoomDamping = isExplicitZeroDamping ? 0 : 0.12;

    const nextConfig = {
      collision: presetMeta.collision,
      collisionRadius: 0.25,
      recoveryDamping: 0.45,
      smoothingTime: 0.12,
      occlusionDamping: 0.06,
      zoomDamping: defaultZoomDamping,
      ...presetMeta,
      ...options,
      preset,
      fovMode: options.fovMode ?? presetMeta.fovMode ?? "auto",
      damping: dampingSpec.damping,
      positionDamping: dampingSpec.positionDamping,
      localDamping: dampingSpec.localDamping,
      rotationDamping: options.rotationDamping ?? defaultRotationDamping,
      recentering: normalizeRecentering(options.recentering),
      pitchLimits: options.pitchLimits ? [...options.pitchLimits] : undefined,
      autoOffset: options.offset == null,
      headingOffset:
        preset === "follow" && options.offset
          ? Math.atan2(options.offset[0], options.offset[2])
          : 0,
    };

    if (Object.hasOwn(rawPatch, "obstacles")) {
      if (rawPatch.obstacles === undefined) {
        hasCustomObstacles = false;
        obstacles = sharedObstacles;
      } else {
        hasCustomObstacles = true;
        obstacles = rawPatch.obstacles ?? [];
      }
    }
    if (Object.hasOwn(rawPatch, "groundHeight")) {
      if (rawPatch.groundHeight === undefined) {
        hasCustomGroundHeight = false;
        groundHeight = sharedGroundHeight;
      } else {
        hasCustomGroundHeight = true;
        groundHeight = rawPatch.groundHeight ?? undefined;
      }
    }
    nextConfig.obstacles = obstacles;
    nextConfig.groundHeight = groundHeight;
    config = nextConfig;
    descriptor = presetMeta;
    const [minPitch, maxPitch] = computePitchRange(config);
    axes.setPitchRange(minPitch, maxPitch);

    if (!reset) {
      if (!config.recentering.enabled) axes.cancelRecenter();
      return;
    }

    boundsCache = new WeakMap();
    velocity.set(0, 0, 0);
    pivotInitialized = false;
    polarHoldActive = false;
    preserveChaseYaw = false;
    chaseYaw = Math.PI;
    zoom = 1;
    targetZoom = 1;
    aiming = false;
    aimBlend = 0;
    shoulder = options.shoulder === "left" ? -1 : 1;
    shoulderBlend = shoulder;
    deoccluder.reset();
    effects.clear();

    let startYaw = 0;
    const target = resolve(config.follow ?? config.target);
    if (Number.isFinite(options.yaw)) {
      startYaw = options.yaw;
    } else if (isShooter()) {
      if (target?.isObject3D) startYaw = subjectBehindYaw(target);
    } else if (preset === "follow" && options.alignToTarget) {
      startYaw = subjectBehindYaw(target) - config.headingOffset;
    }
    initialYaw = startYaw;
    axes.reset(startYaw, 0);
  }

  function readPoint(target, point, delta) {
    if (target?.isObject3D) {
      safeWorldPosition(target, point);
      if (delta) {
        point.fromArray(delta).applyMatrix4(target.matrixWorld);
        if (
          !Number.isFinite(point.x) ||
          !Number.isFinite(point.y) ||
          !Number.isFinite(point.z)
        ) {
          safeWorldPosition(target, point);
          point.add(offset.fromArray(delta));
        }
      }
    } else if (isNumericTuple3(target)) {
      point.set(target[0], target[1], target[2]);
      if (delta) point.add(offset.fromArray(delta));
    } else {
      point.set(target?.x ?? 0, target?.y ?? 0, target?.z ?? 0);
      if (delta) point.add(offset.fromArray(delta));
    }
  }

  function readAnchor(target, point, delta) {
    if (!isOrbitCamera()) {
      readPoint(target, point, delta);
      return;
    }
    readPoint(target, point);
    if (delta) {
      anchorDelta.fromArray(delta).applyQuaternion(headingRotation);
      point.add(anchorDelta);
    }
  }

  function measure(target) {
    if (!target?.isObject3D) return null;
    if (boundsCache.has(target)) return boundsCache.get(target);
    if (!hasInvertibleWorldMatrix(target)) return null;
    rootInverse.copy(target.matrixWorld).invert();
    localBounds.makeEmpty();
    target.traverse((node) => {
      if (!node.isMesh || !node.visible || !node.geometry) return;
      if (!node.geometry.boundingBox) node.geometry.computeBoundingBox();
      if (!node.geometry.boundingBox || node.geometry.boundingBox.isEmpty())
        return;
      node.updateWorldMatrix(true, false);
      relativeMatrix.multiplyMatrices(rootInverse, node.matrixWorld);
      meshBounds.copy(node.geometry.boundingBox).applyMatrix4(relativeMatrix);
      localBounds.union(meshBounds);
    });
    const result = localBounds.isEmpty()
      ? null
      : {
          top: localBounds.max.y,
          height: Math.max(0.01, localBounds.max.y - localBounds.min.y),
          spanX: Math.max(0.01, localBounds.max.x - localBounds.min.x),
          spanZ: Math.max(0.01, localBounds.max.z - localBounds.min.z),
          reachX: Math.max(
            Math.abs(localBounds.min.x),
            Math.abs(localBounds.max.x),
          ),
          reachZ: Math.max(
            Math.abs(localBounds.min.z),
            Math.abs(localBounds.max.z),
          ),
        };
    if (result) boundsCache.set(target, result);
    return result;
  }

  function readHead(target, point) {
    const bounds = measure(target);
    if (bounds && hasInvertibleWorldMatrix(target)) {
      point
        .set(0, bounds.top - bounds.height * 0.15, 0)
        .applyMatrix4(target.matrixWorld);
    } else {
      readPoint(target, point);
      if (!bounds) point.y += 1.4;
    }
  }

  function resolveExplicitLookAt(outPoint) {
    const value = resolve(config.lookAt);
    if (value != null) {
      readAnchor(value, outPoint, config.lookAtOffset);
      return true;
    }
    return false;
  }

  function readAim(subject) {
    subjectAim = false;
    if (resolveExplicitLookAt(aim)) return true;
    subjectAim = true;
    if (isShooter()) {
      readPoint(subject, aim);
      if (!measure(subject)) aim.y += config.height;
      return false;
    }
    if (config.lookAtOffset) {
      readAnchor(subject, aim, config.lookAtOffset);
      return true;
    }
    if (descriptor.body === "orbital" || descriptor.body === "chase")
      readHead(subject, aim);
    else readPoint(subject, aim);
    if (!measure(subject)) aim.y += config.height;
    return true;
  }

  function readTarget() {
    const target = resolve(config.follow ?? config.target);
    readAnchor(target, pivot, config.followOffset);
    const followBounds = measure(target);
    if (config.follow == null && !config.followOffset && isOrbitCamera()) {
      if (followBounds && hasInvertibleWorldMatrix(target)) {
        const fromTop =
          descriptor.body === "fps"
            ? 0.08
            : descriptor.body === "tps"
              ? 0.1
              : 0.35;
        pivot
          .set(0, followBounds.top - followBounds.height * fromTop, 0)
          .applyMatrix4(target.matrixWorld);
      } else if (isShooter()) pivot.y += 1.6;
    }
    if (target?.isObject3D) safeWorldQuaternion(target, rotation);
    else rotation.identity();
    pivot.y += config.height;
    followShift.set(0, 0, 0);
    if (isOrbitCamera() && config.followOffset)
      followShift
        .fromArray(config.followOffset)
        .applyQuaternion(headingRotation);
    trackingPoint.copy(pivot).sub(followShift);

    const subject = resolve(config.target) ?? target;
    trackingAim = readAim(subject);
    const bounds = measure(subject);
    safeWorldScale(subject, scale);
    subjectHeight = bounds
      ? Math.max(0.02, bounds.height * Math.abs(scale.y))
      : 2;
    const horizScale = Math.hypot(scale.x, scale.z) * Math.SQRT1_2;
    const horizontalSpan = bounds
      ? Math.max(bounds.spanX, bounds.spanZ) * horizScale
      : 0;
    subjectSize = Math.max(subjectHeight, horizontalSpan * 0.55);
    const autoSize = descriptor.autoScale ? subjectSize / 2 : 1;
    const baseOffset =
      descriptor.body === "fixed"
        ? (config.position ?? config.offset ?? CAMERA_PRESETS.fixed.offset)
        : (config.offset ?? [0, 0, 0]);
    offset
      .fromArray(baseOffset)
      .multiplyScalar(descriptor.autoScale && config.autoOffset ? autoSize : 1);
    return subject;
  }

  function solveBody(dt) {
    switch (descriptor.body) {
      case "tps":
      case "fps": {
        orbitRotation.setFromEuler(
          viewAngles.set(axes.pitch, axes.yaw, 0, "YXZ"),
        );
        forward.set(0, 0, -1).applyQuaternion(orbitRotation);
        if (descriptor.body === "fps") offset.set(0, 0, 0);
        else {
          offset.x *= shoulderBlend * THREE.MathUtils.lerp(1, 0.45, aimBlend);
          offset.z *= THREE.MathUtils.lerp(1, 0.55, aimBlend);
          offset.multiplyScalar(zoom).applyQuaternion(orbitRotation);
        }
        return;
      }
      case "chase": {
        forward.set(0, 0, 1).applyQuaternion(rotation);
        const fLen = Math.hypot(forward.x, forward.z);
        if (fLen > 1e-8) {
          let targetChaseYaw = Math.atan2(-forward.x || 0, -forward.z || 0);
          const horizontalSpeed = Math.hypot(velocity.x, velocity.z);
          const forwardDot =
            (velocity.x * forward.x + velocity.z * forward.z) / fLen;
          if (ready && config.rotationDamping > 0 && horizontalSpeed > 2.5) {
            const forwardAlign = THREE.MathUtils.smoothstep(
              forwardDot / horizontalSpeed,
              0.2,
              0.6,
            );
            if (forwardAlign > 0) {
              const velYaw = Math.atan2(-velocity.x, -velocity.z);
              const speedWeight = THREE.MathUtils.clamp(
                (horizontalSpeed - 2.5) / 8,
                0,
                1,
              );
              targetChaseYaw +=
                shortestAngleDelta(targetChaseYaw, velYaw) *
                (speedWeight * forwardAlign * 0.35);
            }
          }
          if (!ready || config.rotationDamping <= 0) {
            chaseYaw = targetChaseYaw;
            preserveChaseYaw = false;
          } else if (dt > 0) {
            chaseYaw +=
              shortestAngleDelta(chaseYaw, targetChaseYaw) *
              -Math.expm1(-dt / config.rotationDamping);
            preserveChaseYaw = false;
          }
        }
        offset.applyAxisAngle(THREE.Object3D.DEFAULT_UP, chaseYaw);
        break;
      }
      case "orbital": {
        if (axes.yaw !== 0 || axes.pitch !== 0) {
          spherical.setFromVector3(offset);
          const minPhi = Math.min(0.08, spherical.phi);
          const maxPhi = Math.max(Math.PI - 0.08, spherical.phi);
          spherical.theta += axes.yaw;
          spherical.phi = THREE.MathUtils.clamp(
            spherical.phi + axes.pitch,
            minPhi,
            maxPhi,
          );
          offset.setFromSpherical(spherical);
        }
        break;
      }
      case "planar": {
        if (descriptor.allowPlanarRotate && axes.yaw !== 0) {
          offset.applyAxisAngle(THREE.Object3D.DEFAULT_UP, axes.yaw);
        }
        break;
      }
      default:
        break;
    }
    if (descriptor.body !== "fixed" && descriptor.body !== "manual")
      offset.multiplyScalar(zoom);
  }

  function solvePose(dt) {
    solveBody(dt);
    desired.copy(offset);
    if (descriptor.body !== "fixed") desired.add(pivot);
    if (!trackingAim) aim.copy(desired).addScaledVector(forward, 100);
    safeLookAtRotation(desired, aim, idealRotation);
  }

  function lensFov() {
    const normal = config.fov ?? baseFov;
    return isShooter()
      ? THREE.MathUtils.lerp(normal, config.aimFov ?? normal * 0.7, aimBlend)
      : normal;
  }

  function resize(w, h) {
    if (!(Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0)) return;
    width = w;
    height = h;
    const aspect = w / h;
    if (descriptor.body === "manual") {
      if (camera.isPerspectiveCamera) {
        camera.aspect = aspect;
        camera.updateProjectionMatrix();
      }
      return;
    }
    if (config.near !== undefined) camera.near = config.near;
    if (config.far !== undefined) camera.far = config.far;
    if (camera.isPerspectiveCamera) {
      camera.aspect = aspect;
      camera.fov = cameraFovForAspect(lensFov(), aspect, config.fovMode);
    } else {
      const aspectScale = config.fovMode === "exact" ? 1 : Math.min(1, aspect);
      const size = (config.viewSize ?? baseSize) / aspectScale;
      camera.left = (-size * aspect) / 2;
      camera.right = (size * aspect) / 2;
      camera.top = size / 2;
      camera.bottom = -size / 2;
    }
    camera.updateProjectionMatrix();
  }

  function actorBox(source, box) {
    const bounds = measure(source);
    if (bounds && hasInvertibleWorldMatrix(source)) {
      safeWorldPosition(source, box.min);
      box.max.copy(box.min);
      const radius = Math.hypot(
        bounds.reachX * source.scale.x,
        bounds.reachZ * source.scale.z,
      );
      const bottom = (bounds.top - bounds.height) * source.scale.y;
      const top = bounds.top * source.scale.y;
      const parent = source.parent?.matrixWorld.elements;
      const up = forward.set(0, 1, 0).applyQuaternion(source.quaternion);
      for (let i = 0; i < 3; i++) {
        const x = parent?.[i] ?? Number(i === 0);
        const y = parent?.[i + 4] ?? Number(i === 1);
        const z = parent?.[i + 8] ?? Number(i === 2);
        const axis = x * up.x + y * up.y + z * up.z;
        const radial =
          radius * Math.sqrt(Math.max(0, x * x + y * y + z * z - axis * axis));
        const origin = box.min.getComponent(i);
        box.min.setComponent(
          i,
          origin + Math.min(bottom * axis, top * axis) - radial,
        );
        box.max.setComponent(
          i,
          origin + Math.max(bottom * axis, top * axis) + radial,
        );
      }
    } else {
      readPoint(source, box.min);
      box.max.set(box.min.x + 0.35, box.min.y + 2, box.min.z + 0.35);
      box.min.x -= 0.35;
      box.min.z -= 0.35;
    }
  }

  function resolveRecenterState(subject) {
    const horizontalSpeed = Math.hypot(velocity.x, velocity.z);
    let movingForward = true;
    if (
      subject?.isObject3D &&
      horizontalSpeed > 0.1 &&
      safeWorldQuaternion(subject, rotation)
    ) {
      recenterDir.set(0, 0, 1).applyQuaternion(rotation);
      movingForward =
        velocity.x * recenterDir.x + velocity.z * recenterDir.z >=
        -0.25 * horizontalSpeed;
    }
    let allowAutoRecenter = true;
    if (config.recentering.whenMoving) {
      allowAutoRecenter = horizontalSpeed > 0.5 && movingForward;
    }
    let recenterYaw;
    if (config.recentering.target === "axis") {
      recenterYaw = config.recentering.yawTarget ?? initialYaw;
    } else if (config.recentering.target === "velocity") {
      if (horizontalSpeed > 0.8 && movingForward) {
        recenterYaw =
          Math.atan2(-velocity.x, -velocity.z) - config.headingOffset;
      } else {
        if (!movingForward) allowAutoRecenter = false;
        recenterYaw = subjectBehindYaw(subject) - config.headingOffset;
      }
    } else if (config.recentering.target === "lookAt") {
      if (resolveExplicitLookAt(recenterTo)) {
        readPoint(subject, recenterFrom);
        recenterDir.subVectors(recenterTo, recenterFrom);
        recenterYaw =
          Math.hypot(recenterDir.x, recenterDir.z) > 1e-8
            ? Math.atan2(-recenterDir.x || 0, -recenterDir.z || 0) -
              config.headingOffset
            : initialYaw;
      } else {
        recenterYaw = initialYaw;
      }
    } else {
      recenterYaw = subjectBehindYaw(subject) - config.headingOffset;
    }
    return { recenterYaw, allowAutoRecenter };
  }

  function update(dt, stepOptions) {
    if (!Number.isFinite(dt) || dt < 0)
      throw new Error("Camera dt must be finite and nonnegative");
    lastStepDt = dt;
    if (descriptor.body === "manual") {
      basePosition.copy(camera.position);
      cameraState.rawOrientation.copy(camera.quaternion);
      cameraState.orientationCorrection.identity();
      ready = true;
      return;
    }

    const preSubject = resolve(config.follow ?? config.target);
    readPoint(preSubject, velProbe);
    if (ready && pivotInitialized) {
      if (dt > 0) {
        velStep.copy(velProbe).sub(previousPivot).divideScalar(dt);
        velStep.y = 0;
        const slowing = velStep.lengthSq() < velocity.lengthSq();
        velocity.lerp(velStep, -Math.expm1(-dt / (slowing ? 0.05 : 0.15)));
        previousPivot.copy(velProbe);
      }
    } else {
      velocity.set(0, 0, 0);
      previousPivot.copy(velProbe);
      pivotInitialized = true;
    }

    const { recenterYaw, allowAutoRecenter } = resolveRecenterState(preSubject);
    axes.step(dt, {
      ready,
      allowDamping: descriptor.allowRotationDamping,
      damping: config.rotationDamping,
      recentering: config.recentering,
      recenterYaw,
      recenterPitch: config.recentering.pitchTarget ?? 0,
      allowRecenter: descriptor.allowRecenter,
      allowAutoRecenter,
      pauseRecentering: Boolean(stepOptions?.pauseRecentering),
    });
    headingRotation.setFromAxisAngle(
      THREE.Object3D.DEFAULT_UP,
      axes.yaw + config.headingOffset,
    );

    readTarget();
    if (isShooter()) {
      const nextBlend = !ready
        ? Number(aiming)
        : THREE.MathUtils.lerp(
            aimBlend,
            Number(aiming),
            -Math.expm1(-dt / 0.12),
          );
      if (nextBlend !== aimBlend) {
        aimBlend = nextBlend;
        resize(width, height);
      }
      shoulderBlend = !ready
        ? shoulder
        : dt > 0
          ? THREE.MathUtils.lerp(
              shoulderBlend,
              shoulder,
              -Math.expm1(-dt / 0.12),
            )
          : shoulderBlend;
    }

    if (!ready || config.zoomDamping <= 0) {
      zoom = targetZoom;
    } else if (dt > 0 && Math.abs(zoom - targetZoom) > 1e-6) {
      zoom = THREE.MathUtils.lerp(
        zoom,
        targetZoom,
        -Math.expm1(-dt / config.zoomDamping),
      );
      if (Math.abs(zoom - targetZoom) <= 1e-6) zoom = targetZoom;
    }

    solvePose(dt);

    // Translation & aim damping.
    if (!ready) {
      laggedTrackingPoint.copy(trackingPoint);
    } else if (config.localDamping) {
      const basisYaw =
        descriptor.body === "chase"
          ? chaseYaw
          : isOrbitCamera()
            ? axes.yaw + config.headingOffset
            : Math.hypot(offset.x, offset.z) > 1e-6
              ? Math.atan2(offset.x, offset.z)
              : 0;
      dampVectorLocal(
        laggedTrackingPoint,
        trackingPoint,
        basisYaw,
        config.positionDamping,
        dt,
      );
    } else {
      const alpha = config.damping <= 0 ? 1 : -Math.expm1(-dt / config.damping);
      laggedTrackingPoint.lerp(trackingPoint, alpha);
    }
    laggedPivot.copy(laggedTrackingPoint).add(followShift);

    if (ready && descriptor.body === "fixed") {
      const aimDamp =
        config.rotationDamping > 0 ? config.rotationDamping : config.damping;
      if (aimDamp <= 0) laggedAim.copy(aim);
      else if (dt > 0) laggedAim.lerp(aim, -Math.expm1(-dt / aimDamp));
    } else {
      laggedAim.copy(aim);
    }

    if (isOrbitCamera() || descriptor.body === "chase") {
      followPosition.copy(desired).add(laggedPivot).sub(pivot);
      const hasAnyDamping = config.localDamping
        ? config.positionDamping.some((value) => value > 0)
        : config.damping > 0;
      if (ready && hasAnyDamping) {
        const horizOffsetLen = Math.hypot(offset.x, offset.z);
        const minClearance = horizOffsetLen * 0.2;
        if (horizOffsetLen > 0.5 && minClearance > 0) {
          const toDampedX = laggedPivot.x - followPosition.x;
          const toDampedZ = laggedPivot.z - followPosition.z;
          const toDampedLen = Math.hypot(toDampedX, toDampedZ);
          if (toDampedLen > 1e-6) {
            const actualDeltaX = pivot.x - followPosition.x;
            const actualDeltaZ = pivot.z - followPosition.z;
            const signedDist =
              (actualDeltaX * toDampedX + actualDeltaZ * toDampedZ) /
              toDampedLen;
            if (signedDist < minClearance) {
              const relTargetX = pivot.x - laggedPivot.x;
              const relTargetZ = pivot.z - laggedPivot.z;
              const relLen = Math.hypot(relTargetX, relTargetZ);
              const dirX =
                relLen >= 0.01 ? relTargetX / relLen : -toDampedX / toDampedLen;
              const dirZ =
                relLen >= 0.01 ? relTargetZ / relLen : -toDampedZ / toDampedLen;
              const push = minClearance - signedDist;
              followPosition.x += dirX * push;
              followPosition.z += dirZ * push;
              laggedTrackingPoint.x += dirX * push;
              laggedTrackingPoint.z += dirZ * push;
              laggedPivot.copy(laggedTrackingPoint).add(followShift);
            }
          }
        }
      }
      if (trackingAim && (config.localDamping || !subjectAim)) {
        safeLookAtRotation(followPosition, laggedAim, idealRotation);
      } else if (!config.localDamping && subjectAim) {
        laggedAim.add(laggedPivot).sub(pivot);
      }
    } else {
      if (!ready) {
        followPosition.copy(desired);
      } else if (config.localDamping) {
        const basisYaw =
          descriptor.body === "planar" && Math.hypot(offset.x, offset.z) > 1e-6
            ? Math.atan2(offset.x, offset.z)
            : 0;
        dampVectorLocal(
          followPosition,
          desired,
          basisYaw,
          config.positionDamping,
          dt,
        );
      } else {
        const alpha =
          config.damping <= 0 ? 1 : -Math.expm1(-dt / config.damping);
        followPosition.lerp(desired, alpha);
      }
      if (descriptor.body === "planar") {
        if (subjectAim) {
          laggedAim.add(laggedPivot).sub(pivot);
          if (descriptor.allowPlanarRotate) {
            safeLookAtRotation(followPosition, laggedAim, idealRotation);
          }
        } else if (trackingAim) {
          safeLookAtRotation(followPosition, laggedAim, idealRotation);
        }
      } else if (descriptor.body === "fixed" && trackingAim) {
        safeLookAtRotation(followPosition, laggedAim, idealRotation);
      }
    }

    // Deoccluder & re-aim.
    cameraState.rawOrientation.copy(idealRotation);
    const anchorSource = resolve(config.follow ?? config.target);
    physicalAnchor.copy(laggedTrackingPoint);
    physicalAnchor.y = trackingAim ? laggedAim.y : laggedPivot.y;
    if (measure(anchorSource)) {
      actorBox(anchorSource, anchorBounds);
      const lagY = laggedTrackingPoint.y - trackingPoint.y;
      const minY = anchorBounds.min.y + lagY;
      const maxY = anchorBounds.max.y + lagY;
      const span = maxY - minY;
      if (span > 1e-4) {
        const topInset = descriptor.body === "fps" ? 0.08 : 0.1;
        physicalAnchor.y = THREE.MathUtils.clamp(
          physicalAnchor.y,
          minY + span * 0.15,
          maxY - span * topInset,
        );
      }
    }

    const usedOrigin = deoccluder.resolve({
      camera,
      config,
      obstacles,
      groundHeight,
      ready,
      dt,
      orbitCamera: isOrbitCamera(),
      subjectAim,
      trackingAim,
      followPosition,
      laggedAim,
      laggedPivot,
      pivot,
      physicalAnchor,
    });
    const hasOffset = (vec) =>
      Array.isArray(vec) && Math.hypot(vec[0], vec[1], vec[2]) > 1e-4;
    const offCenterAnchor =
      hasOffset(config.followOffset) || hasOffset(config.lookAtOffset);
    const originAtAim = usedOrigin.distanceToSquared(laggedAim) < 1e-8;
    if (
      trackingAim &&
      (!offCenterAnchor || originAtAim) &&
      camera.position.distanceToSquared(followPosition) > 1e-8 &&
      camera.position.distanceToSquared(laggedAim) > 1e-8
    ) {
      let reaimWeight = 1;
      if (!originAtAim) {
        const horizToAim = Math.hypot(
          laggedAim.x - camera.position.x,
          laggedAim.z - camera.position.z,
        );
        const anchorAimVert = Math.abs(laggedAim.y - usedOrigin.y);
        reaimWeight *= THREE.MathUtils.smoothstep(
          horizToAim,
          Math.max(0.1, anchorAimVert * 0.6),
          Math.max(0.35, anchorAimVert * 1.5),
        );
      }
      reaimAfterDisplacement(
        followPosition,
        camera.position,
        laggedAim,
        cameraState.rawOrientation,
        safeLookAtRotation,
        reaimWeight,
      );
    }

    camera.up.set(0, 1, 0);
    basePosition.copy(camera.position);
    effects.computeCorrection(dt, cameraState.orientationCorrection);
    camera.quaternion
      .copy(cameraState.rawOrientation)
      .multiply(cameraState.orientationCorrection);
    camera.updateMatrixWorld();
    ready = true;
  }

  configure(initial);
  resize(width, height);

  const rig = {
    update,
    resize,
    setAiming(value) {
      if (isShooter()) aiming = Boolean(value);
    },
    setShoulder(side) {
      if (side !== "left" && side !== "right")
        throw new Error("Camera shoulder must be left or right");
      shoulder = side === "left" ? -1 : 1;
    },
    getAimRay() {
      return new THREE.Ray(
        camera.getWorldPosition(new THREE.Vector3()),
        camera.getWorldDirection(new THREE.Vector3()),
      );
    },
    shake(name = "hit", options = {}) {
      effects.trigger(name, options);
    },
    stopShake() {
      effects.clear();
    },
    setObstacles(boxes) {
      hasCustomObstacles = true;
      obstacles = boxes;
      config.obstacles = obstacles;
    },
    getObstructingObstacles() {
      const blockedIndices = [];
      if (!obstacles.length) return blockedIndices;
      const dist = laggedAim.distanceTo(camera.position);
      if (dist <= 1e-6) return blockedIndices;
      sightDir.subVectors(camera.position, laggedAim).divideScalar(dist);
      sightRay.set(laggedAim, sightDir);
      const maxDistSq = dist * dist - 1e-4;
      for (let i = 0; i < obstacles.length; i++) {
        const box = obstacles[i];
        if (
          box.containsPoint(laggedAim) ||
          (sightRay.intersectBox(box, sightHit) &&
            sightHit.distanceToSquared(laggedAim) < maxDistSq)
        ) {
          blockedIndices.push(i);
        }
      }
      return blockedIndices;
    },
    setGroundHeight(fn) {
      validateGroundHeight(fn);
      hasCustomGroundHeight = true;
      groundHeight = fn ?? undefined;
      config.groundHeight = groundHeight;
    },
    recenter() {
      if (descriptor.allowRecenter) axes.triggerRecenter();
    },
    get lensFov() {
      return lensFov();
    },
    alignFreeAim(direction) {
      if (!isShooter())
        throw new Error("View alignment requires free-aim TPS or FPS");
      if (resolve(config.lookAt) != null)
        throw new Error(
          "View alignment requires free-aim TPS or FPS (clear lookAt before calling alignFreeAim)",
        );
      const horizontal = Math.hypot(direction.x, direction.z);
      if (
        !Number.isFinite(horizontal) ||
        !Number.isFinite(direction.y) ||
        !(horizontal || direction.y)
      )
        throw new Error("View direction must be finite and nonzero");
      const nextYaw =
        horizontal > 1e-8
          ? Math.atan2(-direction.x, -direction.z)
          : axes.targetYaw;
      const nextPitch = Math.atan2(direction.y, horizontal);
      axes.setAngles(nextYaw, nextPitch, true);
    },
    get state() {
      return {
        obstructed: deoccluder.obstructed,
        distance: camera.position.distanceTo(pivot),
        boomFraction: deoccluder.boomFraction,
        follow: pivot.toArray(),
        lookAt: aim.toArray(),
        position: camera.position.toArray(),
        yaw: axes.yaw,
        pitch: axes.pitch,
        zoom,
        lensFov: lensFov(),
        aiming,
        shoulder: shoulder === 1 ? "right" : "left",
        shaking: effects.active,
        recentering: axes.recenteringActive,
        viewDirection: new THREE.Vector3(0, 0, -1)
          .applyQuaternion(cameraState.rawOrientation)
          .toArray(),
      };
    },
    setTarget(target) {
      const prevEffective = config.follow ?? config.target;
      const bothPlainCoords =
        isPlainCoordTarget(prevEffective) && isPlainCoordTarget(target);
      const targetChanged =
        !bothPlainCoords &&
        (target !== config.target || config.follow !== undefined);
      config.target = target;
      config.follow = undefined;
      if (!bothPlainCoords) {
        boundsCache = new WeakMap();
        pivotInitialized = false;
        velocity.set(0, 0, 0);
      }
      if (targetChanged) {
        ready = false;
        deoccluder.reset();
      }
    },
    refreshTargetBounds() {
      boundsCache = new WeakMap();
    },
    setLookAt(target) {
      config.lookAt = target;
    },
    setOptions(options) {
      const prevEffectiveFollow = config.follow ?? config.target;
      const prevTarget = config.target;
      const targetPatched =
        Object.hasOwn(options, "target") && !Object.hasOwn(options, "follow");
      const fixedOffsetPatched =
        config.preset === "fixed" &&
        Object.hasOwn(options, "offset") &&
        !Object.hasOwn(options, "position");
      const next = {
        ...config,
        damping: config.localDamping ? config.positionDamping : config.damping,
        obstacles,
        groundHeight,
        offset: config.autoOffset ? undefined : config.offset,
        ...(targetPatched ? { follow: undefined } : {}),
        ...(fixedOffsetPatched ? { position: undefined } : {}),
        ...options,
        preset: config.preset,
      };
      configure(next, false, options);
      const nextEffectiveFollow = config.follow ?? config.target;
      const bothPlainCoords =
        isPlainCoordTarget(prevEffectiveFollow) &&
        isPlainCoordTarget(nextEffectiveFollow);
      const followSourceChanged =
        !bothPlainCoords &&
        (nextEffectiveFollow !== prevEffectiveFollow ||
          config.target !== prevTarget);
      if (
        !bothPlainCoords &&
        (Object.hasOwn(options, "target") || Object.hasOwn(options, "follow"))
      ) {
        boundsCache = new WeakMap();
        pivotInitialized = false;
        velocity.set(0, 0, 0);
        if (followSourceChanged) {
          ready = false;
          deoccluder.reset();
        }
      }
      if (Object.hasOwn(options, "shoulder"))
        shoulder = options.shoulder === "left" ? -1 : 1;
      resize(width, height);
    },
    setPreset(preset, options = {}) {
      configure(
        {
          target: config.target,
          ...(options.target === undefined ? { follow: config.follow } : {}),
          ...options,
          preset,
        },
        true,
        options,
      );
      resize(width, height);
    },
    rotate(deltaYaw, deltaPitch = 0) {
      if (
        !Number.isFinite(deltaYaw) ||
        !Number.isFinite(deltaPitch) ||
        (Math.abs(deltaYaw) < 1e-9 && Math.abs(deltaPitch) < 1e-9)
      )
        return;
      if (descriptor.body === "planar") {
        if (!descriptor.allowPlanarRotate || Math.abs(deltaYaw) < 1e-9) return;
        axes.rotate(
          deltaYaw,
          0,
          !descriptor.allowRotationDamping || config.rotationDamping === 0,
        );
        return;
      }
      if (!isOrbitCamera()) return;
      axes.rotate(
        deltaYaw,
        deltaPitch,
        !descriptor.allowRotationDamping || config.rotationDamping === 0,
      );
    },
    setOrbit(yaw, pitch, options = {}) {
      if (!Number.isFinite(yaw))
        throw new Error("Camera orbit yaw must be finite");
      if (pitch !== undefined && !Number.isFinite(pitch))
        throw new Error("Camera orbit pitch must be finite");
      const immediate = options?.snap ?? true;
      if (isOrbitCamera()) {
        axes.setAngles(yaw, pitch ?? axes.targetPitch, immediate);
      } else if (descriptor.allowPlanarRotate) {
        axes.setAngles(yaw, 0, immediate);
      } else if (descriptor.body === "chase") {
        chaseYaw = yaw;
        preserveChaseYaw = true;
      }
    },
    alignToTarget(options = {}) {
      const target = resolve(config.follow ?? config.target);
      const behindYaw = subjectBehindYaw(target);
      const immediate = options?.snap ?? true;
      const nextPitch = options?.resetPitch ? 0 : axes.targetPitch;
      if (descriptor.body === "orbital") {
        axes.setAngles(behindYaw - config.headingOffset, nextPitch, immediate);
      } else if (isShooter()) {
        axes.setAngles(behindYaw, nextPitch, immediate);
      } else if (descriptor.body === "chase") {
        if (immediate) {
          chaseYaw = behindYaw;
          preserveChaseYaw = false;
        } else {
          preserveChaseYaw = true;
        }
      }
    },
    warpTarget(delta) {
      if (isNumericTuple3(delta)) {
        warpVec.fromArray(delta);
      } else if (
        delta &&
        typeof delta === "object" &&
        Number.isFinite(delta.x) &&
        Number.isFinite(delta.y) &&
        Number.isFinite(delta.z)
      ) {
        warpVec.set(delta.x, delta.y, delta.z);
      } else {
        throw new Error(
          "Camera warp delta must be a finite [x, y, z] or Vector3",
        );
      }
      if (descriptor.body === "manual") return;
      previousPivot.add(warpVec);
      pivot.add(warpVec);
      trackingPoint.add(warpVec);
      laggedTrackingPoint.add(warpVec);
      laggedPivot.add(warpVec);
      aim.add(warpVec);
      laggedAim.add(warpVec);
      physicalAnchor.add(warpVec);
      if (descriptor.body !== "fixed") {
        followPosition.add(warpVec);
        desired.add(warpVec);
        basePosition.add(warpVec);
        camera.position.add(warpVec);
      } else if (trackingAim) {
        safeLookAtRotation(camera.position, laggedAim, idealRotation);
        cameraState.rawOrientation.copy(idealRotation);
        camera.quaternion
          .copy(cameraState.rawOrientation)
          .multiply(cameraState.orientationCorrection);
      }
      camera.updateMatrixWorld();
    },
    setZoom(value, options = {}) {
      if (!Number.isFinite(value)) return;
      const clamped = THREE.MathUtils.clamp(value, 0.25, 4);
      targetZoom = clamped;
      if (options?.snap || !ready || config.zoomDamping <= 0) {
        zoom = clamped;
      }
    },
    snap() {
      if (descriptor.body === "manual") {
        update(0);
        return;
      }
      ready = false;
      polarHoldActive = false;
      preserveChaseYaw = false;
      pivotInitialized = false;
      shoulderBlend = shoulder;
      zoom = targetZoom;
      velocity.set(0, 0, 0);
      axes.cancelRecenter();
      effects.clear();
      update(0);
    },
  };

  directorHooks.set(rig, {
    setSharedObstacles(boxes) {
      sharedObstacles = boxes;
      if (!hasCustomObstacles) {
        obstacles = boxes;
        config.obstacles = obstacles;
      }
    },
    setSharedGroundHeight(fn) {
      sharedGroundHeight = fn;
      if (!hasCustomGroundHeight) {
        groundHeight = fn;
        config.groundHeight = groundHeight;
      }
    },
    getBlendState() {
      const hasTrackingTarget = Boolean(config.follow ?? config.target);
      const fixedWithoutTarget =
        descriptor.body === "fixed" && !hasTrackingTarget;
      const blendPoint = fixedWithoutTarget
        ? (trackingAim ? laggedAim : basePosition).clone()
        : null;
      return {
        position: basePosition.clone(),
        rotation: cameraState.rawOrientation.clone(),
        lookAt: laggedAim.clone(),
        hasLookAt: trackingAim,
        isFixed: descriptor.body === "fixed",
        isManual: descriptor.body === "manual",
        trackingWeight:
          descriptor.body === "fixed" || descriptor.body === "manual" ? 0 : 1,
        pivot: blendPoint ? blendPoint.clone() : laggedPivot.clone(),
        anchor: blendPoint ?? physicalAnchor.clone(),
        collision: Boolean(config.collision),
        collisionRadius: config.collisionRadius,
        obstacles,
        groundHeight,
        orientationCorrection: cameraState.orientationCorrection.clone(),
        lensFov: lensFov(),
        fovMode: config.fovMode,
        near: config.near,
        far: config.far,
        camera,
      };
    },
    inheritPosition(worldPos, worldRot) {
      if (descriptor.body === "manual") return;
      readTarget();
      const dx = worldPos.x - trackingPoint.x;
      const dy = worldPos.y - pivot.y;
      const dz = worldPos.z - trackingPoint.z;
      const horiz = Math.hypot(dx, dz);
      if (descriptor.body === "orbital") {
        const refOffset = config.offset ?? CAMERA_PRESETS.follow.offset;
        spherical.setFromVector3(offsetProbe.fromArray(refOffset));
        const phi0 = spherical.phi;
        spherical.setFromVector3(offsetProbe.set(dx, dy, dz));
        const inferredPitch = spherical.phi - phi0;
        const localOffX = config.followOffset ? config.followOffset[0] : 0;
        const localOffZ = config.followOffset ? config.followOffset[2] : 0;
        const lateralHeading =
          Math.abs(localOffX) > 1e-6 || Math.abs(localOffZ) > 1e-6
            ? Math.atan2(
                localOffX,
                Math.hypot(refOffset[0], refOffset[2]) * zoom + localOffZ,
              )
            : 0;
        const inferredYaw =
          horiz > 1e-4
            ? Math.atan2(dx, dz) - config.headingOffset - lateralHeading
            : axes.yaw;
        axes.setAngles(inferredYaw, inferredPitch, true);
      } else if (isShooter() && worldRot) {
        forward.set(0, 0, -1).applyQuaternion(worldRot);
        const h = Math.hypot(forward.x, forward.z);
        const nextYaw =
          h > 1e-8 ? Math.atan2(-forward.x, -forward.z) : axes.yaw;
        const nextPitch = Math.atan2(forward.y, h);
        axes.setAngles(nextYaw, nextPitch, true);
      } else if (descriptor.body === "chase" && horiz > 1e-4) {
        const baseHoriz = Math.hypot(offset.x, offset.z);
        const offsetYaw = baseHoriz > 1e-6 ? Math.atan2(offset.x, offset.z) : 0;
        chaseYaw = Math.atan2(dx, dz) - offsetYaw;
        preserveChaseYaw = true;
      }
      ready = false;
      pivotInitialized = false;
      velocity.set(0, 0, 0);
      deoccluder.reset();
    },
  });

  return rig;
}
