import * as THREE from "three";
import { factoryFact } from "./factory-usage.js";

/** 交叉淡入时长（秒）。 */
const FADE = 0.18;
const MIN_BLEND_SECONDS = 0.1;

/** 位移推断阈值按体高/秒归一化；走路参考速度 1.2，跑步 3.2。 */
const WALK_ON = 0.35;
const RUN_ON = 2.2;
const AIR_UP = 0.6;
const AIR_DOWN = -0.9;
/** 速度低通系数：逐帧速度抖得很厉害，不滤会在 walk/idle 之间抽搐。 */
const SPEED_SMOOTH = 0.25;
/** 名义速度（体高/秒），用来把播放速率对上真实移动速度，避免脚底打滑。 */
const NOMINAL_WALK = 1.2;
const NOMINAL_RUN = 3.2;

/** 弱引用登记：对象池仍持有的角色可重新入场，弃用对象不会被运行时永久保留。 */
const registry = [];
const entries = new WeakMap();
// Exclusive leases include not-yet-loaded assets, preventing a late legacy mixer restart.
const sourceOwners = new WeakMap();
/** 已经挂过钩的 renderer。WeakSet：不阻止业务换掉 renderer 时回收它。 */
const hookedRenderers = new WeakSet();
let ticking = false;
let lastTickAt = 0;
let simulationClock = null;
let unsubscribeClock = null;
let clockOwned = false;
let clothModule = null;
let clothModuleLoad = null;

function hasBipedClothCandidate(root) {
  let found = false;
  root?.traverse((node) => {
    if (found || !node.isSkinnedMesh || !node.skeleton?.bones?.length) return;
    let mask = 0;
    for (const bone of node.skeleton.bones) {
      if (bone.name === "Hip") mask |= 1;
      else if (bone.name === "Head") mask |= 2;
      else if (bone.name === "L_Thigh") mask |= 4;
      else if (bone.name === "R_Thigh") mask |= 8;
      if (mask === 15) {
        found = true;
        return;
      }
    }
  });
  return found;
}

function requestClothModule(moduleUrl) {
  if (!moduleUrl || clothModule || clothModuleLoad) return;
  clothModuleLoad = import(moduleUrl)
    .then((mod) => {
      if (typeof mod?.createCharacterCloth === "function") clothModule = mod;
    })
    .catch(() => {
      // Fail-open on older asset-seam-only workspaces without cloth modules.
    });
}

function disposeLegacyCloth(entry) {
  if (!entry?.cloth) return;
  try {
    entry.cloth.dispose();
  } catch {}
  entry.cloth = null;
  entry.clothInit = false;
}

function bindSimulationClock() {
  const candidate =
    typeof window === "undefined" ? null : window.__HM_SIMULATION_CLOCK__;
  const next = candidate?.active ? candidate : null;
  if (next === simulationClock) return next !== null;
  if (unsubscribeClock) unsubscribeClock();
  unsubscribeClock = null;
  simulationClock = next;
  lastTickAt = 0;
  if (simulationClock) {
    clockOwned = true;
    unsubscribeClock = simulationClock.subscribe(advanceEntries);
  }
  return simulationClock !== null;
}

if (
  typeof window !== "undefined" &&
  typeof window.addEventListener === "function"
) {
  window.addEventListener("hm:simulation-clock", bindSimulationClock);
}

/** preset:biped:walk → walk。运行时一律按尾段查，兼容第三方不带前缀的 clip 名。 */
function tail(name) {
  return String(name).split(":").pop().toLowerCase();
}

/**
 * 登记一个动画实例。
 *
 * @param outer 业务拿到的外层根（它的世界位置就是「角色在哪」）。
 * @param holder 承载缩放与贴地抬升的那一层（outer 的唯一子节点）。
 * @param inner GLB 的 scene 克隆，mixer 绑在它上面。
 * @param clips AnimationClip 数组（与整个 slot 共用，不按实例复制）。
 * @param meta { height, scale, groundLifts, baseY, faithfulClips }
 */
