import * as THREE from "three";
import { factoryFact } from "../factory-usage.js";
import { createAnimationGraph } from "./animation-graph.js";
import { createMontagePlayer } from "./animation-montage.js";
import {
  createBasicLocomotionGraph,
  createMovementAnimationInput,
} from "./basic-locomotion.js";

import { calibratedBinding, motionProfileStatus } from "./motion-profile.js";

const owners = new WeakMap();
const positive = (value) => Number.isFinite(value) && value > 0;
const modulo = (value) => ((value % 1) + 1) % 1;
const tail = (name) => name.split(":").pop().toLowerCase();
const identifier = /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/;

function configuration(bindings) {
  if (!bindings || typeof bindings !== "object" || Array.isArray(bindings))
    throw new Error("invalid_animation_bindings");
  const result = new Map();
  for (const [semantic, value] of Object.entries(bindings)) {
    const binding = typeof value === "string" ? { clip: value } : { ...value };
    if (
      typeof binding.clip !== "string" ||
      !binding.clip ||
      (binding.nominalSpeed !== undefined &&
        (!Number.isFinite(binding.nominalSpeed) || binding.nominalSpeed < 0)) ||
      (binding.playRate !== undefined && !positive(binding.playRate)) ||
      (binding.phaseOffset !== undefined &&
        !Number.isFinite(binding.phaseOffset)) ||
      (binding.syncGroup !== undefined &&
        (typeof binding.syncGroup !== "string" || !binding.syncGroup)) ||
      (binding.retime !== undefined && typeof binding.retime !== "boolean") ||
      (binding.loop !== undefined && typeof binding.loop !== "boolean") ||
      (binding.inPlace !== undefined && typeof binding.inPlace !== "boolean") ||
      (binding.stripVerticalMotion !== undefined &&
        typeof binding.stripVerticalMotion !== "boolean") ||
      (binding.rootBone !== undefined &&
        (typeof binding.rootBone !== "string" || !binding.rootBone)) ||
      (binding.stripVerticalMotion && !binding.inPlace) ||
      (binding.fallback !== undefined && typeof binding.fallback !== "string")
    )
      throw new Error("invalid_animation_binding");
    result.set(semantic, Object.freeze(binding));
  }
  return result;
}

/** Animation owns the visual subtree only. Movement owns the root transform. */
function presentationClip(source, binding, root, report) {
  const tracks = [];
  let adapted = false;
  // In-Place sources already contain meaningful pelvis sway. Only an explicit
  // conversion request removes translation, and only on a resolved skeleton root.
  let rootBone = binding.rootBone;
  if (binding.inPlace && !rootBone) {
    const roots = [];
    root.traverse((node) => {
      if (node.isBone && !node.parent?.isBone) roots.push(node);
    });
    if (roots.length === 1) rootBone = roots[0].name;
    else report("root_bone_mapping_required", source.name);
  }
  for (const track of source.tracks) {
    const target = THREE.PropertyBinding.parseTrackName(track.name);
    const rootTarget =
      !target.objectName &&
      (!target.nodeName ||
        target.nodeName === root.name ||
        target.nodeName === root.uuid ||
        target.nodeName === ".");
    if (
      rootTarget &&
      ["position", "quaternion", "rotation", "scale"].includes(
        target.propertyName,
      )
    ) {
      report("root_transform_excluded", source.name);
      continue;
    }
    const copy = track.clone();
    const bone =
      target.objectName === "bones" ? target.objectIndex : target.nodeName;
    if (
      binding.inPlace &&
      rootBone &&
      bone === rootBone &&
      target.propertyName === "position"
    ) {
      const factory = copy.createInterpolant;
      copy.createInterpolant = function (result) {
        const interpolant = factory.call(this, result);
        const evaluate = interpolant.evaluate;
        const initial = Array.from(
          // Three passes a null result buffer until the action binds its mixer.
          // Use a separate interpolant with its own buffer for the reference pose.
          factory.call(this).evaluate(binding.startTime ?? 0),
        );
        interpolant.evaluate = function (time) {
          const values = evaluate.call(this, time);
          if (target.propertyIndex === undefined) {
            values[0] = initial[0];
            values[2] = initial[2];
            if (binding.stripVerticalMotion) values[1] = initial[1];
          } else if (
            ["x", "z", "0", "2"].includes(target.propertyIndex) ||
            binding.stripVerticalMotion
          )
            values[0] = initial[0];
          return values;
        };
        return interpolant;
      };
      if (factory.isInterpolantFactoryMethodGLTFCubicSpline)
        copy.createInterpolant.isInterpolantFactoryMethodGLTFCubicSpline = true;
      adapted = true;
    }
    tracks.push(copy);
  }
  if (binding.inPlace && !adapted)
    report("in_place_track_missing", source.name);
  // Original provider clips and their buffers are never rewritten.
  return new THREE.AnimationClip(
    source.name,
    source.duration,
    tracks,
    THREE.NormalAnimationBlendMode,
  );
}

