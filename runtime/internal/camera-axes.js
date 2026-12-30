import * as THREE from "three";

const DEFAULT_RECENTERING = Object.freeze({
  enabled: false,
  wait: 1.5,
  time: 0.6,
  target: "target",
  yawTarget: undefined,
  pitch: false,
  pitchTarget: 0,
  whenMoving: false,
});

const RECENTER_TARGETS = new Set(["target", "axis", "lookAt", "velocity"]);

/** Validate and normalize `pitchLimits: [min, max]`. */
export function validatePitchLimits(limits) {
  if (
    !Array.isArray(limits) ||
    limits.length !== 2 ||
    !Number.isFinite(limits[0]) ||
    !Number.isFinite(limits[1]) ||
    limits[0] >= limits[1]
  ) {
    throw new Error(
      "Camera pitchLimits must be a [min, max] pair with min < max",
    );
  }
  return [limits[0], limits[1]];
}

/** Validate and normalize Cinemachine-style `recentering` settings. */
export function normalizeRecentering(value) {
  if (value == null || value === false) return { ...DEFAULT_RECENTERING };
  if (value === true) return { ...DEFAULT_RECENTERING, enabled: true };
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error(
      "Camera recentering must be a boolean or an options object",
    );
  }
  const enabled = value.enabled ?? true;
  if (typeof enabled !== "boolean")
    throw new Error("Camera recentering.enabled must be boolean");
  const wait = value.wait ?? DEFAULT_RECENTERING.wait;
  if (!Number.isFinite(wait) || wait < 0)
    throw new Error("Camera recentering.wait must be finite and nonnegative");
  const time = value.time ?? DEFAULT_RECENTERING.time;
  if (!Number.isFinite(time) || time < 0)
    throw new Error("Camera recentering.time must be finite and nonnegative");
  const target = value.target ?? DEFAULT_RECENTERING.target;
  if (!RECENTER_TARGETS.has(target))
    throw new Error(
      'Camera recentering.target must be "target", "axis", "lookAt", or "velocity"',
    );
  const yawTarget = value.yawTarget;
  if (yawTarget !== undefined && !Number.isFinite(yawTarget))
    throw new Error("Camera recentering.yawTarget must be finite");
  const pitch = value.pitch ?? DEFAULT_RECENTERING.pitch;
  if (typeof pitch !== "boolean")
    throw new Error("Camera recentering.pitch must be boolean");
  const pitchTarget = value.pitchTarget ?? DEFAULT_RECENTERING.pitchTarget;
  if (!Number.isFinite(pitchTarget))
    throw new Error("Camera recentering.pitchTarget must be finite");
  const whenMoving = value.whenMoving ?? DEFAULT_RECENTERING.whenMoving;
  if (typeof whenMoving !== "boolean")
    throw new Error("Camera recentering.whenMoving must be boolean");
  return {
    enabled,
    wait,
    time,
    target,
    yawTarget,
    pitch,
    pitchTarget,
    whenMoving,
  };
}

/** SmoothDamp modeled after Unity Mathf.SmoothDamp (InputAxis.cs). */
function smoothDamp(current, target, vel, smoothTime, dt) {
  if (smoothTime <= 1e-4) {
    vel.v = 0;
    return target;
  }
  const omega = 2 / smoothTime;
  const x = omega * dt;
  const exp = 1 / (1 + x + 0.48 * x * x + 0.235 * x * x * x);
  const change = current - target;
  const temp = (vel.v + omega * change) * dt;
  vel.v = (vel.v - omega * temp) * exp;
  let output = target + (change + temp) * exp;
  if (target - current > 0 === output > target) {
    output = target;
    vel.v = 0;
  }
  return output;
}

/** Validate `recentering` without altering behavior when omitted. */
export function validateRecentering(value) {
  return normalizeRecentering(value);
}

/** Shortest signed angular delta from `from` to `to` in [-pi, pi]. */
export function shortestAngleDelta(from, to) {
  return Math.atan2(Math.sin(to - from), Math.cos(to - from));
}

/**
 * Orbit input axis controller modeled after Unity Cinemachine `InputAxis`:
 * owns unwrapped `yaw`, range-clamped `pitch`, parameter easing, and
 * idle recentering without coupling to Three.js objects or collision.
 */