export function registerAnimated(outer, holder, inner, clips, meta) {
  if (
    !outer?.isObject3D ||
    !holder?.isObject3D ||
    !inner?.isObject3D ||
    !within(inner, holder) ||
    !within(holder, outer)
  ) {
    throw new TypeError("Animation source must remain inside its asset root");
  }
  const previous = entries.get(outer);
  const mixer = new THREE.AnimationMixer(inner);
  const actions = Object.create(null);
  const sourceClips = Object.create(null);
  const faithful = Object.create(null);
  const faithfulNames = new Set(meta.faithfulClips || []);
  for (const clip of clips || []) {
    // clip 取名称尾段作为键，如 preset:biped:walk → walk。
    // 保留全部可用动作；无法从位移推断的动作仍可通过 setState 显式播放。
    actions[tail(clip.name)] = mixer.clipAction(clip);
    sourceClips[tail(clip.name)] = clip;
    faithful[tail(clip.name)] = faithfulNames.has(clip.name);
  }
  const lifts = Object.create(null);
  for (const name of Object.keys(meta.groundLifts || {})) {
    lifts[tail(name)] = Number(meta.groundLifts[name]) || 0;
  }
  for (const key of Object.keys(faithful)) {
    // Faithful Uthana motion keeps its original vertical trajectory.
    if (faithful[key]) lifts[key] = 0;
  }
  const entry = {
    outer: outer,
    inner: inner,
    clips: Object.freeze([...(clips || [])]),
    valid: true,
    slotId: meta.slotId,
    resource: meta.resource,
    holder: holder,
    mixer: mixer,
    actions: actions,
    sourceClips: sourceClips,
    lifts: lifts,
    faithful: faithful,
    scale: meta.scale > 0 ? meta.scale : 1,
    height: meta.height > 0 ? meta.height : 1,
    // 原点档位带来的固定位移。抬升量每次切 clip 都要重写 holder.position.y，
    // 所以它必须**加**在这个基准上，不能由调用方先写一次 position 了事——那会被第一次切 clip 抹掉。
    baseY: Number(meta.baseY) || 0,
    current: null,
    currentAction: null,
    currentOptions: null,
    playingOnce: false,
    fading: null,
    pinned: null,
    pinnedOptions: null,
    automaticBlendSeconds: FADE,
    once: null,
    onceOptions: null,
    speed: 0,
    lastPosition: new THREE.Vector3(),
    hasLastPosition: false,
    verticalSpeed: 0,
    throttledDt: 0,
    cloth: null,
    clothInit: false,
    clothConfig:
      meta.clothConfig && typeof meta.clothConfig === "object"
        ? meta.clothConfig
        : null,
    clothModuleUrl:
      typeof meta.clothModuleUrl === "string" ? meta.clothModuleUrl : null,
  };
  // Prepare the candidate first: malformed replacements must not revoke a working source.
  if (previous) {
    previous.valid = false;
    stopLegacy(previous);
  }
  entries.set(outer, entry);
  registry.push(new WeakRef(entry));
  // ★ 先把 baseY 落下来 ★ holder.position.y 只有 applyLift 一个写者，而下面那次 play 在
  // 「一个 clip 都匹配不上」时会提前返回——那时 origin 的 center / top-center 位移就永远没被施加，
  // 角色悄悄按 bottom 对齐。这一行让基准与抬升解耦。
  entry.holder.position.y = entry.baseY;
  // 再摆一个静态姿态：任何一个 clip 都比 T-pose 像样。
  const owner = sourceOwners.get(outer);
  if (owner) {
    owner.revision += 1;
    stopLegacy(entry);
  } else {
    play(entry, actions["idle"] ? "idle" : Object.keys(actions)[0] || null);
    applyLift(entry);
  }
  ensureTicking();
  return entry;
}

function within(node, ancestor) {
  for (let current = node; current; current = current.parent) {
    if (current === ancestor) return true;
  }
  return false;
}
function attachedSource(entry) {
  return within(entry.inner, entry.holder) && within(entry.holder, entry.outer);
}

/** 找到某个业务根对应的登记项。 */
function find(root) {
  const entry = root ? entries.get(root) : null;
  return entry?.valid && attachedSource(entry) ? entry : null;
}

/**
 * 切到某个动作。
 *
 * 返回是否切成功。**false 必须被检查**：它表示这个 clip 根本没生成（要了 5 个回来 3 个是常态）。
 * 此时**不要**自己写骨骼 rotation 去手摆姿势——生成的骨架用的是 Hip/Spine01/L_Upperarm
 * 这类名字，与手写代码里 armL/legL 之类的句柄对不上，只有极少数（如 Head）会碰巧命中，
 * 结果是「整个人不动、只有头在摆」，比什么都不做更像故障。正确做法是退到一个已有的近似 clip。
 */