/**
 * A per-visual graph, mixer and fullBody montage slot. Consumes prepared animation
 * parameters and a logical tick; never discovers components or interprets movement.
 */
// Public compatibility boundary. New assembly supplies prepared inputs directly.
export function createAnimInstance(options = {}) {
  const player = createAnimationPlayer({
    ...options,
    graph: options.graph ?? createBasicLocomotionGraph(),
  });
  let mapMovement;
  return Object.freeze({
    ...player,
    update(dt, input) {
      if (input && !("parameters" in input) && "velocity" in input) {
        const state = player.getSnapshot();
        if (state.disposed || input.tick < state.tick) return false;
        // Preserve validation before advancing the legacy mapper's history.
        if (
          !Number.isFinite(dt) ||
          dt < 0 ||
          dt > 30 ||
          !Number.isSafeInteger(input.tick) ||
          input.tick < 0
        )
          return player.update(dt, input);
        mapMovement ??= createMovementAnimationInput(options);
        input = mapMovement(dt, input);
      }
      return player.update(dt, input);
    },
  });
}

function createAnimationPlayer({
  root,
  clips = [],
  graph,
  bindings = {},
  montages = {},
  missingClipPolicy = "hold",
  speedMatching,
  clipMetadata = null,
} = {}) {
  if (!["hold", "bind-pose"].includes(missingClipPolicy))
    throw new Error("invalid_missing_clip_policy");
  const explicitSpeedMatching = speedMatching !== undefined;
  let speedConfig = speedMatching === undefined ? {} : speedMatching;
  if (speedConfig === "auto") speedConfig = {};
  if (speedConfig === "off") speedConfig = { enabled: false };
  if (
    !speedConfig ||
    typeof speedConfig !== "object" ||
    Array.isArray(speedConfig)
  )
    throw new Error("invalid_speed_matching");
  const settings = {
    enabled: speedConfig.enabled ?? true,
    minRate: speedConfig.minRate ?? 0.5,
    maxRate: speedConfig.maxRate ?? 2,
    speedParameter: speedConfig.speedParameter ?? "rawSpeed",
    explicit:
      explicitSpeedMatching &&
      (speedMatching === "auto" ||
        (typeof speedMatching === "object" &&
          speedMatching !== null &&
          (speedMatching.enabled ?? true) === true)),
  };
  if (
    typeof settings.enabled !== "boolean" ||
    !positive(settings.minRate) ||
    !positive(settings.maxRate) ||
    settings.maxRate < settings.minRate ||
    typeof settings.speedParameter !== "string" ||
    !identifier.test(settings.speedParameter)
  )
    throw new Error("invalid_speed_matching");
  let definitions = configuration(bindings);
  let activeClipMetadata = clipMetadata;
  const diagnostics = new Map();
  const report = (code, clip) =>
    diagnostics.set(`${code}:${clip}`, Object.freeze({ code, clip }));
  const identity = {};
  let visual = null;
  let mixer = null;
  let sourceClips = [];
  let resolved = new Map();
  let trackValidity = new WeakMap();
  const channels = new Map();
  const phases = new Map();
  const phaseRates = new Map();
  const overrides = new Map();
  const triggers = new Set();
  let disposed = false;
  let lastTick = -1;
  let previousBase = [];
  let fading = null;
  let frame = null;
  let parameterFrame = null;
  let finalWeights = [];
  let inputNames = new Set();
  let capabilities = null;
  let playRateScale = 1;
  let activeRootScale = 1;

  function lookup(name) {
    const exact = sourceClips.filter((clip) => clip.name === name);
    const candidates = exact.length
      ? exact
      : sourceClips.filter((clip) => tail(clip.name) === tail(name));
    if (candidates.length > 1) report("ambiguous_clip", name);
    return candidates.length === 1 ? candidates[0] : null;
  }
  function rememberBinding(semantic, binding) {
    resolved.set(semantic, binding);
    try {
      if (binding && consumed.has(semantic))
        factoryFact.noteBinding(visual, binding.source);
    } catch {}
    return binding;
  }
  function resolve(semantic, seen = new Set()) {
    if (resolved.has(semantic)) return resolved.get(semantic);
    if (seen.has(semantic)) {
      report("binding_fallback_cycle", semantic);
      return null;
    }
    seen.add(semantic);
    const definition = definitions.get(semantic) ?? { clip: semantic };
    const source = lookup(definition.clip);
    if (!source) {
      report("missing_clip", semantic);
      const fallback = definition.fallback
        ? resolve(definition.fallback, seen)
        : null;
      return rememberBinding(semantic, fallback);
    }
    const start = definition.startTime ?? 0;
    const end = definition.endTime ?? source.duration;
    if (
      !Number.isFinite(start) ||
      start < 0 ||
      !Number.isFinite(end) ||
      end <= start ||
      end > source.duration
    ) {
      report("invalid_clip_range", semantic);
      resolved.set(semantic, null);
      return null;
    }
    if (!trackValidity.has(source)) {
      try {
        for (const track of source.tracks) {
          if (typeof track?.clone !== "function")
            throw new Error("invalid_track");
          THREE.PropertyBinding.parseTrackName(track.name);
        }
        trackValidity.set(source, true);
      } catch {
        trackValidity.set(source, false);
      }
    }
    if (!trackValidity.get(source)) {
      report("invalid_clip_tracks", semantic);
      resolved.set(semantic, null);
      return null;
    }
    const value = {
      ...calibratedBinding(
        visual,
        source,
        definition,
        semantic,
        settings.enabled,
        activeClipMetadata,
      ),
      ...definition,
      semantic,
      source,
      start,
      end,
      duration: end - start,
      playRate: definition.playRate ?? 1,
      phaseOffset: definition.phaseOffset ?? 0,
      // Availability inspection must not clone every unplayed provider track.
      clip: null,
    };
    return rememberBinding(semantic, value);
  }
  function validateSource(nextRoot, nextClips) {
    if (
      !nextRoot?.isObject3D ||
      !Array.isArray(nextClips) ||
      nextClips.some(
        (clip) =>
          typeof clip?.name !== "string" ||
          !positive(clip.duration) ||
          !Array.isArray(clip.tracks),
      )
    )
      throw new Error("invalid_animation_source");
    let occupied = false;
    for (let ancestor = nextRoot; ancestor; ancestor = ancestor.parent)
      if (owners.has(ancestor) && owners.get(ancestor) !== identity)
        occupied = true;
    nextRoot.traverse((node) => {
      if (owners.has(node) && owners.get(node) !== identity) occupied = true;
    });
    if (occupied) throw new Error("animation_root_already_owned");
  }
  function releaseMixer() {
    if (mixer) {
      mixer.stopAllAction();
      mixer.uncacheRoot(visual);
    }
    if (visual && owners.get(visual) === identity) owners.delete(visual);
    channels.clear();
  }
  function bind(nextRoot, nextClips) {
    validateSource(nextRoot, nextClips);
    releaseMixer();
    visual = nextRoot;
    sourceClips = nextClips.slice();
    resolved = new Map();
    trackValidity = new WeakMap();
    diagnostics.clear();
    mixer = new THREE.AnimationMixer(visual);
    owners.set(visual, identity);
    // Preflight declared states and montages, including ones not played yet.
    // This describes the actual delivered clips, never provider request status.
    capabilities = Object.freeze({
      motionProfile: motionProfileStatus(visual, activeClipMetadata),
      clips: Object.freeze(sourceClips.map((clip) => clip.name)),
      bindings: Object.freeze(
        [...referenced].map((semantic) => {
          const binding = resolve(semantic);
          return Object.freeze({
            semantic,
            requestedClip: definitions.get(semantic)?.clip ?? semantic,
            sourceClip: binding?.source.name ?? null,
            nominalSpeed: binding?.nominalSpeed ?? null,
            retime: binding?.retime === true,
            status: !binding
              ? "missing"
              : binding.semantic === semantic
                ? "available"
                : "fallback",
          });
        }),
      ),
    });
  }
  // Validate the graph before claiming a visual so malformed configuration cannot leak ownership.
  validateSource(root, clips);
  sourceClips = clips.slice();
  visual = root;
  const consumed = new Set();
  const onClip = (semantic) => consumed.add(semantic);
  const machine = createAnimationGraph(graph, {
    onClip,
    hasClip: (semantic) => resolve(semantic) !== null,
    loopOf: (semantic) => resolve(semantic)?.loop !== false,
    durationOf: (semantic) => {
      const binding = resolve(semantic);
      return binding ? binding.duration / binding.playRate : 0;
    },
  });
  const montage = createMontagePlayer({
    definitions: montages,
    resolve,
    onClip,
  });
  const referenced = new Set(definitions.keys());
  for (const state of Object.values(graph.states)) {
    if (state.type === "clip") referenced.add(state.clip);
    else for (const child of state.children) referenced.add(child.clip);
  }
  if (graph.fallbackClip) referenced.add(graph.fallbackClip);
  for (const definition of Object.values(montages))
    referenced.add(definition.clip);
  bind(root, clips);

  function groupPhases(weights, dt, params, advanced = new Set()) {
    const groups = new Map();
    for (const sample of weights) {
      const binding = resolve(sample.clip);
      const group = binding?.syncGroup ?? sample.syncGroup;
      if (
        !binding ||
        !group ||
        advanced.has(group) ||
        sample.loop === false ||
        binding.loop === false ||
        !(sample.weight > 0)
      )
        continue;
      // Idle has no stride. Never let it dilute a moving group's reference stride.
      if (binding.nominalSpeed === 0) continue;
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group).push({ binding, weight: sample.weight });
    }
    for (const [name, members] of groups) {
      const total = members.reduce((sum, member) => sum + member.weight, 0);
      const stride =
        (members.reduce(
          (sum, member) =>
            sum +
            member.weight *
              (member.binding.nominalSpeed ?? 0) *
              member.binding.duration,
          0,
        ) /
          total) *
        activeRootScale;
      const natural =
        members.reduce(
          (sum, member) =>
            sum +
            (member.weight * member.binding.playRate) / member.binding.duration,
          0,
        ) / total;
      const rawSpeed = params[settings.speedParameter];
      const hasSpeed = Number.isFinite(rawSpeed);
      const membersCalibrated = members.every(
        (member) =>
          member.binding.retime === true && member.binding.nominalSpeed > 0,
      );
      const calibrated = settings.enabled && hasSpeed && membersCalibrated;
      let rate = natural;
      if (calibrated)
        rate =
          rawSpeed > 1e-5
            ? Math.min(
                natural * settings.maxRate,
                Math.max(natural * settings.minRate, rawSpeed / stride),
              )
            : 0;
      if (!calibrated && settings.enabled) {
        if (!hasSpeed && membersCalibrated && settings.explicit) {
          for (const member of members)
            report(
              "speed_matching_missing_speed_input",
              member.binding.semantic,
            );
        } else if (!membersCalibrated) {
          for (const member of members)
            report("speed_matching_disabled", member.binding.semantic);
        }
      }
      phaseRates.set(name, {
        rate,
        limited:
          calibrated &&
          rawSpeed > 1e-5 &&
          Math.abs(rate - rawSpeed / stride) > 1e-8,
      });
      phases.set(name, modulo((phases.get(name) ?? 0) + dt * rate));
      advanced.add(name);
    }
    return advanced;
  }
  function playbackRate(binding, params, loop) {
    if (!loop || !settings.enabled || !binding.retime) return binding.playRate;
    const rawSpeed = params[settings.speedParameter];
    if (!Number.isFinite(rawSpeed)) {
      if (settings.explicit)
        report("speed_matching_missing_speed_input", binding.semantic);
      return binding.playRate;
    }
    if (binding.nominalSpeed > 0) {
      const effectiveNominal = binding.nominalSpeed * activeRootScale;
      return rawSpeed > 1e-5
        ? Math.min(
            binding.playRate * settings.maxRate,
            Math.max(
              binding.playRate * settings.minRate,
              rawSpeed / effectiveNominal,
            ),
          )
        : 0;
    }
    report("speed_matching_unavailable", binding.semantic);
    return binding.playRate;
  }
  function baseSamples(result, dt, params) {
    if (result.weights.length === 0) {
      if (missingClipPolicy === "hold") {
        fading = null;
        report(
          previousBase.length
            ? "missing_state_pose_held"
            : "missing_state_pose_unavailable",
          result.state,
        );
        // Keep the exact previous evaluated base pose. Explicit graph/binding
        // fallbacks already yielded weights and therefore take precedence.
        return previousBase;
      }
      report("missing_state_bind_pose", result.state);
    }
    const advancedGroups = groupPhases(result.weights, dt, params);
    const advancedClips = new Set();
    const current = [];
    for (const sample of result.weights) {
      const binding = resolve(sample.clip);
      if (!binding || !(sample.weight > 0)) continue;
      const loop = sample.loop !== false && binding.loop !== false;
      const group = binding.syncGroup ?? sample.syncGroup;
      let offset;
      if (loop && group && phases.has(group) && binding.nominalSpeed !== 0) {
        offset =
          modulo(phases.get(group) + binding.phaseOffset) * binding.duration;
      } else {
        const key = `clip:${sample.clip}`;
        let phase = phases.get(key) ?? 0;
        const rate = playbackRate(binding, params, loop);
        if (loop) {
          phase = modulo(phase + (dt * rate) / binding.duration);
          phases.set(key, phase);
          advancedClips.add(key);
          offset = modulo(phase + binding.phaseOffset) * binding.duration;
        } else offset = Math.min(binding.duration, result.stateTime * rate);
      }
      current.push({
        key: `base:${sample.clip}`,
        semantic: sample.clip,
        binding,
        loop,
        syncGroup: group,
        weight: sample.weight,
        time: binding.start + offset,
        layer: "base",
      });
    }
    if (result.transition) fading = null;
    if (
      result.transition &&
      previousBase.length &&
      result.transition.blendSeconds > 0
    ) {
      fading = {
        samples: previousBase.map((sample, index) => ({
          ...sample,
          key: `fade:${result.transition.sequence}:${index}`,
        })),
        elapsed: 0,
        duration: result.transition.blendSeconds,
      };
    }
    if (fading) {
      // The incoming gait drives shared groups. Groups that only exist in the
      // outgoing state still tick until their fade is complete.
      groupPhases(
        fading.samples.map((sample) => ({ ...sample, clip: sample.semantic })),
        dt,
        params,
        advancedGroups,
      );
      fading.samples = fading.samples.map((sample) => {
        const { binding, loop, syncGroup } = sample;
        let time;
        if (loop) {
          let phase;
          if (syncGroup && binding.nominalSpeed !== 0)
            phase = phases.get(syncGroup);
          else {
            const key = `clip:${sample.semantic}`;
            phase = phases.get(key) ?? 0;
            if (!advancedClips.has(key)) {
              phase = modulo(
                phase +
                  (dt * playbackRate(binding, params, true)) / binding.duration,
              );
              phases.set(key, phase);
              advancedClips.add(key);
            }
          }
          time =
            binding.start +
            modulo(phase + binding.phaseOffset) * binding.duration;
        } else
          time = Math.min(binding.end, sample.time + dt * binding.playRate);
        return { ...sample, time };
      });
      fading.elapsed += dt;
      const alpha = Math.min(1, fading.elapsed / fading.duration);
      const mixed = [
        ...fading.samples.map((sample) => ({
          ...sample,
          weight: sample.weight * (1 - alpha),
        })),
        ...current.map((sample) => ({
          ...sample,
          weight: sample.weight * alpha,
        })),
      ];
      if (alpha === 1) fading = null;
      return mixed.filter((sample) => sample.weight > 1e-8);
    }
    return current;
  }
  function apply(samples) {
    const active = new Set(samples.map((sample) => sample.key));
    for (const [key, entry] of channels) {
      if (active.has(key)) continue;
      entry.action.stop();
      mixer.uncacheClip(entry.clip);
      channels.delete(key);
    }
    for (const sample of samples) {
      let entry = channels.get(sample.key);
      if (!entry) {
        // Each channel needs a distinct identity: a montage can use the base clip at another time.
        sample.binding.clip ??= presentationClip(
          sample.binding.source,
          sample.binding,
          visual,
          report,
        );
        const clip = sample.binding.clip.clone();
        const action = mixer.clipAction(clip);
        action.play();
        action.paused = true;
        entry = { action, clip };
        channels.set(sample.key, entry);
      }
      entry.action.enabled = true;
      entry.action.time = sample.time;
      entry.action.setEffectiveWeight(sample.weight);
    }
    mixer.update(0);
    finalWeights = samples.map((sample) =>
      Object.freeze({
        clip: sample.binding.source.name,
        semantic: sample.semantic,
        weight: sample.weight,
        time: sample.time,
        layer: sample.layer,
        nominalSpeed: sample.binding.nominalSpeed ?? null,
        playRate:
          (sample.loop && sample.syncGroup && phaseRates.has(sample.syncGroup)
            ? phaseRates.get(sample.syncGroup).rate * sample.binding.duration
            : playbackRate(sample.binding, parameterFrame, sample.loop)) *
          playRateScale,
        speedLimited:
          sample.loop && phaseRates.get(sample.syncGroup)?.limited === true,
      }),
    );
    try {
      for (let i = 0; i < samples.length; i++)
        factoryFact.weightSources.set(
          finalWeights[i],
          samples[i].binding.source,
        );
    } catch {}
  }
  function evaluatePose(dt) {
    previousBase = baseSamples(frame, dt, parameterFrame);
    montage.update(dt);
    const slots = montage.samples();
    const overlayWeight = slots.reduce((sum, sample) => sum + sample.weight, 0);
    const samples = previousBase.map((sample) => ({
      ...sample,
      weight: sample.weight * (1 - overlayWeight),
    }));
    for (const sample of slots) {
      const binding = resolve(sample.semantic);
      if (binding)
        samples.push({
          key: `montage:${sample.id}`,
          semantic: sample.semantic,
          binding,
          weight: sample.weight,
          time: binding.start + Math.min(binding.duration, sample.time),
          layer: "montage",
        });
    }
    apply(samples.filter((sample) => sample.weight > 1e-8));
  }

  const instance = {
    update(dt, input) {
      if (disposed) return false;
      if (!Number.isFinite(dt) || dt < 0 || dt > 30)
        throw new Error("invalid_animation_delta");
      if (!Number.isSafeInteger(input?.tick) || input.tick < 0)
        throw new Error("invalid_animation_tick");
      if (input.tick < lastTick) return false;
      const values = input.parameters;
      if (!values || typeof values !== "object" || Array.isArray(values))
        throw new TypeError("Animation input requires parameters");
      inputNames = new Set(Object.keys(values));
      parameterFrame = Object.freeze({
        ...Object.fromEntries(overrides),
        ...values,
        tick: input.tick,
      });
      if (input.reset) {
        fading = null;
        previousBase = [];
      }
      activeRootScale = positive(input.rootScale) ? input.rootScale : 1;
      const scaledDt = dt * playRateScale;
      frame = machine.update(scaledDt, parameterFrame, triggers);
      evaluatePose(scaledDt);
      lastTick = input.tick;
      return true;
    },
    setPlayRate(value) {
      if (disposed || !Number.isFinite(value) || value < 0 || value > 100)
        return false;
      playRateScale = value;
      return true;
    },
    getPlayRate() {
      return playRateScale;
    },
    reset({
      clearParameters = false,
      clearMontage = true,
      clearEvents = true,
      resetPlayRate = true,
    } = {}) {
      if (disposed) return false;
      machine.reset();
      phases.clear();
      phaseRates.clear();
      fading = null;
      previousBase = [];
      triggers.clear();
      if (resetPlayRate) playRateScale = 1;
      if (clearParameters) overrides.clear();
      if (clearMontage) montage.reset({ clearEvents });
      else if (clearEvents) montage.drainEvents();
      const resetTick = Math.max(0, lastTick);
      parameterFrame = Object.freeze({
        ...Object.fromEntries(overrides),
        tick: resetTick,
      });
      frame = machine.update(0, parameterFrame, triggers);
      evaluatePose(0);
      return true;
    },
    setParameter(name, value) {
      if (
        disposed ||
        typeof name !== "string" ||
        !machine.acceptsParameter(name, value)
      )
        return false;
      // Supplied inputs are authoritative; gameplay setters own the other parameters.
      if (name === "tick" || inputNames.has(name)) return false;
      overrides.set(name, value);
      return true;
    },
    trigger(name) {
      if (disposed || typeof name !== "string" || !identifier.test(name))
        return false;
      triggers.add(name);
      return true;
    },
    playMontage(name, options) {
      return montage.play(name, options);
    },
    pauseMontage(options) {
      return montage.pause(options);
    },
    resumeMontage(options) {
      return montage.resume(options);
    },
    stopMontage(options) {
      return montage.stop(options);
    },
    drainEvents() {
      return montage.drainEvents();
    },
    getCapabilities() {
      return capabilities;
    },
    getSnapshot() {
      return Object.freeze({
        tick: lastTick,
        state: frame?.state ?? graph.initial,
        stateTime: frame?.stateTime ?? 0,
        normalizedTime: frame?.normalizedTime ?? 0,
        parameters: parameterFrame,
        phases: Object.freeze(Object.fromEntries(phases)),
        weights: Object.freeze(finalWeights.slice()),
        montage: montage.getSnapshot(),
        diagnostics: Object.freeze([...diagnostics.values()]),
        disposed,
      });
    },
    rebind({
      root: nextRoot,
      clips: nextClips = [],
      bindings: nextBindings,
      clipMetadata: nextClipMetadata,
    }) {
      if (disposed) return false;
      validateSource(nextRoot, nextClips);
      const nextDefinitions =
        nextBindings === undefined ? definitions : configuration(nextBindings);
      definitions = nextDefinitions;
      activeClipMetadata =
        nextClipMetadata === undefined ? null : nextClipMetadata;
      bind(nextRoot, nextClips);
      fading = null;
      previousBase = [];
      finalWeights = [];
      montage.revalidate();
      if (frame) evaluatePose(0);
      return true;
    },
    dispose() {
      if (disposed) return false;
      disposed = true;
      montage.dispose();
      releaseMixer();
      resolved.clear();
      sourceClips = [];
      previousBase = [];
      fading = null;
      finalWeights = [];
      return true;
    },
  };
  return Object.freeze(instance);
}
