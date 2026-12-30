function number(value) {
  return typeof value === "number" && Number.isFinite(value);
}
function nonnegative(value) {
  return number(value) && value >= 0;
}
function vector(value, fallback) {
  if (value === undefined && fallback) return { x: 0, y: 0, z: 0 };
  if (!value || ![value.x, value.y, value.z].every(number))
    throw new TypeError("Invalid movement snapshot vector");
  return { x: value.x, y: value.y, z: value.z };
}
function freeze(value) {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

/**
 * Converts movement facts into animation parameters; never reads a Mesh or input.
 * Only speed and localVelocity are smoothed. Intent, vertical speed, acceleration,
 * modes and event sequences remain immediate. direction is atan2(local +X, local +Z),
 * not atan2(anatomical right, forward); with +Z forward anatomical right is -X.
 */
export function createMovementParameters({
  smoothingSeconds = 0.08,
  directionEpsilon = 0.02,
} = {}) {
  if (!nonnegative(smoothingSeconds) || !nonnegative(directionEpsilon))
    throw new TypeError("Invalid movement parameter settings");
  let previous = null;
  return Object.freeze({
    reset() {
      previous = null;
    },
    update(dt, snapshot) {
      if (
        !nonnegative(dt) ||
        dt > 60 ||
        !snapshot ||
        !number(snapshot.facingYaw) ||
        !["grounded", "airborne", "attached"].includes(snapshot.movementMode) ||
        (snapshot.activeMode !== undefined &&
          (typeof snapshot.activeMode !== "string" ||
            snapshot.activeMode.trim().length === 0))
      )
        throw new TypeError("Invalid movement parameter update");
      const velocity = vector(snapshot.velocity);
      const desired = vector(snapshot.desiredVelocity);
      const support = vector(snapshot.supportVelocity, true);
      const acceleration = vector(snapshot.acceleration, true);
      const sequences = {};
      for (const key of [
        "tick",
        "jumpSequence",
        "landingSequence",
        "teleportSequence",
      ]) {
        const value = snapshot[key] ?? 0;
        if (!Number.isSafeInteger(value) || value < 0)
          throw new TypeError("Invalid movement snapshot sequence");
        sequences[key] = value;
      }
      const grounded = snapshot.movementMode === "grounded";
      const relative = snapshot.relativeVelocity
        ? vector(snapshot.relativeVelocity)
        : {
            x: velocity.x - (grounded ? support.x : 0),
            y: velocity.y - (grounded ? support.y : 0),
            z: velocity.z - (grounded ? support.z : 0),
          };
      // Project onto the actual support plane: landing impact / floor correction
      // must not masquerade as locomotion, while walking uphill includes its rise.
      const normal = snapshot.groundNormal ?? { x: 0, y: 1, z: 0 };
      const length2 = normal.x ** 2 + normal.y ** 2 + normal.z ** 2;
      const dot =
        grounded && Number.isFinite(length2) && length2 > 0
          ? (relative.x * normal.x +
              relative.y * normal.y +
              relative.z * normal.z) /
            length2
          : 0;
      const projected = grounded && length2 > 0 && Number.isFinite(dot);
      const travel = projected
        ? {
            x: relative.x - dot * normal.x,
            y: relative.y - dot * normal.y,
            z: relative.z - dot * normal.z,
          }
        : relative;
      const rawSpeed = projected
        ? Math.hypot(travel.x, travel.y, travel.z)
        : Math.hypot(travel.x, travel.z);
      const targetSpeed = Math.hypot(desired.x, desired.z);
      const accelerationMagnitude = Math.hypot(
        acceleration.x,
        acceleration.y,
        acceleration.z,
      );
      if (
        ![
          relative.x,
          relative.y,
          relative.z,
          rawSpeed,
          targetSpeed,
          accelerationMagnitude,
        ].every(number)
      )
        throw new TypeError("Movement snapshot exceeds finite parameter range");
      const teleported =
        previous !== null &&
        sequences.teleportSequence !== previous.teleportSequence;
      const reset =
        previous === null ||
        teleported ||
        previous.activeMode !== (snapshot.activeMode ?? "walking");
      const alpha =
        reset || smoothingSeconds === 0
          ? 1
          : -Math.expm1(-dt / smoothingSeconds);
      const smooth = {};
      for (const axis of ["x", "y", "z"])
        smooth[axis] = reset
          ? travel[axis]
          : (1 - alpha) * previous.velocity[axis] + alpha * travel[axis];
      const speed = reset
        ? rawSpeed
        : previous.speed + alpha * (rawSpeed - previous.speed);
      const yaw = snapshot.facingYaw,
        sin = Math.sin(yaw),
        cos = Math.cos(yaw);
      const localVelocity = {
        x: cos * smooth.x - sin * smooth.z,
        y: smooth.y,
        z: sin * smooth.x + cos * smooth.z,
      };
      const direction =
        rawSpeed > directionEpsilon &&
        Math.hypot(localVelocity.x, localVelocity.z) > directionEpsilon
          ? Math.atan2(localVelocity.x, localVelocity.z)
          : reset
            ? 0
            : previous.direction;
      const reversing =
        desired.x * travel.x + desired.z * travel.z <
        -directionEpsilon * directionEpsilon;
      const result = freeze({
        ...sequences,
        activeMode: snapshot.activeMode ?? "walking",
        facingYaw: yaw,
        rawSpeed,
        speed,
        targetSpeed,
        localVelocity,
        direction,
        verticalSpeed: velocity.y,
        acceleration,
        accelerationMagnitude,
        grounded,
        airborne: snapshot.movementMode === "airborne",
        isAccelerating: !reversing && targetSpeed > rawSpeed + directionEpsilon,
        isBraking: reversing || targetSpeed + directionEpsilon < rawSpeed,
        jumped:
          previous !== null && sequences.jumpSequence > previous.jumpSequence,
        landed:
          previous !== null &&
          sequences.landingSequence > previous.landingSequence,
        teleported,
      });
      previous = {
        ...sequences,
        activeMode: result.activeMode,
        speed,
        velocity: smooth,
        direction,
      };
      return result;
    },
  });
}

/**
 * Starting BlendTree with normalized walk/run phase synchronization.
 * Authors own the final thresholds and may supply a discrete or hybrid graph.
 * Speed thresholds are gameplay mappings, not natural clip-speed calibration.
 */
export function createBasicLocomotionGraph({
  walkSpeed = 1.5,
  runSpeed = 4,
  blendSeconds = 0.15,
  syncGroup = "locomotion",
  landingRecovery = "responsive",
  landingMoveThreshold = 0.15,
  blendTree = true,
} = {}) {
  if (
    typeof blendTree !== "boolean" ||
    !number(walkSpeed) ||
    walkSpeed <= 0 ||
    !number(runSpeed) ||
    runSpeed <= walkSpeed ||
    !nonnegative(blendSeconds) ||
    !["responsive", "complete"].includes(landingRecovery) ||
    !nonnegative(landingMoveThreshold) ||
    (syncGroup !== null &&
      (typeof syncGroup !== "string" ||
        !/^[A-Za-z][A-Za-z0-9_.-]{0,127}$/.test(syncGroup)))
  )
    throw new TypeError("Invalid basic locomotion settings");
  const airborne = { parameter: "airborne", op: "eq", value: true };
  const grounded = { parameter: "grounded", op: "eq", value: true };
  const rising = { parameter: "verticalSpeed", op: "gt", value: 0 };
  const falling = { parameter: "verticalSpeed", op: "lte", value: 0 };
  const gait = syncGroup === null ? {} : { syncGroup };
  return freeze({
    initial: "grounded",
    fallbackClip: "idle",
    parameters: {
      activeMode: "walking",
      speed: 0,
      rawSpeed: 0,
      targetSpeed: 0,
      grounded: true,
      airborne: false,
      verticalSpeed: 0,
    },
    states: {
      grounded: blendTree
        ? {
            type: "blend1d",
            parameter: "speed",
            children: [
              { threshold: 0, clip: "idle" },
              { threshold: walkSpeed, clip: "walk", ...gait },
              { threshold: runSpeed, clip: "run", ...gait },
            ],
          }
        : { type: "clip", clip: "idle", loop: true },
      ...(!blendTree
        ? {
            walk: { type: "clip", clip: "walk", loop: true },
            run: { type: "clip", clip: "run", loop: true },
          }
        : {}),
      jump: { type: "clip", clip: "jump", loop: false },
      fall: { type: "clip", clip: "fall", loop: true },
      land: { type: "clip", clip: "land", loop: false },
    },
    transitions: [
      ...(!blendTree
        ? ["grounded", "walk", "run"].flatMap((from) =>
            [
              {
                from,
                to: "run",
                priority: 60,
                blendSeconds,
                conditions: [
                  grounded,
                  {
                    parameter: "speed",
                    op: "gte",
                    value: (walkSpeed + runSpeed) / 2 + 0.15,
                  },
                ],
              },
              {
                from,
                to: "walk",
                priority: 59,
                blendSeconds,
                conditions: [
                  grounded,
                  { parameter: "speed", op: "gt", value: 0.15 },
                  {
                    parameter: "speed",
                    op: "lt",
                    value:
                      (walkSpeed + runSpeed) / 2 -
                      (from === "run" ? 0.15 : -0.15),
                  },
                ],
              },
              {
                from,
                to: "grounded",
                priority: 58,
                blendSeconds,
                conditions: [
                  grounded,
                  { parameter: "speed", op: "lt", value: 0.08 },
                ],
              },
            ].filter((edge) => edge.from !== edge.to),
          )
        : []),
      {
        from: "*",
        to: "jump",
        priority: 100,
        blendSeconds,
        conditions: [airborne, rising],
      },
      {
        from: "*",
        to: "fall",
        priority: 90,
        blendSeconds,
        conditions: [airborne, falling],
      },
      {
        from: "jump",
        to: "land",
        priority: 80,
        blendSeconds,
        conditions: [grounded],
      },
      {
        from: "fall",
        to: "land",
        priority: 80,
        blendSeconds,
        conditions: [grounded],
      },
      // Landing presentation must not lock a capsule that is already moving.
      // Raw velocity and intent react immediately, unlike the smoothed blend speed.
      ...(landingRecovery === "responsive"
        ? ["rawSpeed", "targetSpeed"].map((parameter) => ({
            from: "land",
            to: "grounded",
            priority: 70,
            blendSeconds,
            conditions: [
              grounded,
              { parameter, op: "gt", value: landingMoveThreshold },
            ],
          }))
        : []),
      {
        from: "land",
        to: "grounded",
        blendSeconds,
        completed: true,
        conditions: [grounded],
      },
    ],
  });
}

/** Character-layer mapping. Each assembled character owns one mapper, without a tick of its own. */
export function createMovementAnimationInput({
  parameterSmoothingSeconds,
  parameterSmoothing,
} = {}) {
  if (
    parameterSmoothingSeconds !== undefined &&
    parameterSmoothing !== undefined
  )
    throw new TypeError(
      "Use parameterSmoothingSeconds or legacy parameterSmoothing, not both",
    );
  const mapper = createMovementParameters({
    smoothingSeconds: parameterSmoothingSeconds ?? parameterSmoothing ?? 0.08,
  });
  return (dt, snapshot) => {
    const parameters = mapper.update(dt, snapshot);
    return { tick: parameters.tick, parameters, reset: parameters.teleported };
  };
}