function normalizeOptions(entry, key, options) {
  const clip = entry.sourceClips[key];
  if (!clip || !Number.isFinite(clip.duration) || !(clip.duration > 0))
    return null;
  try {
    if (options === undefined) options = {};
    if (!options || typeof options !== "object" || Array.isArray(options))
      return null;
    const prototype = Object.getPrototypeOf(options);
    if (prototype !== Object.prototype && prototype !== null) return null;
    const keys = Reflect.ownKeys(options);
    if (
      keys.some(
        (key) =>
          !["startTime", "endTime", "speed", "blendSeconds"].includes(key),
      )
    )
      return null;
    if (
      keys.some((key) => {
        const property = Object.getOwnPropertyDescriptor(options, key);
        return !property || !Object.hasOwn(property, "value");
      })
    )
      return null;
    const start = Object.hasOwn(options, "startTime") ? options.startTime : 0;
    const end = Object.hasOwn(options, "endTime")
      ? options.endTime
      : clip.duration;
    const speed = Object.hasOwn(options, "speed") ? options.speed : null;
    const blend = Object.hasOwn(options, "blendSeconds")
      ? options.blendSeconds
      : FADE;
    if (
      !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      start < 0 ||
      !(end > start) ||
      end > clip.duration
    )
      return null;
    if (
      Object.hasOwn(options, "speed") &&
      (!Number.isFinite(speed) || !(speed > 0))
    )
      return null;
    if (!Number.isFinite(blend) || blend < 0) return null;
    const wallSeconds = (end - start) / (speed === null ? 1 : speed);
    if (!(wallSeconds > 0) || !Number.isFinite(wallSeconds)) return null;
    return Object.freeze({
      startTime: start,
      endTime: end,
      speed: speed,
      blendSeconds: Math.max(MIN_BLEND_SECONDS, blend),
    });
  } catch {
    return null;
  }
}

function sameOptions(a, b) {
  return (
    a &&
    b &&
    a.startTime === b.startTime &&
    a.endTime === b.endTime &&
    a.speed === b.speed
  );
}

function forgetFading(entry) {
  if (!entry.fading) return;
  const old = entry.fading;
  old.action.stop();
  if (old.derived) entry.mixer.uncacheClip(old.action.getClip());
  entry.fading = null;
}

function rangedAction(entry, key, options) {
  const clip = entry.sourceClips[key];
  if (options.startTime === 0 && options.endTime === clip.duration)
    return entry.actions[key];
  const start = options.startTime;
  const end = options.endTime;
  const duration = end - start;
  const tracks = clip.tracks.map((source) => {
    const copy = source.clone();
    const factory = copy.createInterpolant;
    copy.createInterpolant = (result) => {
      const interpolant = factory.call(copy, result);
      const evaluate = interpolant.evaluate;
      // Return the actual interpolant: Three assigns its resultBuffer and settings.
      interpolant.evaluate = function (time) {
        const sourceTime =
          time <= 0
            ? start
            : time >= duration
              ? end
              : Math.min(end, Math.max(start, start + time));
        return evaluate.call(this, sourceTime);
      };
      return interpolant;
    };
    if (factory.isInterpolantFactoryMethodGLTFCubicSpline)
      copy.createInterpolant.isInterpolantFactoryMethodGLTFCubicSpline = true;
    return copy;
  });
  const range = new THREE.AnimationClip(
    clip.name,
    duration,
    tracks,
    clip.blendMode,
  );
  return entry.mixer.clipAction(range);
}

function play(entry, name, once, options, restart) {
  if (!entry) return false;
  if (!name) return false;
  const key = tail(name);
  const source = entry.sourceClips[key];
  // 该动作没生成 → 保持当前，**不要停成 T-pose**。
  if (!source) return false;
  const normalized = options || normalizeOptions(entry, key);
  if (!normalized) return false;
  const same =
    entry.current === key && sameOptions(entry.currentOptions, normalized);
  if (same && entry.playingOnce === (once === true) && !restart) {
    entry.currentOptions = normalized;
    return true;
  }
  const previous = entry.currentAction;
  let next;
  try {
    next = same && previous ? previous : rangedAction(entry, key, normalized);
  } catch {
    return false;
  }
  // At most the current action and one outgoing fade stay active per instance.
  forgetFading(entry);
  next.reset();
  next.enabled = true;
  next.setEffectiveWeight(1);
  next.setEffectiveTimeScale(normalized.speed === null ? 1 : normalized.speed);
  // ★ 循环模式每次切都要显式设回来 ★ playOnce 会把上一条动作设成 LoopOnce +
  // clampWhenFinished，那两个标记留在 action 上；不重置的话下一次循环动作只播一遍就定住。
  next.loop = once ? THREE.LoopOnce : THREE.LoopRepeat;
  next.repetitions = once ? 1 : Infinity;
  next.clampWhenFinished = once === true;
  if (previous && previous !== next && entry.current === key) {
    previous.stop();
    if (previous.getClip() !== entry.sourceClips[key])
      entry.mixer.uncacheClip(previous.getClip());
  } else if (previous && previous !== next) {
    if (normalized.blendSeconds > 0) {
      next.crossFadeFrom(previous, normalized.blendSeconds, false);
      entry.fading = {
        action: previous,
        derived: previous.getClip() !== entry.sourceClips[entry.current],
        until: entry.mixer.time + normalized.blendSeconds,
      };
    } else {
      previous.stop();
      if (previous.getClip() !== entry.sourceClips[entry.current])
        entry.mixer.uncacheClip(previous.getClip());
    }
  }
  next.play();
  try {
    if (entry.outer.parent) {
      const fact = factoryFact("animation", entry.slotId, key, entry.resource);
      if (fact) {
        fact.loaded = true;
        fact.used = next.isRunning();
      }
    }
  } catch {}
  entry.current = key;
  entry.currentAction = next;
  entry.currentOptions = normalized;
  entry.playingOnce = once === true;
  entry.mixer.update(0);
  return true;
}

