const comparisonOperators = new Set(["eq", "ne", "gt", "gte", "lt", "lte"]);
const identifier = /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/;

function fail(message) {
  throw new TypeError(`Invalid animation graph: ${message}`);
}
function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function name(value) {
  return typeof value === "string" && identifier.test(value);
}
function scalar(value) {
  return (
    typeof value === "boolean" ||
    typeof value === "string" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}
function seconds(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}
function childrenOf(children) {
  if (!Array.isArray(children) || children.length === 0)
    fail("blend1d needs children");
  const clips = new Map();
  const sorted = children.map((child) => {
    if (
      !object(child) ||
      !name(child.clip) ||
      !Number.isFinite(child.threshold) ||
      (child.loop !== undefined && typeof child.loop !== "boolean") ||
      (child.syncGroup !== undefined && !name(child.syncGroup))
    )
      fail("invalid blend1d child");
    const loop = child.loop ?? true;
    const previous = clips.get(child.clip);
    if (
      previous &&
      (previous.loop !== loop || previous.syncGroup !== child.syncGroup)
    )
      fail("one clip cannot use conflicting loop or sync settings in a blend");
    clips.set(child.clip, { loop, syncGroup: child.syncGroup });
    return Object.freeze({
      threshold: child.threshold,
      clip: child.clip,
      loop,
      ...(child.syncGroup === undefined ? {} : { syncGroup: child.syncGroup }),
    });
  });
  sorted.sort((a, b) => a.threshold - b.threshold);
  if (
    sorted.some(
      (child, index) =>
        index > 0 && child.threshold === sorted[index - 1].threshold,
    )
  )
    fail("blend1d thresholds must be distinct");
  return Object.freeze(sorted);
}
function blendWeights(children, value, hasClip) {
  const available = children.filter((child) => hasClip(child.clip));
  if (available.length === 0) return [];
  let pair;
  if (value <= available[0].threshold) pair = [[available[0], 1]];
  else if (value >= available[available.length - 1].threshold)
    pair = [[available[available.length - 1], 1]];
  else {
    const right = available.findIndex((child) => child.threshold > value);
    const a = available[right - 1],
      b = available[right];
    const t = (value - a.threshold) / (b.threshold - a.threshold);
    pair = [
      [a, 1 - t],
      [b, t],
    ];
  }
  const result = new Map();
  for (const [child, weight] of pair) {
    if (weight <= 0) continue;
    const previous = result.get(child.clip);
    result.set(child.clip, {
      clip: child.clip,
      loop: child.loop,
      ...(child.syncGroup === undefined ? {} : { syncGroup: child.syncGroup }),
      weight: (previous?.weight ?? 0) + weight,
    });
  }
  return [...result.values()];
}
function freezeWeights(weights) {
  return Object.freeze(weights.map((weight) => Object.freeze(weight)));
}

/** Missing clips are removed before interpolation; surviving neighbors remain normalized. */
export function evaluateBlendTree1D(children, value, hasClip = () => true) {
  if (!Number.isFinite(value) || typeof hasClip !== "function")
    fail("blend1d needs a finite value and clip resolver");
  return freezeWeights(blendWeights(childrenOf(children), value, hasClip));
}

/**
 * Pure state selection. This module owns no Mixer, pose, transform or clock.
 * Parameter defaults are scalar values; undeclared references infer 0/false/"".
 * State time advances once per update, then resets on entry. Normalized time can
 * exceed one for loops. Missing source clips complete immediately even when a
 * fallback pose is displayed. A transition report describes this update only.
 */
export function createAnimationGraph(
  graph,
  {
    hasClip = () => true,
    durationOf = () => 0,
    loopOf = () => true,
    onClip = () => {},
  } = {},
) {
  if (
    !object(graph) ||
    !object(graph.states) ||
    typeof hasClip !== "function" ||
    typeof durationOf !== "function" ||
    typeof loopOf !== "function"
  )
    fail("expected states and clip resolvers");
  const defaults = new Map();
  if (graph.parameters !== undefined && !object(graph.parameters))
    fail("parameter defaults must be an object");
  for (const [key, value] of Object.entries(graph.parameters ?? {})) {
    if (!name(key) || !scalar(value)) fail("invalid parameter default");
    defaults.set(key, value);
  }
  function parameter(key, type) {
    if (!name(key)) fail("invalid parameter name");
    if (defaults.has(key) && typeof defaults.get(key) !== type)
      fail(`conflicting parameter type: ${key}`);
    if (!defaults.has(key))
      defaults.set(
        key,
        type === "number" ? 0 : type === "boolean" ? false : "",
      );
  }
  const states = new Map();
  for (const [key, state] of Object.entries(graph.states)) {
    if (!name(key) || !object(state)) fail("invalid state");
    if (state.type === "clip") {
      if (
        !name(state.clip) ||
        (state.loop !== undefined && typeof state.loop !== "boolean")
      )
        fail(`invalid clip state: ${key}`);
      states.set(
        key,
        Object.freeze({
          type: "clip",
          clip: state.clip,
          loop: state.loop ?? true,
        }),
      );
    } else if (state.type === "blend1d") {
      parameter(state.parameter, "number");
      states.set(
        key,
        Object.freeze({
          type: "blend1d",
          parameter: state.parameter,
          children: childrenOf(state.children),
        }),
      );
    } else if (state.type === "blendDirect") {
      if (
        !Array.isArray(state.children) ||
        state.children.length < 1 ||
        state.children.length > 128
      )
        fail("invalid direct blend children");
      const seen = new Set();
      const children = state.children.map((child) => {
        if (
          !object(child) ||
          !name(child.clip) ||
          seen.has(child.clip) ||
          (child.loop !== undefined && typeof child.loop !== "boolean") ||
          (child.syncGroup !== undefined && !name(child.syncGroup))
        )
          fail("invalid direct blend child");
        parameter(child.parameter, "number");
        seen.add(child.clip);
        return Object.freeze({
          clip: child.clip,
          parameter: child.parameter,
          loop: child.loop ?? true,
          ...(child.syncGroup ? { syncGroup: child.syncGroup } : {}),
        });
      });
      states.set(
        key,
        Object.freeze({
          type: "blendDirect",
          children: Object.freeze(children),
        }),
      );
    } else fail(`unknown state type: ${key}`);
  }
  if (!states.has(graph.initial)) fail("initial state does not exist");
  const initial = graph.initial;
  const fallbackClip = graph.fallbackClip;
  if (fallbackClip !== undefined && !name(fallbackClip))
    fail("invalid fallback clip");
  const maxTransitions = graph.maxTransitions ?? 4;
  if (
    !Number.isInteger(maxTransitions) ||
    maxTransitions < 1 ||
    maxTransitions > 32
  )
    fail("maxTransitions must be between 1 and 32");
  if (graph.transitions !== undefined && !Array.isArray(graph.transitions))
    fail("transitions must be an array");
  const transitions = (graph.transitions ?? [])
    .map((transition, order) => {
      if (
        !object(transition) ||
        (transition.from !== "*" && !states.has(transition.from)) ||
        !states.has(transition.to)
      )
        fail("transition references an unknown state");
      const priority = transition.priority ?? 0;
      const blendSeconds = transition.blendSeconds ?? 0.15;
      if (
        !Number.isFinite(priority) ||
        !seconds(blendSeconds) ||
        (transition.exitTime !== undefined && !seconds(transition.exitTime)) ||
        (transition.completed !== undefined && transition.completed !== true)
      )
        fail("invalid transition timing or priority");
      if (
        transition.conditions !== undefined &&
        !Array.isArray(transition.conditions)
      )
        fail("transition conditions must be an array");
      const conditions = (transition.conditions ?? []).map((condition) => {
        if (!object(condition)) fail("invalid condition");
        if (Object.hasOwn(condition, "trigger")) {
          if (!name(condition.trigger) || Object.keys(condition).length !== 1)
            fail("invalid trigger condition");
          return Object.freeze({ trigger: condition.trigger });
        }
        if (!comparisonOperators.has(condition.op) || !scalar(condition.value))
          fail("invalid parameter condition");
        if (
          condition.op !== "eq" &&
          condition.op !== "ne" &&
          typeof condition.value !== "number"
        )
          fail("ordered conditions require numbers");
        parameter(condition.parameter, typeof condition.value);
        return Object.freeze({
          parameter: condition.parameter,
          op: condition.op,
          value: condition.value,
        });
      });
      return Object.freeze({
        from: transition.from,
        to: transition.to,
        priority,
        blendSeconds,
        exitTime: transition.exitTime,
        completed: transition.completed === true,
        conditions: Object.freeze(conditions),
        order,
      });
    })
    .sort((a, b) => b.priority - a.priority || a.order - b.order);

  function evaluateState(key, time, parameters) {
    const state = states.get(key);
    const selected =
      state.type === "clip"
        ? hasClip(state.clip)
          ? [{ clip: state.clip, weight: 1, loop: state.loop }]
          : []
        : state.type === "blendDirect"
          ? (() => {
              const weights = state.children
                .filter((c) => hasClip(c.clip))
                .map((c) => ({
                  ...c,
                  weight: Math.max(0, parameters.get(c.parameter)),
                }));
              const sum = weights.reduce((total, c) => total + c.weight, 0);
              if (!Number.isFinite(sum))
                fail("direct weights exceed finite range");
              return sum > 0
                ? weights
                    .filter((c) => c.weight > 0)
                    .map((c) => ({ ...c, weight: c.weight / sum }))
                : [];
            })()
          : blendWeights(
              state.children,
              parameters.get(state.parameter),
              hasClip,
            );
    const active = selected.map((entry) => ({
      ...entry,
      loop: entry.loop && loopOf(entry.clip),
    }));
    let duration = 0;
    let completed = true;
    for (const entry of active) {
      const resolved = durationOf(entry.clip);
      const clipDuration = seconds(resolved) ? resolved : 0;
      duration += clipDuration * entry.weight;
      if (clipDuration > 0 && (entry.loop || time + 1e-9 < clipDuration))
        completed = false;
    }
    const weights =
      active.length > 0 || !fallbackClip || !hasClip(fallbackClip)
        ? active
        : [{ clip: fallbackClip, weight: 1, loop: true }];
    return {
      weights,
      duration,
      completed,
      normalizedTime: duration > 0 ? time / duration : 1,
    };
  }
  function matches(condition, parameters, triggers) {
    if (condition.trigger !== undefined) return triggers.has(condition.trigger);
    const a = parameters.get(condition.parameter),
      b = condition.value;
    switch (condition.op) {
      case "eq":
        return a === b;
      case "ne":
        return a !== b;
      case "gt":
        return a > b;
      case "gte":
        return a >= b;
      case "lt":
        return a < b;
      case "lte":
        return a <= b;
      default:
        return false;
    }
  }

  for (const state of states.values()) {
    if (state.type === "clip") onClip(state.clip);
    else for (const child of state.children) onClip(child.clip);
  }
  if (fallbackClip) onClip(fallbackClip);

  let state = initial,
    stateTime = 0,
    sequence = 0;
  return Object.freeze({
    reset() {
      state = initial;
      stateTime = 0;
    },
    acceptsParameter(key, value) {
      return (
        name(key) &&
        scalar(value) &&
        (!defaults.has(key) || typeof value === typeof defaults.get(key))
      );
    },
    update(dt, parameters = {}, triggers = new Set()) {
      if (
        !seconds(dt) ||
        dt > 60 ||
        !object(parameters) ||
        !(triggers instanceof Set)
      )
        fail("update needs dt in 0..60, parameters and a trigger Set");
      const values = new Map();
      for (const [key, fallback] of defaults) {
        const value =
          Object.hasOwn(parameters, key) && parameters[key] !== undefined
            ? parameters[key]
            : fallback;
        if (!scalar(value) || typeof value !== typeof fallback)
          fail(`invalid parameter: ${key}`);
        values.set(key, value);
      }
      if ([...triggers].some((trigger) => !name(trigger)))
        fail("invalid trigger");
      // Stage every change, including trigger consumption, until evaluation succeeds.
      const remaining = new Set(triggers),
        consumed = new Set();
      let nextState = state,
        nextTime = stateTime + dt,
        nextSequence = sequence;
      let report = null;
      let evaluation = evaluateState(nextState, nextTime, values);
      for (let count = 0; count < maxTransitions; count++) {
        const transition = transitions.find(
          (candidate) =>
            (candidate.from === "*" || candidate.from === nextState) &&
            (candidate.to !== nextState || candidate.from !== "*") &&
            (!candidate.completed || evaluation.completed) &&
            (candidate.exitTime === undefined ||
              evaluation.duration === 0 ||
              evaluation.normalizedTime + 1e-9 >= candidate.exitTime) &&
            candidate.conditions.every((condition) =>
              matches(condition, values, remaining),
            ),
        );
        if (!transition) break;
        for (const condition of transition.conditions) {
          if (condition.trigger !== undefined) {
            remaining.delete(condition.trigger);
            consumed.add(condition.trigger);
          }
        }
        nextState = transition.to;
        nextTime = 0;
        report = Object.freeze({
          from: state,
          to: nextState,
          blendSeconds: transition.blendSeconds,
          sequence: ++nextSequence,
        });
        evaluation = evaluateState(nextState, nextTime, values);
      }
      const result = Object.freeze({
        state: nextState,
        stateTime: nextTime,
        normalizedTime: evaluation.normalizedTime,
        weights: freezeWeights(evaluation.weights),
        transition: report,
      });
      state = nextState;
      stateTime = nextTime;
      sequence = nextSequence;
      for (const trigger of consumed) triggers.delete(trigger);
      return result;
    },
  });
}
