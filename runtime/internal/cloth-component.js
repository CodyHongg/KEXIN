import { Frustum, Matrix4, Sphere, Vector3 } from "three";
import { createClothRig } from "./cloth-rig.js";
import { Component } from "./entity.js";

const VALID_FABRICS = new Set(["auto", "light", "medium", "heavy"]);
const VALID_INTENSITIES = new Set(["subtle", "standard", "lively", "dramatic"]);
const VALID_LODS = new Set(["auto", "full", "half", "off"]);
const VALID_WIND_MODES = new Set(["global", "custom", "none"]);
const VALID_ROLES = new Set([
  "none",
  "cape",
  "shawl",
  "skirt",
  "coat-tail",
  "sleeve",
  "sash",
  "apron",
  "tabard",
  "hair",
]);

const DEFAULT_AMBIENT_WIND = Object.freeze({
  strength: 0.55,
  speed: 3,
  noiseScale: 0.25,
  direction: Object.freeze([1, 0.3]),
});

function detectRenderTier() {
  try {
    const forced =
      typeof location === "object" && location
        ? new URLSearchParams(location.search || "").get("mode")
        : null;
    if (forced === "mobile" || forced === "pc") return forced;
    if (
      typeof matchMedia === "function" &&
      matchMedia("(pointer: coarse)").matches
    ) {
      return "mobile";
    }
  } catch {}
  return "pc";
}

function isUrlClothDisabled() {
  try {
    if (typeof location !== "object" || !location) return false;
    const flag = new URLSearchParams(location.search || "").get("cloth");
    return flag === "off" || flag === "false" || flag === "0";
  } catch {
    return false;
  }
}

export function getTierClothDefaults(tier = detectRenderTier()) {
  if (tier === "mobile") {
    return Object.freeze({
      tier: "mobile",
      lodDistances: Object.freeze({ half: 8, off: 18, hysteresis: 1.5 }),
      maxActiveCharacters: 4,
      maxFullLodCharacters: 1,
      maxFrameBudgetMs: 1.5,
    });
  }
  return Object.freeze({
    tier: "pc",
    lodDistances: Object.freeze({ half: 12, off: 26, hysteresis: 1.5 }),
    maxActiveCharacters: 6,
    maxFullLodCharacters: 2,
    maxFrameBudgetMs: 2.5,
  });
}

function clampNum(value, min, max, fallback) {
  return Number.isFinite(value)
    ? Math.min(max, Math.max(min, value))
    : fallback;
}

function normalizeWind(input, fallback) {
  if (input === undefined) return fallback;
  if (input === false || input === "none") {
    return Object.freeze({ mode: "none", strength: 0, flutter: 0 });
  }
  if (input === true || input === "global") {
    return Object.freeze({
      mode: "global",
      strength: 1,
      flutter: 1,
    });
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError(
      "Cloth wind option must be 'global', 'none', or an object",
    );
  }
  const mode = input.mode ?? fallback?.mode ?? "global";
  if (!VALID_WIND_MODES.has(mode)) {
    throw new TypeError(`Invalid cloth wind mode: ${String(mode)}`);
  }
  let direction = fallback?.direction ?? [1, 0.3];
  if (input.direction !== undefined) {
    if (
      !Array.isArray(input.direction) ||
      input.direction.length !== 2 ||
      !input.direction.every(Number.isFinite) ||
      Math.hypot(input.direction[0], input.direction[1]) <= 1e-8
    ) {
      throw new TypeError(
        "Cloth wind direction must be a non-zero [x, z] vector",
      );
    }
    const len = Math.hypot(input.direction[0], input.direction[1]);
    direction = [input.direction[0] / len, input.direction[1] / len];
  }
  return Object.freeze({
    mode,
    strength: clampNum(
      input.strength,
      0,
      2,
      mode === "custom" ? 0.55 : (fallback?.strength ?? 1),
    ),
    direction: Object.freeze([...direction]),
    pitch: clampNum(
      input.pitch,
      -Math.PI / 3,
      Math.PI / 3,
      fallback?.pitch ?? 0,
    ),
    speed: clampNum(input.speed, 0, 10, fallback?.speed ?? 3),
    noiseScale: clampNum(input.noiseScale, 0, 20, fallback?.noiseScale ?? 0.25),
    flutter: clampNum(input.flutter, 0, 2, fallback?.flutter ?? 1),
  });
}

function normalizeLodDistances(input, fallback) {
  if (input === undefined) return fallback;
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("Cloth lodDistances must be an object");
  }
  const half = clampNum(input.half, 1, 500, fallback.half);
  const off = Math.max(half + 1, clampNum(input.off, 2, 1000, fallback.off));
  const hysteresis = clampNum(input.hysteresis, 0, 10, fallback.hysteresis);
  return Object.freeze({ half, off, hysteresis });
}

function normalizeResolution(input, fallback) {
  if (input === undefined) return fallback;
  if (input === null) return null;
  if (typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("Cloth resolution must be an object");
  }
  const columns =
    input.columns !== undefined
      ? Math.round(clampNum(input.columns, 2, 16, 8))
      : fallback?.columns;
  const segments =
    input.segments !== undefined
      ? Math.round(clampNum(input.segments, 3, 12, 5))
      : fallback?.segments;
  return columns === undefined && segments === undefined
    ? null
    : Object.freeze({
        ...(columns !== undefined ? { columns } : {}),
        ...(segments !== undefined ? { segments } : {}),
      });
}