/** 每帧按动作有效权重混合贴地抬升，避免淡入期间跳高。
 * 抬升值来自未缩放的绑定空间，乘一次实例尺度后写入 holder.position.y，
 * 不改 GLB 根节点或 holder 父级，避免重复缩放。 */
function applyLift(entry) {
  try {
    if (
      entry.outer.parent &&
      entry.current &&
      entry.currentAction?.isRunning()
    ) {
      const fact = factoryFact(
        "animation",
        entry.slotId,
        entry.current,
        entry.resource,
      );
      if (fact) {
        fact.loaded = true;
        fact.used = true;
      }
    }
  } catch {}
  // A fading preset must not add its vertical correction to faithful source motion.
  if (entry.faithful[entry.current]) {
    entry.holder.position.y = entry.baseY;
    return;
  }
  let weighted = 0;
  let total = 0;
  const active = [{ action: entry.currentAction, key: entry.current }];
  if (entry.fading)
    active.push({
      action: entry.fading.action,
      key: tail(entry.fading.action.getClip().name),
    });
  for (const item of active) {
    const key = item.key;
    const action = item.action;
    if (!action) continue;
    // ★ 必须先过 isRunning() ★ getEffectiveWeight() 读的是 _effectiveWeight，而那个字段只在
    // mixer.update() 里重算——**从没播过的 action 也报 1**（构造时按 weight 初始化）。
    // 只看权重的话，一个要了 5 个动作的角色在第一帧就把 5 档抬升量平均了：
    // 实测 idle(0.1) 与 walk(0.35) 被平均成 0.225，而正确答案是 0.1。
    if (!action.isRunning()) continue;
    const weight = action.getEffectiveWeight();
    if (!(weight > 0)) continue;
    weighted += (entry.lifts[key] || 0) * weight;
    total += weight;
  }
  // 一个动作都没在播（还没 play、或全被淡出）→ 保持基准，别把角色扔到 y=0。
  const lift = total > 0 ? weighted / total : entry.lifts[entry.current] || 0;
  entry.holder.position.y = entry.baseY + lift * entry.scale;
}

/** 从世界位移反推此刻该播什么。 */
function infer(entry, dt) {
  const position = new THREE.Vector3();
  entry.outer.getWorldPosition(position);
  if (!entry.hasLastPosition) {
    entry.lastPosition.copy(position);
    entry.hasLastPosition = true;
    return entry.actions["idle"] ? "idle" : entry.current || "idle";
  }
  const dx = position.x - entry.lastPosition.x;
  const dy = position.y - entry.lastPosition.y;
  const dz = position.z - entry.lastPosition.z;
  entry.lastPosition.copy(position);
  if (dt <= 0) return entry.current || "idle";
  // 归一到「体高/秒」：固定的世界单位阈值会在一半项目上判错。
  const horizontal = Math.sqrt(dx * dx + dz * dz) / dt / entry.height;
  const vertical = dy / dt / entry.height;
  entry.speed += (horizontal - entry.speed) * SPEED_SMOOTH;
  entry.verticalSpeed += (vertical - entry.verticalSpeed) * SPEED_SMOOTH;
  if (entry.verticalSpeed > AIR_UP && entry.actions["jump"]) return "jump";
  if (entry.verticalSpeed < AIR_DOWN && entry.actions["fall"]) return "fall";
  if (entry.speed > RUN_ON && entry.actions["run"]) return "run";
  // ★ 只有 run 没有 walk 时，低速也播 run ★ 否则一个只要了 run 的角色在慢速移动时站着不动
  // ——「在动却不动腿」比「跑得太快」难看得多。反之只有 walk 没有 run 时高速也播 walk。
  if (entry.speed > WALK_ON) {
    if (entry.actions["walk"]) return "walk";
    if (entry.actions["run"]) return "run";
  }
  return "idle";
}

