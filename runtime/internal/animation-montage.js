// One full-body slot. Logical time is supplied by AnimInstance, never by the renderer.
export function createMontagePlayer({
  definitions = {},
  resolve,
  onClip = () => {},
}) {
  if (
    typeof resolve !== "function" ||
    !definitions ||
    typeof definitions !== "object"
  )
    throw new Error("invalid_montage_configuration");
  const catalog = new Map();
  for (const [name, value] of Object.entries(definitions)) {
    if (!value || typeof value !== "object" || typeof value.clip !== "string")
      throw new Error("invalid_montage_definition");
    const definition = {
      clip: value.clip,
      startTime: value.startTime ?? 0,
      endTime: value.endTime,
      duration: value.duration,
      playRate: value.playRate ?? 1,
      blendIn: value.blendIn ?? 0.12,
      blendOut: value.blendOut ?? 0.15,
      priority: value.priority ?? 0,
      interruptible: value.interruptible ?? true,
      loop: value.loop ?? false,
      holdAt: value.holdAt,
      holdRatio: value.holdRatio,
    };
    if (
      !Number.isFinite(definition.startTime) ||
      definition.startTime < 0 ||
      (definition.endTime !== undefined &&
        (!Number.isFinite(definition.endTime) ||
          definition.endTime <= definition.startTime)) ||
      (definition.duration !== undefined &&
        (!Number.isFinite(definition.duration) ||
          definition.duration <= 0 ||
          value.playRate !== undefined)) ||
      !Number.isFinite(definition.playRate) ||
      definition.playRate <= 0 ||
      !Number.isFinite(definition.blendIn) ||
      definition.blendIn < 0 ||
      !Number.isFinite(definition.blendOut) ||
      definition.blendOut < 0 ||
      !Number.isFinite(definition.priority) ||
      typeof definition.interruptible !== "boolean" ||
      typeof definition.loop !== "boolean" ||
      (definition.holdAt !== undefined &&
        (!Number.isFinite(definition.holdAt) ||
          definition.holdAt < definition.startTime ||
          (definition.endTime !== undefined &&
            definition.holdAt > definition.endTime) ||
          definition.loop)) ||
      (definition.holdRatio !== undefined &&
        (!Number.isFinite(definition.holdRatio) ||
          definition.holdRatio < 0 ||
          definition.holdRatio > 1 ||
          value.holdAt !== undefined ||
          definition.loop))
    )
      throw new Error("invalid_montage_definition");
    catalog.set(name, Object.freeze(definition));
  }
  for (const definition of catalog.values()) onClip(definition.clip);
  const events = [];
  let nextId = 0;
  let current = null;
  let outgoing = [];
  let disposed = false;
  function emit(voice, status, reason) {
    if (voice.finished) return;
    voice.finished = true;
    events.push(
      Object.freeze({
        type: "montage",
        playbackId: voice.id,
        name: voice.name,
        status,
        ...(reason ? { reason } : {}),
      }),
    );
  }
  function weight(voice) {
    if (voice.fade)
      return (
        voice.fade.weight *
        Math.max(0, 1 - voice.fade.elapsed / voice.fade.duration)
      );
    const attack =
      voice.definition.blendIn > 0
        ? Math.min(1, voice.age / voice.definition.blendIn)
        : 1;
    const remaining =
      voice.releaseRemaining ?? Math.max(0, voice.duration - voice.elapsed);
    const release =
      voice.definition.loop || voice.holdPending || voice.held
        ? 1
        : voice.definition.blendOut > 0
          ? Math.min(1, remaining / voice.definition.blendOut)
          : 1;
    return Math.min(attack, release);
  }
  function fade(voice, seconds, status, reason) {
    if (seconds > 0 && weight(voice) > 0) {
      voice.fade = {
        weight: weight(voice),
        elapsed: 0,
        duration: seconds,
        status,
        reason,
      };
      outgoing.push(voice);
    } else emit(voice, status, reason);
  }
  function validRange(definition) {
    const binding = resolve(definition.clip);
    if (!binding) return null;
    const end = definition.endTime ?? binding.duration;
    const rangeSeconds = end - definition.startTime;
    if (end > binding.duration || rangeSeconds <= 0) return null;
    const playRate =
      definition.duration !== undefined
        ? rangeSeconds / definition.duration
        : definition.playRate;
    const duration = definition.duration ?? rangeSeconds / playRate;
    const holdAt =
      definition.holdRatio !== undefined
        ? definition.startTime + rangeSeconds * definition.holdRatio
        : definition.holdAt;
    if (holdAt !== undefined && holdAt > end) return null;
    return {
      end,
      duration,
      playRate,
      holdAt,
    };
  }
  function advance(voice, dt) {
    voice.age += dt;
    if (voice.paused) return;
    if (voice.releaseRemaining !== undefined)
      voice.releaseRemaining = Math.max(0, voice.releaseRemaining - dt);
    const next = voice.elapsed + dt;
    if (voice.holdPending) {
      const hold = (voice.holdAt - voice.definition.startTime) / voice.playRate;
      if (next + 1e-9 >= hold) {
        voice.elapsed = hold;
        voice.holdPending = false;
        voice.paused = true;
        voice.held = true;
        return;
      }
    }
    if (voice.definition.loop) {
      const cycles = Math.floor(
        (next + Math.min(1e-9, voice.duration * 1e-6)) / voice.duration,
      );
      voice.cycle += cycles;
      voice.elapsed = Math.max(0, next - cycles * voice.duration);
    } else voice.elapsed = Math.min(voice.duration, next);
  }
  function controlAllowed(options) {
    return (
      !disposed &&
      current &&
      options &&
      typeof options === "object" &&
      Object.keys(options).every((key) => key === "playbackId") &&
      (options.playbackId === undefined || options.playbackId === current.id)
    );
  }
  return Object.freeze({
    pause(options = {}) {
      if (!controlAllowed(options)) return false;
      current.paused = true;
      return true;
    },
    resume(options = {}) {
      if (!controlAllowed(options)) return false;
      if (current.held) {
        current.releaseRemaining = Math.max(
          current.duration - current.elapsed,
          current.definition.blendOut,
        );
        current.held = false;
      }
      current.paused = false;
      return true;
    },
    play(name, options = {}) {
      if (disposed) return { accepted: false, reason: "disposed" };
      if (
        !options ||
        typeof options !== "object" ||
        Object.keys(options).some((key) => key !== "restart") ||
        (options.restart !== undefined && typeof options.restart !== "boolean")
      )
        return { accepted: false, reason: "invalid_options" };
      const definition = catalog.get(name);
      if (!definition) return { accepted: false, reason: "unknown_montage" };
      const range = validRange(definition);
      if (!range) return { accepted: false, reason: "missing_or_invalid_clip" };
      if (current?.name === name && !options.restart)
        return { accepted: true, playbackId: current.id, reused: true };
      if (
        current &&
        (!current.definition.interruptible ||
          definition.priority < current.definition.priority)
      )
        return { accepted: false, reason: "priority_or_interrupt_policy" };
      if (outgoing.length >= 8)
        return { accepted: false, reason: "transition_busy" };
      if (current) {
        emit(current, "interrupted", "replaced");
        fade(current, current.definition.blendOut, "interrupted", "replaced");
      }
      current = {
        id: ++nextId,
        name,
        definition,
        elapsed: 0,
        age: 0,
        cycle: 0,
        paused: range.holdAt === definition.startTime,
        held: range.holdAt === definition.startTime,
        holdPending:
          range.holdAt !== undefined && range.holdAt !== definition.startTime,
        ...range,
        fade: null,
        finished: false,
      };
      return { accepted: true, playbackId: current.id };
    },
    stop({ blendOut } = {}) {
      if (
        disposed ||
        !current ||
        (blendOut !== undefined && (!Number.isFinite(blendOut) || blendOut < 0))
      )
        return false;
      fade(
        current,
        blendOut ?? current.definition.blendOut,
        "cancelled",
        "stopped",
      );
      current = null;
      return true;
    },
    update(dt) {
      if (disposed) return;
      if (!Number.isFinite(dt) || dt < 0)
        throw new Error("invalid_animation_delta");
      for (const voice of outgoing) {
        advance(voice, dt);
        voice.fade.elapsed += dt;
        if (voice.fade.elapsed + 1e-9 >= voice.fade.duration)
          emit(voice, voice.fade.status, voice.fade.reason);
      }
      outgoing = outgoing.filter(
        (voice) => voice.fade.elapsed + 1e-9 < voice.fade.duration,
      );
      if (current) {
        advance(current, dt);
        if (
          !current.paused &&
          !current.definition.loop &&
          current.elapsed + 1e-9 >= current.duration &&
          (current.releaseRemaining === undefined ||
            current.releaseRemaining <= 1e-9)
        ) {
          emit(current, "completed");
          current = null;
        }
      }
    },
    samples() {
      const voices = [...outgoing, ...(current ? [current] : [])];
      const total = voices.reduce((sum, voice) => sum + weight(voice), 0);
      return voices
        .map((voice) => ({
          id: voice.id,
          semantic: voice.definition.clip,
          time: Math.min(
            voice.end,
            voice.definition.startTime + voice.elapsed * voice.playRate,
          ),
          weight: weight(voice) / Math.max(1, total),
        }))
        .filter((sample) => sample.weight > 0);
    },
    getSnapshot() {
      return current
        ? Object.freeze({
            playbackId: current.id,
            name: current.name,
            elapsed: current.elapsed,
            duration: current.duration,
            weight: weight(current),
            priority: current.definition.priority,
            loop: current.definition.loop,
            paused: current.paused,
            cycle: current.cycle,
            time: Math.min(
              current.end,
              current.definition.startTime + current.elapsed * current.playRate,
            ),
          })
        : null;
    },
    revalidate() {
      const applyRange = (voice, range) => {
        voice.end = range.end;
        voice.duration = range.duration;
        voice.playRate = range.playRate;
        voice.holdAt = range.holdAt;
        if (voice.held && voice.holdAt !== undefined) {
          voice.elapsed =
            (voice.holdAt - voice.definition.startTime) / voice.playRate;
        } else {
          voice.elapsed = voice.definition.loop
            ? voice.elapsed % range.duration
            : Math.min(voice.elapsed, range.duration);
        }
      };
      if (current) {
        const range = validRange(current.definition);
        if (!range) {
          emit(current, "cancelled", "missing_clip");
          current = null;
        } else {
          applyRange(current, range);
        }
      }
      outgoing = outgoing.filter((voice) => {
        const range = validRange(voice.definition);
        if (range) {
          applyRange(voice, range);
          return true;
        }
        emit(voice, "cancelled", "missing_clip");
        return false;
      });
    },
    drainEvents() {
      return events.splice(0);
    },
    reset({ clearEvents = true } = {}) {
      if (disposed) return false;
      current = null;
      outgoing = [];
      if (clearEvents) events.length = 0;
      return true;
    },
    dispose() {
      if (disposed) return false;
      if (current) emit(current, "cancelled", "disposed");
      for (const voice of outgoing) emit(voice, "cancelled", "disposed");
      current = null;
      outgoing = [];
      disposed = true;
      return true;
    },
  });
}