function normalizeRoleOverrides(input, fallback) {
  if (input === undefined) return fallback;
  if (input === null) return null;
  if (typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("Cloth roleOverrides must be an object");
  }
  const out = {};
  for (const [k, role] of Object.entries(input)) {
    const pid = Number(k);
    if (!Number.isInteger(pid) || pid < 0) continue;
    if (!VALID_ROLES.has(role)) {
      throw new TypeError(
        `Invalid cloth garment role override: ${String(role)}`,
      );
    }
    out[pid] = role;
  }
  return Object.keys(out).length ? Object.freeze(out) : null;
}

function assertClothInput(value, label) {
  if (
    value !== undefined &&
    value !== null &&
    typeof value !== "boolean" &&
    (typeof value !== "object" || Array.isArray(value))
  ) {
    throw new TypeError(`${label} must be a boolean or configuration object`);
  }
}

function readVisualClothProfile(visualRoot) {
  const raw = visualRoot?.userData?.hmClothProfile;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  return raw;
}

/**
 * Merge render-tier defaults, system-level cloth defaults, optional character-generation
 * manifest profile (`slot.rig.cloth`), and per-character game overrides into a frozen,
 * validated runtime configuration.
 *
 * Precedence: per-spawn game override > manifest profile > system default > tier default.
 * Global kill-switch (`systemCloth === false` or `?cloth=off`) stays authoritative over
 * manifest defaults unless the spawn call explicitly opts in with `enabled: true`.
 */
export function resolveClothConfig(
  systemCloth,
  presetCloth,
  manifestCloth = null,
) {
  assertClothInput(systemCloth, "System cloth options");
  assertClothInput(presetCloth, "Character cloth options");

  const tierDefaults = getTierClothDefaults();
  const sysObj =
    systemCloth && typeof systemCloth === "object" ? systemCloth : null;
  const manObj =
    manifestCloth &&
    typeof manifestCloth === "object" &&
    !Array.isArray(manifestCloth)
      ? manifestCloth
      : null;
  const preObj =
    presetCloth && typeof presetCloth === "object" ? presetCloth : null;

  let enabled = true;
  if (systemCloth === false || sysObj?.enabled === false) {
    enabled = false;
  } else if (manObj?.enabled === false) {
    enabled = false;
  }
  if (presetCloth === false || preObj?.enabled === false) enabled = false;
  if (presetCloth === true || preObj?.enabled === true) enabled = true;
  if (isUrlClothDisabled()) enabled = false;

  const rawFabric =
    preObj?.fabric ?? manObj?.fabric ?? sysObj?.fabric ?? "auto";
  const fabric = VALID_FABRICS.has(rawFabric)
    ? rawFabric
    : preObj?.fabric !== undefined || sysObj?.fabric !== undefined
      ? rawFabric
      : "auto";
  if (!VALID_FABRICS.has(fabric)) {
    throw new TypeError(`Invalid cloth fabric preset: ${String(fabric)}`);
  }

  const rawIntensity =
    preObj?.intensity ?? manObj?.intensity ?? sysObj?.intensity ?? "dramatic";
  const intensity = VALID_INTENSITIES.has(rawIntensity)
    ? rawIntensity
    : preObj?.intensity !== undefined || sysObj?.intensity !== undefined
      ? rawIntensity
      : "dramatic";
  if (!VALID_INTENSITIES.has(intensity)) {
    throw new TypeError(`Invalid cloth intensity preset: ${String(intensity)}`);
  }

  const lod = preObj?.lod ?? sysObj?.lod ?? "auto";
  if (!VALID_LODS.has(lod)) {
    throw new TypeError(`Invalid cloth LOD mode: ${String(lod)}`);
  }

  const baseWind = normalizeWind(
    sysObj?.wind,
    Object.freeze({ mode: "global", strength: 1, flutter: 1 }),
  );
  const wind = normalizeWind(preObj?.wind, baseWind);

  const baseDist = normalizeLodDistances(
    sysObj?.lodDistances,
    tierDefaults.lodDistances,
  );
  const lodDistances = normalizeLodDistances(preObj?.lodDistances, baseDist);

  const baseRes = normalizeResolution(sysObj?.resolution, null);
  const resolution = normalizeResolution(preObj?.resolution, baseRes);
  let manifestRoles = null;
  if (manObj?.roleOverrides) {
    try {
      manifestRoles = normalizeRoleOverrides(
        manObj.roleOverrides,
        normalizeRoleOverrides(sysObj?.roleOverrides, null),
      );
    } catch {
      manifestRoles = normalizeRoleOverrides(sysObj?.roleOverrides, null);
    }
  } else {
    manifestRoles = normalizeRoleOverrides(sysObj?.roleOverrides, null);
  }
  const roleOverrides = normalizeRoleOverrides(
    preObj?.roleOverrides,
    manifestRoles,
  );

  return Object.freeze({
    enabled,
    fabric,
    intensity,
    lod,
    lodDistances,
    wind,
    gravityScale: clampNum(
      preObj?.gravityScale ?? manObj?.gravityScale ?? sysObj?.gravityScale,
      0,
      3,
      1,
    ),
    mass: clampNum(preObj?.mass ?? manObj?.mass ?? sysObj?.mass, 0.25, 4, 1),
    adhesion: clampNum(
      preObj?.adhesion ?? manObj?.adhesion ?? sysObj?.adhesion,
      0.25,
      2,
      1,
    ),
    bodyCollision: (preObj?.bodyCollision ?? sysObj?.bodyCollision) !== false,
    collisionScale: clampNum(
      preObj?.collisionScale ?? sysObj?.collisionScale,
      0.5,
      1.5,
      1,
    ),
    shadowSync: (preObj?.shadowSync ?? sysObj?.shadowSync) !== false,
    shareCapeLayers:
      (preObj?.shareCapeLayers ?? sysObj?.shareCapeLayers) !== false,
    priority: clampNum(preObj?.priority ?? sysObj?.priority, -1000, 1000, 0),
    resolution,
    roleOverrides,
  });
}