/** 把播放速率对上真实移动速度，减少脚底打滑。 */
function retime(entry) {
  const action = entry.currentAction;
  if (!action) return;
  if (entry.currentOptions && entry.currentOptions.speed !== null) {
    action.setEffectiveTimeScale(entry.currentOptions.speed);
    return;
  }
  if (entry.faithful[entry.current]) {
    action.setEffectiveTimeScale(1);
    return;
  }
  const nominal =
    entry.current === "run"
      ? NOMINAL_RUN
      : entry.current === "walk"
        ? NOMINAL_WALK
        : 0;
  if (nominal <= 0 || entry.speed <= 0) {
    action.setEffectiveTimeScale(1);
    return;
  }
  // 夹在 [0.5, 2]：超出这个范围观感比打滑更糟（慢动作或抽帧）。
  const ratio = Math.min(2, Math.max(0.5, entry.speed / nominal));
  action.setEffectiveTimeScale(ratio);
}

function advanceMixer(entry, dt) {
  // Avoid loss of range bounds when a finite speed represents more than 2^53 loops.
  const restored = [];
  const active = [entry.currentAction, entry.fading && entry.fading.action];
  for (const action of active) {
    if (!action || action.loop === THREE.LoopOnce || action.paused || !(dt > 0))
      continue;
    const speed = action.getEffectiveTimeScale();
    const duration = action.getClip().duration;
    if (!(speed > 0) || (dt * speed) / duration <= Number.MAX_SAFE_INTEGER)
      continue;
    const cycleSeconds = duration / speed;
    const phase = (dt % cycleSeconds) * speed;
    restored.push({ action: action, speed: speed });
    action.setEffectiveTimeScale(phase / dt);
  }
  entry.mixer.update(dt);
  for (const item of restored) item.action.setEffectiveTimeScale(item.speed);
}

function advance(entry, dt) {
  const action = entry.currentAction;
  if (entry.once && action) {
    const speed = action.getEffectiveTimeScale();
    // Three can reach and clamp the endpoint in the prior frame through rounding.
    const remaining =
      action.time >= action.getClip().duration
        ? 0
        : speed > 0
          ? Math.max(0, action.getClip().duration - action.time) / speed
          : Infinity;
    if (remaining <= dt) {
      advanceMixer(entry, remaining);
      // Evaluate the exact endpoint before the outgoing one-shot starts fading.
      action.time = action.getClip().duration;
      action.paused = true;
      entry.mixer.update(0);
      const completed = entry.once;
      const completedBlend = entry.onceOptions
        ? entry.onceOptions.blendSeconds
        : FADE;
      entry.once = null;
      entry.onceOptions = null;
      let wanted = entry.pinned || infer(entry, dt);
      if (!entry.pinned && wanted === completed && !entry.actions["idle"])
        wanted = "idle";
      play(
        entry,
        wanted,
        false,
        entry.pinned
          ? entry.pinnedOptions
          : normalizeOptions(entry, wanted, { blendSeconds: completedBlend }),
      );
      retime(entry);
      advanceMixer(entry, Math.max(0, dt - remaining));
    } else advanceMixer(entry, dt);
  } else advanceMixer(entry, dt);
  if (entry.fading && entry.mixer.time >= entry.fading.until)
    forgetFading(entry);
}

function tick(now) {
  // Disposing a loop must not silently restart its animation on wall time.
  if (bindSimulationClock() || clockOwned) return;
  // 与 attachRenderer 共用去重：同一帧只推进一次，否则动画会以两倍速播。
  if (now === lastTickAt) return;
  const dt = lastTickAt > 0 ? Math.min(0.1, (now - lastTickAt) / 1000) : 0;
  lastTickAt = now;
  advanceEntries(dt);
}

const animWorldPos = new THREE.Vector3();

function findAnimRootScene(object) {
  let current = object;
  while (current && current.parent) current = current.parent;
  return current && current.isScene ? current : null;
}

