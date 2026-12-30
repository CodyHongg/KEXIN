function createSimulationClock({
  update,
  systems = [],
  afterUpdate,
} = {}) {
  const stepMs = 1000 / 60;
  const epsilon = 1e-7;
  if (
    typeof update !== "function" ||
    !Array.isArray(systems) ||
    systems.some((system) => !system || typeof system.update !== "function") ||
    new Set(systems).size !== systems.length ||
    (afterUpdate !== undefined && typeof afterUpdate !== "function")
  )
    throw new Error("invalid_simulation_clock");
  const host = typeof window === "undefined" ? null : window;
  if (host?.__HM_SIMULATION_CLOCK__?.active)
    throw new Error("duplicate_simulation_clock");
  const orderedSystems = systems.slice();
  const subscribers = new Set();
  let tick = 0,
    elapsedSeconds = 0,
    disposed = false,
    failed = false,
    stepping = false;
  function available() {
    if (disposed) throw new Error("runtime_disposed");
    if (failed) throw new Error("update_failed");
    if (stepping) throw new Error("step_in_progress");
  }
  function synchronous(result) {
    if (result && typeof result.then === "function") {
      // Observe rejections from unsupported async callbacks without letting them advance the clock.
      Promise.resolve(result).catch(() => {});
      throw new Error("async_update_unsupported");
    }
    if (disposed) throw new Error("runtime_disposed");
  }
  function step(dt = 1 / 60) {
    available();
    if (!Number.isFinite(dt) || dt <= 0 || dt > 0.1)
      throw new Error("invalid_frame_dt");
    stepping = true;
    const info = Object.freeze({
      tick: tick + 1,
      simulationTimeMs: (elapsedSeconds + dt) * 1000,
    });
    try {
      synchronous(update(dt));
      for (const system of orderedSystems) {
        const result = system.update(dt, info);
        synchronous(result);
        if (result === false) throw new Error("system_update_failed");
      }
      for (const subscriber of [...subscribers]) {
        if (subscribers.has(subscriber)) synchronous(subscriber(dt, info));
      }
      if (afterUpdate) synchronous(afterUpdate(dt));
      elapsedSeconds += dt;
      tick++;
      return info;
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      stepping = false;
    }
  }
  function advance(ms, shouldContinue = () => true) {
    available();
    if (!Number.isFinite(ms) || ms < 0 || ms > 30000)
      throw new Error("invalid_advance_ms");
    // Explicit offline advancement uses bounded samples, including the final
    // fraction. Live RAF calls step(dt) directly and never waits for a full tick.
    let remainingMs = ms;
    let steps = 0;
    while (remainingMs > epsilon && shouldContinue()) {
      const slice = Math.min(stepMs, remainingMs);
      step(slice / 1000);
      remainingMs = Math.max(0, remainingMs - slice);
      steps++;
    }
    return {
      advancedMs: ms,
      simulatedMs: ms - remainingMs,
      steps,
      pendingMs: remainingMs,
    };
  }

  const clock = Object.freeze({
    get active() {
      return !disposed;
    },
    get tick() {
      return tick;
    },
    get elapsedSeconds() {
      return elapsedSeconds;
    },
    get simulationTimeMs() {
      return elapsedSeconds * 1000;
    },
    get pendingMs() {
      return 0;
    },
    step,
    advance,
    subscribe(callback) {
      if (disposed) throw new Error("runtime_disposed");
      if (typeof callback !== "function")
        throw new Error("invalid_tick_subscriber");
      subscribers.add(callback);
      return () => subscribers.delete(callback);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      subscribers.clear();
      if (host?.__HM_SIMULATION_CLOCK__ === clock)
        delete host.__HM_SIMULATION_CLOCK__;
    },
  });
  if (host) {
    host.__HM_SIMULATION_CLOCK__ = clock;
    if (
      typeof host.dispatchEvent === "function" &&
      typeof CustomEvent === "function"
    )
      host.dispatchEvent(
        new CustomEvent("hm:simulation-clock", { detail: clock }),
      );
  }
  return clock;
}