function buildStepSettings(config, elapsedSeconds, activeLod, lodPhase = 0) {
  let globalWind = null;
  let windAmp = 0;
  let flutter = config.wind.flutter ?? 1;
  if (config.wind.mode === "global") {
    let raw = null;
    try {
      raw =
        typeof globalThis.__HM_GET_WIND__ === "function"
          ? globalThis.__HM_GET_WIND__()
          : null;
    } catch {}
    const source = raw && typeof raw === "object" ? raw : DEFAULT_AMBIENT_WIND;
    globalWind = {
      direction: source.direction ?? DEFAULT_AMBIENT_WIND.direction,
      strength: Math.max(
        0,
        (source.strength ?? DEFAULT_AMBIENT_WIND.strength) *
          (config.wind.strength ?? 1),
      ),
      speed: source.speed ?? 3,
      noiseScale: source.noiseScale ?? 0.25,
      pitch: config.wind.pitch ?? 0,
      time: source.time ?? elapsedSeconds,
    };
  } else if (config.wind.mode === "custom") {
    globalWind = {
      direction: config.wind.direction ?? DEFAULT_AMBIENT_WIND.direction,
      strength: config.wind.strength ?? DEFAULT_AMBIENT_WIND.strength,
      speed: config.wind.speed ?? 3,
      noiseScale: config.wind.noiseScale ?? 0.25,
      pitch: config.wind.pitch ?? 0,
      time: elapsedSeconds,
    };
  } else {
    windAmp = 0;
    flutter = 0;
  }

  return {
    globalWind,
    windAmp,
    windDirection: 0,
    windGust: 0.25,
    windRate: 0.18,
    windNoise: 0,
    windPitch: config.wind.pitch ?? 0,
    flutter,
    fabric: config.fabric,
    intensity: config.intensity,
    capeShear: 0.035,
    lod: activeLod,
    lodPhase,
    gravityScale: config.gravityScale,
    mass: config.mass,
    bodyCollision: config.bodyCollision,
    collisionScale: config.collisionScale,
    overlayFollow: 1,
    anchorCarry: 0.72,
  };
}

/**
 * Coordinates camera-distance LOD and active-character CPU budgets across all
 * ClothComponents in a CharacterSystem. Non-stacking scene.onBeforeRender hook
 * tracks the active PerspectiveCamera automatically when no camera is passed.
 */