function advanceEntries(dt) {
  const now =
    typeof performance === "object" && performance.now
      ? performance.now()
      : Date.now();
  for (let index = registry.length - 1; index >= 0; index -= 1) {
    const entry = registry[index].deref();
    if (!entry || !entry.valid) {
      disposeLegacyCloth(entry);
      registry.splice(index, 1);
      continue;
    }
    if (sourceOwners.has(entry.outer) || !attachedSource(entry)) continue;
    // 预热/回收对象池会暂时摘掉角色；暂停更新，保留 mixer，重新挂接后自动续播。
    // 注册表只留弱引用，业务也不再持有角色时可正常回收。
    if (!entry.outer.parent) {
      entry.hasLastPosition = false;
      entry.speed = 0;
      entry.verticalSpeed = 0;
      entry.throttledDt = 0;
      entry.clothNeedsReset = true;
      continue;
    }
    // 远距角色动画分档降频（22m 内全帧率，22-48m 30Hz，>48m 15Hz）；一次性动作不降频，累积 dt 不丢速。
    let stepDt = dt;
    if (!entry.once && dt > 0) {
      const rootScene = findAnimRootScene(entry.outer);
      const camMeta = rootScene?.userData?.__hmCameraPos;
      if (camMeta && now - camMeta.at < 1000) {
        entry.outer.getWorldPosition(animWorldPos);
        const dx = animWorldPos.x - camMeta.x;
        const dy = animWorldPos.y - camMeta.y;
        const dz = animWorldPos.z - camMeta.z;
        const distSq = dx * dx + dy * dy + dz * dz;
        const minInterval =
          distSq >= 48 * 48 ? 1 / 15 : distSq >= 22 * 22 ? 1 / 30 : 0;
        if (minInterval > 0) {
          entry.throttledDt += dt;
          if (entry.throttledDt < minInterval) continue;
          stepDt = entry.throttledDt;
          entry.throttledDt = 0;
        } else if (entry.throttledDt > 0) {
          stepDt = dt + entry.throttledDt;
          entry.throttledDt = 0;
        }
      } else if (entry.throttledDt > 0) {
        stepDt = dt + entry.throttledDt;
        entry.throttledDt = 0;
      }
    }
    const wanted = entry.once || entry.pinned || infer(entry, stepDt);
    const options = entry.once
      ? entry.onceOptions
      : entry.pinned
        ? entry.pinnedOptions
        : normalizeOptions(entry, wanted, {
            blendSeconds: entry.automaticBlendSeconds,
          });
    play(entry, wanted, entry.once !== null, options);
    retime(entry);
    advance(entry, stepDt);
    // 抬升量每帧按权重重算：淡入期间两条动作都有权重，偏移要跟着一起混。
    applyLift(entry);
    if (!entry.clothInit && entry.clothModuleUrl) {
      if (
        entry.clothConfig?.enabled === false ||
        !hasBipedClothCandidate(entry.inner)
      ) {
        entry.clothInit = true;
      } else if (!clothModule) {
        requestClothModule(entry.clothModuleUrl);
      } else {
        entry.clothInit = true;
        try {
          const handle = clothModule.createCharacterCloth(
            entry.inner,
            entry.clothConfig ?? undefined,
          );
          if (handle.status === "active") entry.cloth = handle;
          else handle.dispose();
        } catch {}
      }
    }
    if (entry.cloth) {
      if (entry.clothNeedsReset) {
        entry.clothNeedsReset = false;
        entry.cloth.reset();
      }
      entry.cloth.update(Math.min(stepDt, 0.1));
    }
  }
}