export function createOrbitAxes() {
  let yaw = 0;
  let pitch = 0;
  let targetYaw = 0;
  let targetPitch = 0;
  let minPitch = -1;
  let maxPitch = 1;
  let idleTime = 0;
  let recenteringActive = false;
  let forceRecenter = false;
  let wasPaused = false;
  let inputThisFrame = false;
  const yawRecenterVel = { v: 0 };
  const pitchRecenterVel = { v: 0 };

  const clampPitch = (value) =>
    THREE.MathUtils.clamp(value, minPitch, maxPitch);

  return {
    get yaw() {
      return yaw;
    },
    get pitch() {
      return pitch;
    },
    get targetYaw() {
      return targetYaw;
    },
    get targetPitch() {
      return targetPitch;
    },
    get minPitch() {
      return minPitch;
    },
    get maxPitch() {
      return maxPitch;
    },
    get recenteringActive() {
      return recenteringActive;
    },
    setPitchRange(min, max) {
      minPitch = min;
      maxPitch = max;
      targetPitch = clampPitch(targetPitch);
      pitch = clampPitch(pitch);
    },
    reset(initialYaw = 0, initialPitch = 0) {
      yaw = targetYaw = initialYaw;
      pitch = targetPitch = clampPitch(initialPitch);
      idleTime = 0;
      recenteringActive = false;
      forceRecenter = false;
      wasPaused = false;
      inputThisFrame = false;
      yawRecenterVel.v = 0;
      pitchRecenterVel.v = 0;
    },
    setAngles(nextYaw, nextPitch, snap = true) {
      targetYaw = snap ? nextYaw : yaw + shortestAngleDelta(yaw, nextYaw);
      targetPitch = clampPitch(nextPitch);
      idleTime = 0;
      recenteringActive = false;
      forceRecenter = false;
      inputThisFrame = false;
      yawRecenterVel.v = 0;
      pitchRecenterVel.v = 0;
      if (snap) {
        yaw = targetYaw;
        pitch = targetPitch;
      }
    },
    rotate(deltaYaw, deltaPitch, immediate = false) {
      if (Math.abs(deltaYaw) < 1e-9 && Math.abs(deltaPitch) < 1e-9) return;
      targetYaw += deltaYaw;
      targetPitch = clampPitch(targetPitch + deltaPitch);
      idleTime = 0;
      recenteringActive = false;
      forceRecenter = false;
      inputThisFrame = true;
      yawRecenterVel.v = 0;
      pitchRecenterVel.v = 0;
      if (immediate) {
        yaw = targetYaw;
        pitch = targetPitch;
      }
    },
    triggerRecenter() {
      forceRecenter = true;
    },
    cancelRecenter() {
      idleTime = 0;
      recenteringActive = false;
      forceRecenter = false;
      yawRecenterVel.v = 0;
      pitchRecenterVel.v = 0;
    },
    finishEasing() {
      yaw = targetYaw;
      pitch = targetPitch;
      yawRecenterVel.v = 0;
      pitchRecenterVel.v = 0;
    },
    step(
      dt,
      {
        ready,
        allowDamping,
        damping,
        recentering,
        recenterYaw,
        recenterPitch = 0,
        allowRecenter = true,
        allowAutoRecenter = true,
        pauseRecentering = false,
      },
    ) {
      const hadInput = inputThisFrame;
      inputThisFrame = false;
      const easingInput =
        Math.abs(targetYaw - yaw) > 1e-4 ||
        Math.abs(targetPitch - pitch) > 1e-4;
      if (pauseRecentering) {
        if (!wasPaused) {
          idleTime = 0;
          forceRecenter = false;
          yawRecenterVel.v = 0;
          pitchRecenterVel.v = 0;
        }
        wasPaused = true;
        recenteringActive = false;
      } else {
        wasPaused = false;
        if (
          allowRecenter &&
          ready &&
          dt > 0 &&
          (forceRecenter ||
            (!hadInput &&
              !easingInput &&
              recentering.enabled &&
              allowAutoRecenter))
        ) {
          if (allowAutoRecenter && !hadInput && !easingInput) idleTime += dt;
          if (forceRecenter || idleTime >= recentering.wait) {
            const yawDelta = shortestAngleDelta(yaw, recenterYaw);
            const destYaw = yaw + yawDelta;
            const destPitch = clampPitch(recenterPitch);
            const pitchDelta = recentering.pitch ? destPitch - pitch : 0;
            if (Math.abs(yawDelta) < 1e-5 && Math.abs(pitchDelta) < 1e-5) {
              yaw = targetYaw = destYaw;
              if (recentering.pitch) pitch = targetPitch = destPitch;
              forceRecenter = false;
              recenteringActive = false;
              yawRecenterVel.v = 0;
              pitchRecenterVel.v = 0;
            } else {
              recenteringActive = true;
              const smoothTime = recentering.time * 0.5;
              yaw = smoothDamp(yaw, destYaw, yawRecenterVel, smoothTime, dt);
              targetYaw = yaw;
              if (recentering.pitch) {
                pitch = smoothDamp(
                  pitch,
                  destPitch,
                  pitchRecenterVel,
                  smoothTime,
                  dt,
                );
                targetPitch = pitch;
              }
              if (
                Math.abs(destYaw - yaw) < 1e-5 &&
                (!recentering.pitch || Math.abs(destPitch - pitch) < 1e-5)
              ) {
                yaw = targetYaw = destYaw;
                if (recentering.pitch) pitch = targetPitch = destPitch;
                forceRecenter = false;
                recenteringActive = false;
                yawRecenterVel.v = 0;
                pitchRecenterVel.v = 0;
              }
            }
          } else {
            recenteringActive = false;
            yawRecenterVel.v = 0;
            pitchRecenterVel.v = 0;
          }
        } else {
          recenteringActive = false;
          yawRecenterVel.v = 0;
          pitchRecenterVel.v = 0;
          if (!allowRecenter) {
            idleTime = 0;
            forceRecenter = false;
          }
        }
      }

      const orbitAlpha =
        !ready || !allowDamping || damping === 0
          ? 1
          : -Math.expm1(-dt / damping);
      yaw += (targetYaw - yaw) * orbitAlpha;
      pitch += (targetPitch - pitch) * orbitAlpha;
      if (
        Math.max(Math.abs(targetYaw - yaw), Math.abs(targetPitch - pitch)) <
        1e-7
      ) {
        yaw = targetYaw;
        pitch = targetPitch;
      }
    },
  };
}