export function createClothCoordinator(scene, systemCloth) {
  assertClothInput(systemCloth, "System cloth options");
  const tierDefaults = getTierClothDefaults();
  const sysObj =
    systemCloth && typeof systemCloth === "object" ? systemCloth : null;
  const maxActive = Math.max(
    0,
    Math.round(
      clampNum(
        sysObj?.maxActiveCharacters,
        0,
        64,
        tierDefaults.maxActiveCharacters,
      ),
    ),
  );
  const maxFull = Math.max(
    0,
    Math.min(
      maxActive,
      Math.round(
        clampNum(
          sysObj?.maxFullLodCharacters,
          0,
          64,
          tierDefaults.maxFullLodCharacters,
        ),
      ),
    ),
  );
  const frustumCull = sysObj?.frustumCull !== false;
  const maxFrameBudgetMs = clampNum(
    sysObj?.maxFrameBudgetMs,
    0,
    50,
    tierDefaults.maxFrameBudgetMs,
  );

  let explicitCamera = sysObj?.camera?.isCamera ? sysObj.camera : null;
  let observedCamera = null;
  const cameraPos = new Vector3();
  const cameraForward = new Vector3();
  let hasCameraPos = false;
  const actorPos = new Vector3();
  const toActor = new Vector3();
  const tmpCamInv = new Matrix4();
  const tmpProjScreen = new Matrix4();
  const frustum = new Frustum();
  const cullSphere = new Sphere();
  const entries = new Set();
  const lodAssignments = new Map();
  let lastBudgetTick = -1;
  let disposed = false;

  // Adaptive frame-time governor state (EMA over completed ticks).
  let currentReportTick = -1;
  let currentTickStepMs = 0;
  let currentTickActive = 0;
  let emaStepMs = 0;
  let overBudgetStreak = 0;
  let underBudgetStreak = 0;
  let governorDemotions = 0;

  function isMainGameplayCamera(camera) {
    if (!camera?.isPerspectiveCamera) return false;
    if (camera.userData?.hmInternalCamera) return false;
    if (camera.parent?.isCubeCamera || camera.parent?.type === "CubeCamera") {
      return false;
    }
    if (!Number.isFinite(camera.fov) || camera.fov <= 1 || camera.fov >= 179) {
      return false;
    }
    // Reject oblique-clipped reflection cameras (Lengyel planar mirrors modify row 3: pe[2], pe[6]).
    const pe = camera.projectionMatrix?.elements;
    if (pe && (Math.abs(pe[2]) > 1e-4 || Math.abs(pe[6]) > 1e-4)) {
      return false;
    }
    return true;
  }

  // Non-stacking camera capture on scene.onBeforeRender (same pattern as setupLighting).
  let sceneHookState = null;
  const cameraListener = (camera) => {
    if (!disposed && !explicitCamera && isMainGameplayCamera(camera)) {
      observedCamera = camera;
      camera.getWorldPosition(cameraPos);
      hasCameraPos = true;
    }
  };
  if (scene?.isScene) {
    if (!scene.userData.hmClothCamera) {
      scene.userData.hmClothCamera = {
        installed: false,
        listeners: new Set(),
      };
    }
    sceneHookState = scene.userData.hmClothCamera;
    sceneHookState.listeners.add(cameraListener);
    if (!sceneHookState.installed) {
      const previous = scene.onBeforeRender;
      scene.onBeforeRender = function (
        renderer,
        renderScene,
        camera,
        renderTarget,
        material,
        group,
      ) {
        for (const fn of sceneHookState.listeners) {
          try {
            fn(camera);
          } catch {}
        }
        if (typeof previous === "function") {
          previous.call(
            this,
            renderer,
            renderScene,
            camera,
            renderTarget,
            material,
            group,
          );
        }
      };
      sceneHookState.installed = true;
    }
  }

  function resolveCamera(contextCamera) {
    const cam = contextCamera?.isCamera
      ? contextCamera
      : (explicitCamera ?? observedCamera);
    if (cam) {
      cam.updateMatrixWorld();
      cam.getWorldPosition(cameraPos);
      hasCameraPos = true;
    }
    return cam;
  }

  function advanceGovernor() {
    if (
      maxFrameBudgetMs <= 0 ||
      currentReportTick !== lastBudgetTick ||
      currentTickActive <= 0
    ) {
      return;
    }
    emaStepMs =
      emaStepMs === 0
        ? currentTickStepMs
        : emaStepMs * 0.85 + currentTickStepMs * 0.15;
    const maxFullDemotions = Math.max(0, maxFull - 1);
    const maxActiveDemotions = Math.max(0, maxActive - 1);
    // Only trim active-character count when >1 character is actually running;
    // trimming active budget down to 1 while a single hero runs achieves nothing
    // and starves other characters as soon as the camera turns.
    const maxDemotions =
      currentTickActive > 1
        ? maxFullDemotions + maxActiveDemotions
        : maxFullDemotions;
    if (emaStepMs > maxFrameBudgetMs) {
      overBudgetStreak++;
      underBudgetStreak = 0;
      if (overBudgetStreak >= 10 && governorDemotions < maxDemotions) {
        governorDemotions++;
        overBudgetStreak = 0;
      }
    } else if (emaStepMs < maxFrameBudgetMs * 0.65 && governorDemotions > 0) {
      underBudgetStreak++;
      overBudgetStreak = 0;
      if (underBudgetStreak >= 20) {
        governorDemotions--;
        underBudgetStreak = 0;
      }
    } else {
      overBudgetStreak = Math.max(0, overBudgetStreak - 1);
      underBudgetStreak = Math.max(0, underBudgetStreak - 1);
    }
  }

  function distanceLod(entry, dist) {
    const { half, off, hysteresis } = entry.config.lodDistances;
    const prev = entry.lastDistanceLod ?? "full";
    if (prev === "full") {
      if (dist >= off) return "off";
      if (dist >= half) return "half";
      return "full";
    }
    if (prev === "half") {
      if (dist >= off) return "off";
      if (dist <= Math.max(0, half - hysteresis)) return "full";
      return "half";
    }
    // prev === "off"
    if (dist <= Math.max(0, half - hysteresis)) return "full";
    if (dist <= Math.max(0, off - hysteresis)) return "half";
    return "off";
  }

  function computeBudgets(tick, contextCamera) {
    if (
      tick === lastBudgetTick &&
      tick >= 0 &&
      (hasCameraPos || !contextCamera)
    ) {
      return;
    }
    if (lastBudgetTick >= 0 && tick !== lastBudgetTick) {
      advanceGovernor();
    }
    lastBudgetTick = tick;
    lodAssignments.clear();

    const cam = resolveCamera(contextCamera);
    let hasFrustum = false;
    let hasForward = false;
    let fovScale = 1;
    if (cam?.isCamera) {
      if (cam.matrixWorld) {
        const me = cam.matrixWorld.elements;
        cameraForward.set(-me[8], -me[9], -me[10]);
        if (cameraForward.lengthSq() > 1e-8) {
          cameraForward.normalize();
          hasForward = true;
        }
      }
      if (frustumCull && cam.projectionMatrix && cam.matrixWorld) {
        tmpCamInv.copy(cam.matrixWorld).invert();
        tmpProjScreen.multiplyMatrices(cam.projectionMatrix, tmpCamInv);
        frustum.setFromProjectionMatrix(tmpProjScreen);
        hasFrustum = true;
      }
      if (
        cam.isPerspectiveCamera &&
        Number.isFinite(cam.fov) &&
        cam.fov > 1 &&
        cam.fov < 179
      ) {
        fovScale =
          Math.tan((cam.fov * Math.PI) / 360) / Math.tan((50 * Math.PI) / 360);
      }
    }

    // Apply adaptive CPU governor demotions: first trim full->half, then trim active count,
    // always keeping at least 1 active slot when maxActive > 0.
    const fullTrim = Math.min(Math.max(0, maxFull - 1), governorDemotions);
    const activeTrim = Math.min(
      Math.max(0, maxActive - 1),
      Math.max(0, governorDemotions - fullTrim),
    );
    const effectiveFull = Math.max(0, maxFull - fullTrim);
    const effectiveActive = Math.max(0, maxActive - activeTrim);

    const autoCandidates = [];
    let forcedHalfIdx = 0;

    for (const entry of entries) {
      if (!entry.isSimulatable()) continue;
      const mode = entry.config.lod;
      if (mode !== "auto") {
        lodAssignments.set(entry, {
          lod: mode,
          phase: mode === "half" ? forcedHalfIdx++ & 1 : 0,
        });
        continue;
      }
      if (!hasCameraPos) {
        entry.lastDistanceLod = "full";
        autoCandidates.push({
          entry,
          dist: 0,
          rankDist: 0,
          baseLod: "full",
        });
        continue;
      }
      entry.getWorldPosition(actorPos);
      cullSphere.center.set(actorPos.x, actorPos.y + 0.9, actorPos.z);
      let viewDot = 1;
      if (hasForward) {
        toActor.subVectors(cullSphere.center, cameraPos);
        const rawDist = toActor.length();
        const forwardDist = toActor.dot(cameraForward);
        viewDot = rawDist > 1e-4 ? forwardDist / rawDist : 1;
        // Reject actors whose torso sits behind the camera plane so off-screen
        // NPCs directly behind the lens cannot steal active cloth slots during a turn.
        if (hasFrustum && forwardDist < -0.15) {
          lodAssignments.set(entry, { lod: "culled", phase: 0 });
          continue;
        }
      }
      if (hasFrustum) {
        cullSphere.radius = 1.25;
        if (!frustum.intersectsSphere(cullSphere)) {
          lodAssignments.set(entry, { lod: "culled", phase: 0 });
          continue;
        }
      }
      const dist = actorPos.distanceTo(cameraPos) * fovScale;
      const baseLod = distanceLod(entry, dist);
      entry.lastDistanceLod = baseLod;
      if (baseLod === "off") {
        lodAssignments.set(entry, { lod: "off", phase: 0 });
      } else {
        // Favor centered on-screen subjects over peripheral edge characters at similar distances.
        const rankDist = dist / (0.45 + 0.55 * Math.max(0, viewDot));
        autoCandidates.push({ entry, dist, rankDist, baseLod });
      }
    }

    // Rank visible auto candidates by priority desc, then screen-weighted distance asc.
    autoCandidates.sort(
      (a, b) =>
        b.entry.config.priority - a.entry.config.priority ||
        a.rankDist - b.rankDist,
    );
    let fullUsed = 0;
    let activeUsed = 0;
    let halfIdx = forcedHalfIdx;
    for (const item of autoCandidates) {
      if (activeUsed >= effectiveActive) {
        lodAssignments.set(item.entry, { lod: "off", phase: 0 });
        continue;
      }
      if (item.baseLod === "full" && fullUsed < effectiveFull) {
        lodAssignments.set(item.entry, { lod: "full", phase: 0 });
        fullUsed++;
      } else {
        lodAssignments.set(item.entry, { lod: "half", phase: halfIdx++ & 1 });
      }
      activeUsed++;
    }
  }

  return Object.freeze({
    systemCloth,
    maxActiveCharacters: maxActive,
    maxFullLodCharacters: maxFull,
    maxFrameBudgetMs,
    register(entry) {
      if (!disposed) {
        entries.add(entry);
        lastBudgetTick = -1;
      }
    },
    unregister(entry) {
      entries.delete(entry);
      lodAssignments.delete(entry);
      lastBudgetTick = -1;
    },
    setCamera(camera) {
      if (camera === null || camera === undefined) {
        explicitCamera = null;
        lastBudgetTick = -1;
        return true;
      }
      if (!camera?.isCamera) {
        throw new TypeError("Cloth camera must be a Three.js Camera or null");
      }
      explicitCamera = camera;
      lastBudgetTick = -1;
      return true;
    },
    resolveSchedule(entry, tick, contextCamera) {
      computeBudgets(tick, contextCamera);
      return lodAssignments.get(entry) ?? { lod: "off", phase: 0 };
    },
    resolveLod(entry, tick, contextCamera) {
      return this.resolveSchedule(entry, tick, contextCamera).lod;
    },
    reportStepMs(tick, ms, active) {
      if (tick !== currentReportTick) {
        currentReportTick = tick;
        currentTickStepMs = 0;
        currentTickActive = 0;
      }
      if (active) {
        currentTickStepMs += ms;
        currentTickActive++;
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      observedCamera = null;
      entries.clear();
      lodAssignments.clear();
      sceneHookState?.listeners?.delete(cameraListener);
    },
  });
}

/**
 * Character cloth simulation component. Runs in `afterPhysics` strictly AFTER
 * AnimatorComponent / SkeletalMeshComponent via ECS component dependency ordering.
 * Fail-open across all 7 layers: disabled, non-biped, fitted negative control,
 * unsupported shader, setup error, runtime NaN/exception, and LOD degradation.
 */
export class ClothComponent extends Component {
  #mesh;
  #visual;
  #systemCloth;
  #presetCloth;
  #manifestCloth = null;
  #config;
  #coordinator;
  #rig = null;
  #status = "disabled";
  #reason = "unattached";
  #lastError = null;
  #activeLod = "off";
  #elapsed = 0;
  #unsubscribeMesh = null;
  #explicitCamera = null;
  #budgetEntry = null;
  #tmpCamPos = new Vector3();
  #tmpActorPos = new Vector3();

  constructor({
    mesh = null,
    visual = null,
    cloth = undefined,
    systemCloth = undefined,
    coordinator = null,
    requires = ["root", "mesh"],
  } = {}) {
    const manifestCloth = readVisualClothProfile(visual);
    const resolved = resolveClothConfig(systemCloth, cloth, manifestCloth);
    super({
      requires,
      phase: "afterPhysics",
    });
    this.#mesh = mesh;
    this.#visual = visual;
    this.#systemCloth = systemCloth;
    this.#presetCloth = cloth;
    this.#manifestCloth = manifestCloth;
    this.#config = resolved;
    const component = this;
    this.#coordinator = coordinator;
    this.#budgetEntry = {
      lastDistanceLod: "full",
      get config() {
        return component.#config;
      },
      isSimulatable: () =>
        !this.disposed &&
        this.enabled &&
        this.#config.enabled &&
        this.#status === "active" &&
        this.#rig !== null,
      getWorldPosition: (target) => {
        const node = this.owner?.root ?? this.#visual;
        if (node?.getWorldPosition) node.getWorldPosition(target);
        else target.set(0, 0, 0);
      },
    };
  }

  onAttach(owner) {
    const resolvedMesh = this.#mesh ?? owner.getComponent("mesh");
    this.#mesh = resolvedMesh;
    const visualRoot = resolvedMesh?.object?.isObject3D
      ? resolvedMesh.object
      : this.#visual;
    this.#visual = visualRoot;
    this.#manifestCloth = readVisualClothProfile(visualRoot);
    this.#config = resolveClothConfig(
      this.#systemCloth,
      this.#presetCloth,
      this.#manifestCloth,
    );
    this.#coordinator?.register(this.#budgetEntry);

    if (resolvedMesh && typeof resolvedMesh.onVisualChanged === "function") {
      this.#unsubscribeMesh = resolvedMesh.onVisualChanged((change) => {
        // Fail-open: never reject a visual hot-swap even if the replacement has no cloth.
        this.rebind(change?.root ?? null);
        return true;
      });
    }
    this.#attachVisual(visualRoot);
  }

  #detachRig() {
    if (this.#rig) {
      try {
        this.#rig.dispose();
      } catch {}
      this.#rig = null;
    }
  }

  #attachVisual(visualRoot) {
    this.#detachRig();
    this.#lastError = null;
    this.#activeLod = "off";
    if (!this.#config.enabled) {
      this.#status = "disabled";
      this.#reason = "disabled";
      return false;
    }
    if (!visualRoot?.isObject3D) {
      this.#status = "fallback";
      this.#reason = "no-skinned-mesh";
      return false;
    }
    try {
      const rig = createClothRig(visualRoot, {
        adhesion: this.#config.adhesion,
        shadowSync: this.#config.shadowSync,
        shareCapeLayers: this.#config.shareCapeLayers,
        resolution: this.#config.resolution,
        roleOverrides: this.#config.roleOverrides,
      });
      if (!rig.active) {
        this.#status = "fallback";
        this.#reason = rig.reason || "no-confident-region";
        return false;
      }
      this.#rig = rig;
      this.#status = "active";
      this.#reason = null;
      this.#activeLod = this.#config.lod === "off" ? "off" : "full";
      return true;
    } catch (error) {
      this.#status = "fallback";
      this.#reason = "setup-error";
      this.#lastError = error instanceof Error ? error.message : String(error);
      return false;
    }
  }

  get status() {
    return this.disposed ? "disposed" : this.#status;
  }

  get reason() {
    return this.disposed ? "disposed" : this.#reason;
  }

  get activeLod() {
    return this.#activeLod;
  }

  get config() {
    return this.#config;
  }

  get regions() {
    return this.#rig?.regions ?? Object.freeze([]);
  }

  setCamera(camera) {
    if (camera !== null && camera !== undefined && !camera?.isCamera) {
      throw new TypeError("Cloth camera must be a Three.js Camera or null");
    }
    this.#explicitCamera = camera ?? null;
    return true;
  }

  setFabric(preset) {
    return this.setConfig({ fabric: preset });
  }

  setIntensity(preset) {
    return this.setConfig({ intensity: preset });
  }

  setLod(mode) {
    return this.setConfig({ lod: mode });
  }

  setConfig(patch) {
    if (this.disposed) return false;
    assertClothInput(patch, "Cloth config update");
    const prev = this.#config;
    const mergedPreset =
      typeof patch === "boolean"
        ? patch
        : {
            ...(typeof this.#presetCloth === "object" && this.#presetCloth
              ? this.#presetCloth
              : {}),
            ...patch,
          };
    const next = resolveClothConfig(
      this.#systemCloth,
      mergedPreset,
      this.#manifestCloth,
    );
    this.#presetCloth = mergedPreset;
    this.#config = next;

    const structuralChange =
      prev.enabled !== next.enabled ||
      prev.adhesion !== next.adhesion ||
      prev.shadowSync !== next.shadowSync ||
      prev.shareCapeLayers !== next.shareCapeLayers ||
      JSON.stringify(prev.resolution) !== JSON.stringify(next.resolution) ||
      JSON.stringify(prev.roleOverrides) !== JSON.stringify(next.roleOverrides);

    if (!next.enabled) {
      this.#detachRig();
      this.#status = "disabled";
      this.#reason = "disabled";
      this.#activeLod = "off";
      return true;
    }
    if (structuralChange || (this.#status === "disabled" && next.enabled)) {
      this.#attachVisual(this.#visual);
    }
    return true;
  }

  detach() {
    if (this.disposed) return false;
    this.#detachRig();
    this.#activeLod = "off";
    return true;
  }

  rebind(visualRoot) {
    if (this.disposed) return false;
    this.#visual = visualRoot;
    this.#manifestCloth = readVisualClothProfile(visualRoot);
    this.#config = resolveClothConfig(
      this.#systemCloth,
      this.#presetCloth,
      this.#manifestCloth,
    );
    return this.#attachVisual(visualRoot);
  }

  reset() {
    if (this.disposed || !this.#rig) return false;
    try {
      this.#rig.reset();
      return true;
    } catch (error) {
      this.#quarantine(error);
      return false;
    }
  }

  onEnabledChanged(enabled) {
    if (!this.#rig) return;
    try {
      if (!enabled) {
        this.#rig.clear();
        this.#activeLod = "off";
      } else {
        this.#rig.reset();
      }
    } catch (error) {
      this.#quarantine(error);
    }
  }

  #quarantine(error) {
    try {
      this.#rig?.clear();
    } catch {}
    this.#detachRig();
    this.#status = "fallback";
    this.#reason = "runtime-error";
    this.#activeLod = "off";
    this.#lastError = error instanceof Error ? error.message : String(error);
  }

  update(dt, context = {}) {
    if (
      this.disposed ||
      !this.#config.enabled ||
      this.#status !== "active" ||
      !this.#rig
    ) {
      return true;
    }
    if (!Number.isFinite(dt) || dt <= 0) return true;
    const safeDt = Math.min(dt, 0.1);
    this.#elapsed += safeDt;
    const elapsed = Number.isFinite(context?.simulationTimeMs)
      ? context.simulationTimeMs / 1000
      : (globalThis.__HM_GAME_LOOP__?.elapsedSeconds ?? this.#elapsed);

    let effectiveLod = this.#config.lod;
    let lodPhase = 0;
    const tick = context?.tick ?? -1;
    if (effectiveLod === "auto") {
      if (this.#coordinator) {
        const scheduled = this.#coordinator.resolveSchedule(
          this.#budgetEntry,
          tick,
          context?.camera ?? this.#explicitCamera,
        );
        effectiveLod = scheduled.lod;
        lodPhase = scheduled.phase;
      } else {
        const cam = context?.camera ?? this.#explicitCamera;
        if (cam?.isCamera && this.#visual) {
          cam.getWorldPosition(this.#tmpCamPos);
          (this.owner?.root ?? this.#visual).getWorldPosition(
            this.#tmpActorPos,
          );
          const dist = this.#tmpActorPos.distanceTo(this.#tmpCamPos);
          const { half, off } = this.#config.lodDistances;
          effectiveLod = dist >= off ? "off" : dist >= half ? "half" : "full";
        } else {
          effectiveLod = "full";
        }
      }
    }
    this.#activeLod = effectiveLod === "culled" ? "off" : effectiveLod;

    try {
      const stepStart = this.#coordinator ? performance.now() : 0;
      this.#rig.step(
        safeDt,
        elapsed,
        buildStepSettings(this.#config, elapsed, effectiveLod, lodPhase),
      );
      if (this.#coordinator) {
        this.#coordinator.reportStepMs(
          tick,
          performance.now() - stepStart,
          effectiveLod === "full" || effectiveLod === "half",
        );
      }
    } catch (error) {
      // L5 Runtime fail-open guard: revert to untouched original skinning without failing Entity/World.
      this.#quarantine(error);
    }
    return true;
  }

  getSnapshot() {
    return Object.freeze({
      status: this.status,
      reason: this.reason,
      activeLod: this.#activeLod,
      fabric: this.#config.fabric,
      intensity: this.#config.intensity,
      regions: this.regions,
      attachedMeshCount: this.#rig?.attachedMeshCount ?? 0,
      movableVertexCount: this.#rig?.movableVertexCount ?? 0,
      setupMs: this.#rig?.setupMs ?? 0,
      error: this.#lastError,
    });
  }

  onDispose() {
    try {
      this.#unsubscribeMesh?.();
    } finally {
      this.#unsubscribeMesh = null;
      this.#coordinator?.unregister(this.#budgetEntry);
      this.#detachRig();
      this.#status = "disposed";
      this.#reason = "disposed";
      this.#activeLod = "off";
    }
  }
}