function ensureTicking() {
  bindSimulationClock();
  if (ticking) return;
  ticking = true;
  const loop = (now) => {
    tick(now);
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
}

/**
 * 显式钉住一个循环动作，覆盖位移推断。给「推断不出来的状态」用：
 *   · swim —— 水里游的位移特征与走路一模一样，推断只会给 walk；
 *   · dance / sit / climb —— 原地不动，位移推断必然判成 idle。
 *
 * 传 null 交回自动推断。返回 false = 那个 clip 没生成，调用方需自行退到一个已有的近似动作。
 */
export function setState(root, action, options) {
  const entry = find(root);
  if (!entry || sourceOwners.has(root)) return false;
  if (typeof action === "string") {
    try {
      factoryFact.request?.("animation", entry.slotId, tail(action));
    } catch {}
  }
  if (action === null || action === undefined) {
    let blend = FADE;
    try {
      if (options !== undefined) {
        if (
          !options ||
          typeof options !== "object" ||
          Array.isArray(options) ||
          ![Object.prototype, null].includes(Object.getPrototypeOf(options))
        )
          return false;
        const keys = Reflect.ownKeys(options);
        if (keys.some((key) => key !== "blendSeconds")) return false;
        if (keys.length) {
          const property = Object.getOwnPropertyDescriptor(
            options,
            "blendSeconds",
          );
          if (!property || !Object.hasOwn(property, "value")) return false;
          blend = property.value;
        }
        if (!Number.isFinite(blend) || blend < 0) return false;
      }
    } catch {
      return false;
    }
    entry.pinned = null;
    entry.pinnedOptions = null;
    entry.automaticBlendSeconds = Math.max(MIN_BLEND_SECONDS, blend);
    return true;
  }
  const key = tail(action);
  if (!entry.actions[key]) return false;
  const normalized = normalizeOptions(entry, key, options);
  if (!normalized) return false;
  if (entry.once) {
    entry.pinned = key;
    entry.pinnedOptions = normalized;
    return true;
  }
  // 钉住的是**循环**动作：显式传 once=false，把上一次 playOnce 留下的 LoopOnce 标记清掉。
  if (!play(entry, key, false, normalized)) return false;
  entry.pinned = key;
  entry.pinnedOptions = normalized;
  return true;
}

/**
 * 播一次后恢复钉住的循环动作，未钉住则自动推断。返回 false 表示动作或播放参数无效。
 *
 * ★ 必须走 LoopOnce ★ 否则 action 的时间在 duration 处回绕，「播完了吗」这个判据几乎永远不成立
 * ——实测表现是 playOnce 变成「一直循环那个动作」，而调用方以为它只播一次。
 */
export function playOnce(root, action, options) {
  const entry = find(root);
  if (!entry || sourceOwners.has(root)) return false;
  if (typeof action === "string") {
    try {
      factoryFact.request?.("animation", entry.slotId, tail(action));
    } catch {}
  }
  const key = tail(action);
  if (!entry.actions[key]) return false;
  const normalized = normalizeOptions(entry, key, options);
  if (!normalized || !play(entry, key, true, normalized, true)) return false;
  entry.once = key;
  entry.onceOptions = normalized;
  return true;
}

/** 这个根是不是一个带动作的角色。业务据它决定要不要调 setState。 */
export function isAnimated(root) {
  return find(root) !== null;
}

/** 这个根有哪些动作可用（尾段名）。业务据它退到近似动作，而不是猜。 */
export function clipsOf(root) {
  const entry = find(root);
  return entry ? Object.keys(entry.actions) : [];
}

/** 可将动画推进接到业务 renderer；不传时由运行时自行推进。
 * ES module 命名空间不可改写，请传入已有 renderer，不要替换 THREE.WebGLRenderer。 */
export function attachRenderer(renderer) {
  if (!renderer || typeof renderer.render !== "function") return false;
  // ★ 同一个 renderer 只包一层 ★ 调两次会把包装嵌套起来，每帧多推进一次动画
  // （去重的那个时间戳只挡住重复 tick，挡不住重复包装）。
  if (hookedRenderers.has(renderer)) return true;
  hookedRenderers.add(renderer);
  const original = renderer.render.bind(renderer);
  // 原样转发全部实参：render 还有第三个参数的调用方（以及后处理链）不能被截掉。
  renderer.render = function () {
    tick(performance.now());
    return original.apply(null, arguments);
  };
  return true;
}

/** 当前有多少个动画实例在跑。诊断用。 */
export function animatedCount() {
  let count = 0;
  for (const reference of registry) {
    const entry = reference.deref();
    if (entry?.valid && find(entry.outer) === entry && entry.outer.parent)
      count += 1;
  }
  return count;
}

/**
 * 内省一个实例此刻的状态。**只读，给诊断与测试用**，业务不该依赖它。
 *
 * 存在的理由：「一次性动作有没有真的只播一次」「循环模式有没有被恢复」这类不变量，
 * 从画面上看不出来，也没法靠位置观察——不暴露出来就只能靠肉眼看动画。
 */
export function debugState(root) {
  const entry = find(root);
  if (!entry) return null;
  const action = entry.currentAction;
  return {
    owner: sourceOwners.has(root) ? "anim-instance" : "legacy",
    current: entry.current,
    pinned: entry.pinned,
    once: entry.once,
    timeSeconds:
      action && entry.currentOptions
        ? entry.currentOptions.startTime + action.time
        : null,
    startTime: entry.currentOptions ? entry.currentOptions.startTime : null,
    endTime: entry.currentOptions ? entry.currentOptions.endTime : null,
    speed: action ? action.getEffectiveTimeScale() : null,
    liftY: entry.holder.position.y,
    loopOnce: action ? action.loop === THREE.LoopOnce : false,
    clamped: action ? action.clampWhenFinished === true : false,
    running: action ? action.isRunning() : false,
    cloth: entry.cloth ? entry.cloth.getSnapshot() : null,
  };
}

/** Toggle legacy cloth simulation on or off for an animated asset root (used by asset-inspect). */
export function setClothEnabled(root, enabled) {
  const entry = find(root);
  if (!entry?.cloth) return false;
  const next = Boolean(enabled);
  entry.cloth.setConfig({ enabled: next });
  if (next && entry.cloth.status === "active") {
    entry.cloth.reset();
  }
  return entry.cloth.status === "active";
}

/** Release legacy mixer & cloth resources attached to an animated asset root before disposal. */
export function disposeAnimated(root) {
  if (!root) return false;
  const entry = entries.get(root);
  if (!entry) return false;
  entry.valid = false;
  entries.delete(root);
  stopLegacy(entry);
  return true;
}

function stopLegacy(entry) {
  disposeLegacyCloth(entry);
  entry.mixer.stopAllAction();
  entry.mixer.uncacheRoot(entry.inner);
  entry.current = null;
  entry.currentAction = null;
  entry.currentOptions = null;
  entry.fading = null;
  entry.once = null;
  entry.onceOptions = null;
  entry.playingOnce = false;
  entry.hasLastPosition = false;
  entry.speed = 0;
  entry.verticalSpeed = 0;
}

/**
 * Reserve one asset outer root for a snapshot-driven animator. This also reserves
 * placeholders: registering a loaded model later does not start a competing mixer.
 * Release only after the consumer has disposed or rebound its own mixer.
 */
export function acquireAnimationSource(root) {
  if (!root || root.isObject3D !== true)
    throw new TypeError("Animation source requires an Object3D root");
  if (sourceOwners.has(root))
    throw new Error("Animation source already has an owner");
  const owner = { revision: 1, active: true };
  let evidenceEntry = null;
  sourceOwners.set(root, owner);
  const initial = find(root);
  if (initial) stopLegacy(initial);
  return Object.freeze({
    read() {
      if (!owner.active || sourceOwners.get(root) !== owner) return null;
      const entry = find(root);
      if (!entry) return null;
      if (evidenceEntry !== entry) {
        evidenceEntry = entry;
        try {
          factoryFact.linkBindingSource(entry.inner, {
            slotId: entry.slotId,
            sourceClips: entry.sourceClips,
            active: () =>
              owner.active &&
              sourceOwners.get(root) === owner &&
              find(root) === entry,
          });
        } catch {}
      }
      return {
        revision: owner.revision,
        root: entry.inner,
        clips: entry.clips,
        meta: Object.freeze({
          slotId: entry.slotId,
          resource: entry.resource,
          height: entry.height,
          scale: entry.scale,
          baseY: entry.baseY,
          groundLifts: Object.freeze({ ...entry.lifts }),
          faithfulClips: Object.freeze(
            entry.clips
              .filter((clip) => entry.faithful[tail(clip.name)])
              .map((clip) => clip.name),
          ),
        }),
      };
    },
    applyWeights(weights) {
      if (!owner.active || sourceOwners.get(root) !== owner) return false;
      const entry = find(root);
      if (!entry) return false;
      let weighted = 0;
      let total = 0;
      let faithful = false;
      for (const item of weights || []) {
        if (!Number.isFinite(item.weight) || !(item.weight > 0)) continue;
        const key = tail(item.clip);
        if (!entry.sourceClips[key]) continue;
        total += item.weight;
        weighted += (entry.lifts[key] || 0) * item.weight;
        faithful ||= entry.faithful[key] === true;
        try {
          const actionKey = factoryFact.playbackKey(
            item,
            entry.sourceClips,
            key,
          );
          if (!actionKey) continue;
          factoryFact.request?.("animation", entry.slotId, actionKey);
          if (root.parent && item.playRate !== 0) {
            const fact = factoryFact(
              "animation",
              entry.slotId,
              actionKey,
              entry.resource,
            );
            if (fact) {
              fact.loaded = true;
              fact.used = true;
            }
          }
        } catch {}
      }
      // Faithful motion retains its authored vertical trajectory, including mixed poses.
      entry.holder.position.y =
        entry.baseY +
        (!faithful && total > 0 ? (weighted / total) * entry.scale : 0);
      return true;
    },
    release() {
      if (!owner.active || sourceOwners.get(root) !== owner) return false;
      owner.active = false;
      sourceOwners.delete(root);
      const entry = entries.get(root);
      if (entry?.valid) {
        entry.mixer = new THREE.AnimationMixer(entry.inner);
        for (const [key, clip] of Object.entries(entry.sourceClips))
          entry.actions[key] = entry.mixer.clipAction(clip);
        const wanted =
          entry.pinned ||
          (entry.actions.idle ? "idle" : Object.keys(entry.actions)[0]);
        if (attachedSource(entry)) {
          play(
            entry,
            wanted,
            false,
            entry.pinned ? entry.pinnedOptions : undefined,
          );
          applyLift(entry);
        }
        ensureTicking();
      }
      return true;
    },
  });
}