// URL settings: fps caps rendered frames; normal playback updates once per RAF.
// pixelRatio overrides the absolute drawing-buffer ratio; otherwise use device DPR, capped at 2.
export function readRenderSettings() {
  if (window.HMRenderSettings) {
    const settings = window.HMRenderSettings.get();
    return { targetFps: settings.fps, pixelRatio: settings.pixelRatio };
  }
  const params = new URLSearchParams(window.location?.search || "");
  const deviceRatio = window.devicePixelRatio;
  const defaultPixelRatio = Number.isFinite(deviceRatio) && deviceRatio > 0 ? Math.min(2, Math.max(0.25, deviceRatio)) : 1;
  function setting(name, fallback, min, max) {
    const raw = params.get(name) ?? (name === "pixelRatio" ? params.get("ratio") : null);
    const value = raw === null || raw.trim() === "" ? NaN : Number(raw);
    return Number.isFinite(value) && value > 0 ? Math.min(max, Math.max(min, value)) : fallback;
  }
  return {
    targetFps: setting("fps", 60, 1, 120),
    pixelRatio: setting("pixelRatio", defaultPixelRatio, 0.25, 2)
  };
}

const renderBindings = new Map();
// Optional callback updates composer/render targets alongside the renderer.
// Resolution changes apply immediately before drawing, so clearing the drawing
// buffer cannot leave a blank canvas while waiting for a capped frame.
export function bindRenderSettings(renderer, onChange) {
  let lastRatio;
  const apply = () => {
    const settings = readRenderSettings();
    if (settings.pixelRatio === lastRatio) return;
    renderer.setPixelRatio(settings.pixelRatio);
    if (onChange) onChange(settings);
    lastRatio = settings.pixelRatio;
  };
  apply();
  renderBindings.set(renderer, apply);
  return () => {
    if (renderBindings.get(renderer) === apply) renderBindings.delete(renderer);
  };
}

export function createGameLoop({ update, render, systems = [], afterUpdate }) {
  if (typeof render !== "function") throw new Error("invalid_game_loop");
  const clock = createSimulationClock({ update, systems, afterUpdate });
  let interval = 1000 / readRenderSettings().targetFps;
  let paused = false,
    disposed = false,
    failed = false;
  let last = performance.now();
  let lastFrame = last - interval;
  let frameId = null;
  function draw() {
    for (const apply of renderBindings.values()) apply();
    render();
  }
  function available() {
    if (disposed) throw new Error("runtime_disposed");
    if (failed) throw new Error("update_failed");
  }
  function frame(now) {
    frameId = null;
    if (paused || disposed || failed) return;
    // Simulation is independent of the render cap. Discard long background/sleep gaps.
    const elapsedMs = Math.min(100, Math.max(0, now - last));
    last = now;
    const nextInterval = 1000 / readRenderSettings().targetFps;
    if (nextInterval !== interval) {
      interval = nextInterval;
      lastFrame = now - interval;
    }
    const sinceFrame = now - lastFrame;
    try {
      if (elapsedMs > 0) clock.step(elapsedMs / 1000);
      if (paused || disposed) return;
      // RAF timestamps jitter around the refresh boundary. Allow a small early
      // draw while keeping a stable deadline, so tolerance cannot inflate FPS.
      const tolerance = Math.min(2, interval * 0.1);
      if (sinceFrame + tolerance >= interval) {
        lastFrame +=
          Math.max(1, Math.floor((sinceFrame + tolerance) / interval)) *
          interval;
        draw();
      }
    } catch (error) {
      if (disposed) return;
      failed = true;
      throw error;
    }
    schedule();
  }
  function schedule() {
    if (!paused && !disposed && !failed && frameId === null)
      frameId = requestAnimationFrame(frame);
  }
  const control = {
    version: 1,
    renderSettingsVersion: 1,
    get renderSettingsBound() {
      return renderBindings.size > 0;
    },
    get tick() {
      return clock.tick;
    },
    get elapsedSeconds() {
      return clock.elapsedSeconds;
    },
    get simulationTimeMs() {
      return clock.simulationTimeMs;
    },
    pause() {
      available();
      paused = true;
      cancelAnimationFrame(frameId);
      frameId = null;
    },
    advance(ms) {
      available();
      if (!paused) throw new Error("先暂停主循环再推进逻辑");
      if (!Number.isFinite(ms) || ms < 0 || ms > 30000)
        throw new Error("逻辑步进范围为 0..30000ms");
      // Bounded offline samples consume the final fractional duration too.
      try {
        return clock.advance(ms);
      } catch (error) {
        failed = true;
        throw error;
      }
    },
    render() {
      available();
      draw();
    },
    resume() {
      available();
      if (!paused) return;
      paused = false;
      last = performance.now();
      interval = 1000 / readRenderSettings().targetFps;
      lastFrame = last - interval;
      schedule();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      cancelAnimationFrame(frameId);
      frameId = null;
      clock.dispose();
      if (window.__HM_GAME_LOOP__ === control) delete window.__HM_GAME_LOOP__;
    },
  };
  window.__HM_GAME_LOOP__ = control;
  schedule();
  return control;
}