/**
 * Standalone fail-open cloth controller for direct `assets.create()` or custom Three.js
 * scenes outside `createCharacterSystem`.
 */
export function createCharacterCloth(visual, config = undefined) {
  const manifestCloth = readVisualClothProfile(visual);
  let resolved = resolveClothConfig(undefined, config, manifestCloth);
  let rig = null;
  let status = "disabled";
  let reason = "disabled";
  let lastError = null;
  let activeLod = "off";
  let elapsed = 0;
  let disposed = false;
  let explicitCamera = null;
  const tmpCamPos = new Vector3();
  const tmpActorPos = new Vector3();

  function detach() {
    if (rig) {
      try {
        rig.dispose();
      } catch {}
      rig = null;
    }
  }

  function attach() {
    detach();
    lastError = null;
    activeLod = "off";
    if (!resolved.enabled) {
      status = "disabled";
      reason = "disabled";
      return;
    }
    if (!visual?.isObject3D) {
      status = "fallback";
      reason = "no-skinned-mesh";
      return;
    }
    try {
      const built = createClothRig(visual, {
        adhesion: resolved.adhesion,
        shadowSync: resolved.shadowSync,
        shareCapeLayers: resolved.shareCapeLayers,
        resolution: resolved.resolution,
        roleOverrides: resolved.roleOverrides,
      });
      if (!built.active) {
        status = "fallback";
        reason = built.reason || "no-confident-region";
        return;
      }
      rig = built;
      status = "active";
      reason = null;
      activeLod = resolved.lod === "off" ? "off" : "full";
    } catch (error) {
      status = "fallback";
      reason = "setup-error";
      lastError = error instanceof Error ? error.message : String(error);
    }
  }

  attach();

  return Object.freeze({
    get status() {
      return disposed ? "disposed" : status;
    },
    get reason() {
      return disposed ? "disposed" : reason;
    },
    get activeLod() {
      return activeLod;
    },
    get regions() {
      return rig?.regions ?? Object.freeze([]);
    },
    get config() {
      return resolved;
    },
    setCamera(camera) {
      if (camera !== null && camera !== undefined && !camera?.isCamera) {
        throw new TypeError("Cloth camera must be a Three.js Camera or null");
      }
      explicitCamera = camera ?? null;
      return true;
    },
    setConfig(patch) {
      if (disposed) return false;
      assertClothInput(patch, "Cloth config update");
      const prev = resolved;
      resolved = resolveClothConfig(
        undefined,
        typeof patch === "boolean" ? patch : { ...resolved, ...patch },
      );
      if (!resolved.enabled) {
        detach();
        status = "disabled";
        reason = "disabled";
        activeLod = "off";
        return true;
      }
      if (
        prev.enabled !== resolved.enabled ||
        prev.adhesion !== resolved.adhesion ||
        prev.shadowSync !== resolved.shadowSync ||
        prev.shareCapeLayers !== resolved.shareCapeLayers ||
        JSON.stringify(prev.resolution) !==
          JSON.stringify(resolved.resolution) ||
        JSON.stringify(prev.roleOverrides) !==
          JSON.stringify(resolved.roleOverrides)
      ) {
        attach();
      }
      return true;
    },
    setFabric(preset) {
      return this.setConfig({ fabric: preset });
    },
    setIntensity(preset) {
      return this.setConfig({ intensity: preset });
    },
    setLod(mode) {
      return this.setConfig({ lod: mode });
    },
    reset() {
      if (disposed || !rig) return false;
      try {
        rig.reset();
        return true;
      } catch (error) {
        detach();
        status = "fallback";
        reason = "runtime-error";
        activeLod = "off";
        lastError = error instanceof Error ? error.message : String(error);
        return false;
      }
    },
    update(dt, context = {}) {
      if (disposed || status !== "active" || !rig) return false;
      if (!Number.isFinite(dt) || dt <= 0) return true;
      const safeDt = Math.min(dt, 0.1);
      elapsed += safeDt;
      const time = Number.isFinite(context?.time)
        ? context.time
        : (globalThis.__HM_GAME_LOOP__?.elapsedSeconds ?? elapsed);
      let lod = resolved.lod;
      if (lod === "auto") {
        const cam = context?.camera ?? explicitCamera;
        if (cam?.isCamera && visual?.isObject3D) {
          cam.getWorldPosition(tmpCamPos);
          visual.getWorldPosition(tmpActorPos);
          const dist = tmpActorPos.distanceTo(tmpCamPos);
          lod =
            dist >= resolved.lodDistances.off
              ? "off"
              : dist >= resolved.lodDistances.half
                ? "half"
                : "full";
        } else {
          lod = "full";
        }
      }
      activeLod = lod;
      try {
        rig.step(safeDt, time, buildStepSettings(resolved, time, lod));
        return true;
      } catch (error) {
        try {
          rig.clear();
        } catch {}
        detach();
        status = "fallback";
        reason = "runtime-error";
        activeLod = "off";
        lastError = error instanceof Error ? error.message : String(error);
        return false;
      }
    },
    getSnapshot() {
      return Object.freeze({
        status: disposed ? "disposed" : status,
        reason: disposed ? "disposed" : reason,
        activeLod,
        fabric: resolved.fabric,
        intensity: resolved.intensity,
        regions: rig?.regions ?? Object.freeze([]),
        attachedMeshCount: rig?.attachedMeshCount ?? 0,
        movableVertexCount: rig?.movableVertexCount ?? 0,
        setupMs: rig?.setupMs ?? 0,
        error: lastError,
      });
    },
    dispose() {
      if (disposed) return false;
      disposed = true;
      detach();
      status = "disposed";
      reason = "disposed";
      activeLod = "off";
      return true;
    },
  });
}
