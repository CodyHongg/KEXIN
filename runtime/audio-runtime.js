// Contract: runtime/audio-runtime.d.ts.
import { factoryFact } from './factory-usage.js';
let context = null;
let manifest = { schemaVersion: 1, slots: {} };
let initializing = null;
let buses = null;
const decoded = new Map();
const proceduralSfx = new Map();
const loops = new Map();
const oneShots = new Map();
const diagnostics = Object.create(null);
const busLevels = { master: 1, sfx: 1, bgm: 1 };
const lastStarts = new Map();

function dbToGain(db) {
  return Math.pow(10, Number(db || 0) / 20);
}

function ensureBuses(ctx) {
  if (buses) return buses;
  const master = ctx.createGain(), sfx = ctx.createGain(), bgm = ctx.createGain();
  sfx.connect(master); bgm.connect(master); master.connect(ctx.destination);
  buses = { master, sfx, bgm };
  return buses;
}

function ensureContext() {
  if (!context) {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) throw new Error("当前浏览器不支持 Web Audio API");
    context = new AudioContextClass();
    ensureBuses(context);
  }
  return context;
}

async function init() {
  if (initializing) return initializing;
  initializing = (async () => {
    ensureContext();
    try {
      const response = await fetch(new URL("../audio-manifest.json", import.meta.url));
      if (response.ok) {
        manifest = await response.json();
        prefetchReadySfx();
      }
    } catch (error) {
      diagnostics.__manifest = { status: "error", error: String(error) };
    }
    return audio;
  })();
  return initializing;
}

function prefetchReadySfx() {
  const slots = manifest && manifest.slots ? Object.values(manifest.slots) : [];
  const resources = [];
  const seen = new Set();
  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i];
    const resource = slot && slot.type !== "bgm" && slot.generated && slot.generated.status === "ready"
      ? slot.generated.resource
      : null;
    if (resource && !seen.has(resource) && !decoded.has(resource)) {
      seen.add(resource);
      resources.push(resource);
    }
  }
  if (resources.length === 0) return;
  let next = 0;
  const workers = Math.min(4, resources.length);
  for (let w = 0; w < workers; w++) {
    (async () => {
      while (next < resources.length) {
        const resource = resources[next++];
        if (decoded.has(resource)) continue;
        let promise;
        promise = (async () => {
          const response = await fetch(new URL("../" + resource, import.meta.url));
          if (!response.ok) throw new Error("prefetch failed");
          const bytes = await response.arrayBuffer();
          return ensureContext().decodeAudioData(bytes.slice(0));
        })().catch(() => {
          if (decoded.get(resource) === promise) decoded.delete(resource);
          return null;
        });
        decoded.set(resource, promise);
        await promise;
      }
    })();
  }
}

async function registerSfx(slotId, createBuffer) {
  await init();
  const slot = manifest.slots[slotId];
  if (slot?.type !== "sfx") throw new Error("Expected a declared SFX slot: " + slotId);
  if (slot.generated?.status !== "failed") return;
  const buffer = createBuffer(ensureContext());
  if (!(buffer instanceof AudioBuffer)) throw new TypeError("Expected an AudioBuffer");
  proceduralSfx.set(slotId, buffer);
}

async function resumeContext() {
  const ctx = ensureContext();
  if (ctx.state === "suspended") await ctx.resume();
  return ctx;
}

function positionOf(value) {
  if (Array.isArray(value)) return value;
  if (value && typeof value === "object") return [value.x || 0, value.y || 0, value.z || 0];
  return [0, 0, 0];
}

function connectOutput(ctx, slot, options) {
  const gain = ctx.createGain();
  const processingGain = dbToGain(slot.processing?.gainDb);
  gain.gain.value = Math.max(0, Number(options.volume ?? 1)) * processingGain;
  const output = slot && slot.type === "bgm" ? ensureBuses(ctx).bgm : ensureBuses(ctx).sfx;
  if (slot && slot.spatial) {
    const panner = ctx.createPanner();
    panner.panningModel = "HRTF";
    panner.distanceModel = "inverse";
    panner.refDistance = Math.max(0.01, Number(options.refDistance ?? 1));
    panner.maxDistance = Math.max(panner.refDistance, Number(options.maxDistance ?? 100));
    const [x, y, z] = positionOf(options.position);
    panner.positionX.value = x;
    panner.positionY.value = y;
    panner.positionZ.value = z;
    gain.connect(panner).connect(output);
  } else {
    gain.connect(output);
  }
  return gain;
}

async function loadBuffer(slotId, slot) {
  const resource = slot && slot.generated && slot.generated.status === "ready"
    ? slot.generated.resource
    : null;
  if (!resource) return null;
  const existing = decoded.get(resource);
  if (existing) {
    const buf = await existing;
    if (buf) return buf;
    // Prefetch may have transiently returned null; fall through to an authoritative fetch.
    if (decoded.get(resource) === existing) decoded.delete(resource);
  }
  if (!decoded.has(resource)) {
    decoded.set(resource, (async () => {
      const response = await fetch(new URL("../" + resource, import.meta.url));
      if (!response.ok) throw new Error("音频加载失败：" + response.status);
      const bytes = await response.arrayBuffer();
      return ensureContext().decodeAudioData(bytes.slice(0));
    })().catch((error) => {
      decoded.delete(resource);
      diagnostics[slotId] = { status: "error", error: String(error) };
      return null;
    }));
  }
  return decoded.get(resource);
}

function silent(status) {
  return { status, stop() {}, pause() {}, async resume() {} };
}

function createVoice(ctx, slot, buffer, options, looping, onStop) {
  const rate = options.playbackRate ?? 1;
  const gain = connectOutput(ctx, slot, options);
  const level = gain.gain.value;
  let offset = looping ? 0 : Math.min(Math.max(0, slot.processing?.trimStartSeconds ?? 0), Math.max(0, buffer.duration - 0.001));
  let source, startedAt, status;

  function begin() {
    const now = ctx.currentTime;
    source = ctx.createBufferSource();
    source.buffer = buffer;
    source.loop = looping;
    source.playbackRate.value = rate;
    source.connect(gain);
    const fade = Math.max(0, options.fadeInMs ?? 0) / 1000;
    gain.gain.cancelScheduledValues(now);
    gain.gain.setValueAtTime(fade ? 0 : level, now);
    if (fade) gain.gain.linearRampToValueAtTime(level, now + fade);
    startedAt = now;
    source.start(now, offset);
    status = "playing";
    if (!looping) source.onended = finish;
  }

  function finish() {
    status = "stopped";
    onStop(handle);
  }

  const handle = {
    get status() { return status; },
    stop() {
      if (status === "stopped") return;
      if (status !== "paused") {
        source.onended = null;
        const now = ctx.currentTime;
        const fade = Math.max(0, options.fadeOutMs ?? 0) / 1000;
        if (fade) {
          const current = gain.gain.value;
          gain.gain.cancelScheduledValues(now);
          gain.gain.setValueAtTime(current, now);
          gain.gain.linearRampToValueAtTime(0, now + fade);
        }
        source.stop(now + fade);
      }
      finish();
    },
    pause() {
      if (!looping || status === "paused" || status === "stopped") return;
      offset = (offset + (ctx.currentTime - startedAt) * rate) % buffer.duration;
      source.stop();
      status = "paused";
    },
    async resume() {
      if (status !== "paused") return;
      await resumeContext();
      if (status === "paused") begin();
    },
  };
  begin();
  return handle;
}

async function start(slotId, options = {}, forceLoop = false, loop) {
  const custom = proceduralSfx.get(slotId);
  if (!custom) { try { factoryFact.request?.('audio', slotId); } catch {} }
  try {
    await init();
    const ctx = await resumeContext();
    const slot = manifest.slots[slotId];
    if (!slot) {
      diagnostics[slotId] = { status: "error", reason: "undeclared_slot" };
      return silent("error");
    }
    // play() 始终是 one-shot；只有 startLoop() 有权创建可由 stopLoop() 管理的循环。
    const looping = forceLoop;
    const buffer = custom ?? await loadBuffer(slotId, slot);
    if (loop && loops.get(slotId) !== loop) return silent("stopped");
    if (!buffer) {
      try { const fact = factoryFact(slot.type, slotId, 'audio', null); if (fact) fact.error = 'audio_unavailable'; } catch {}
      diagnostics[slotId] = { status: "unavailable", reason: slot.type === "bgm" ? "licensed BGM retrieval unavailable" : diagnostics[slotId]?.error ?? "audio unavailable" };
      return silent("unavailable");
    }
    const active = oneShots.get(slotId) || new Set();
    if (!looping && options.volume !== 0 && (ctx.currentTime - lastStarts.get(slotId)) * 1000 < (options.cooldownMs ?? 150)) {
      return silent("skipped");
    }
    const handle = createVoice(ctx, slot, buffer, options, looping, voice => {
      if (looping) {
        if (loops.get(slotId) === loop) loops.delete(slotId);
      } else {
        active.delete(voice);
        if (!active.size) oneShots.delete(slotId);
      }
    });
    if (!looping) {
      if (options.volume !== 0) lastStarts.set(slotId, ctx.currentTime);
      const limit = Math.max(1, Math.floor(options.maxInstances ?? 2));
      while (active.size >= limit) active.values().next().value.stop();
      active.add(handle);
      oneShots.set(slotId, active);
    }
    if (custom) {
      diagnostics[slotId] = { status: "ready" };
      return handle;
    }
    diagnostics[slotId] = { status: "ready", resource: slot.generated.resource };
    try {
      const fact = factoryFact(slot.type, slotId, 'audio', slot.generated.resource);
      if (fact) { fact.loaded = true; fact.used ||= ctx.state === 'running'; if (!fact.used) fact.error = 'audio_context_suspended'; }
    } catch {}
    return handle;
  } catch (error) {
    try {
      const slot = manifest.slots[slotId];
      const fact = factoryFact(slot?.type || 'audio', slotId, 'audio', slot?.generated?.resource);
      if (fact) fact.error = 'audio_start_failed';
    } catch {}
    diagnostics[slotId] = { status: "error", error: String(error) };
    return silent("error");
  }
}

function play(slotId, options) {
  return start(slotId, options);
}

function startLoop(slotId, options) {
  const existing = loops.get(slotId);
  if (existing) return existing.ready;
  const loop = {};
  loops.set(slotId, loop);
  loop.ready = start(slotId, options, true, loop).then(handle => {
    loop.handle = handle;
    if (loops.get(slotId) !== loop) handle.stop();
    else if (handle.status === "error" || handle.status === "unavailable") loops.delete(slotId);
    return handle;
  });
  return loop.ready;
}

function stopLoop(slotId) {
  const loop = loops.get(slotId);
  if (!loop) return false;
  loops.delete(slotId);
  loop.handle?.stop();
  return true;
}

function setListener(position, forward = [0, 0, -1], up = [0, 1, 0]) {
  const ctx = ensureContext();
  const [x, y, z] = positionOf(position);
  ctx.listener.positionX.value = x;
  ctx.listener.positionY.value = y;
  ctx.listener.positionZ.value = z;
  if (ctx.listener.forwardX) {
    ctx.listener.forwardX.value = forward[0]; ctx.listener.forwardY.value = forward[1]; ctx.listener.forwardZ.value = forward[2];
    ctx.listener.upX.value = up[0]; ctx.listener.upY.value = up[1]; ctx.listener.upZ.value = up[2];
  }
}

function setVolumes(levels = {}) {
  const ctx = ensureContext(), output = ensureBuses(ctx);
  for (const key of ["master", "sfx", "bgm"]) {
    if (levels[key] !== undefined) busLevels[key] = Math.max(0, Number(levels[key]));
    output[key].gain.setValueAtTime(busLevels[key], ctx.currentTime);
  }
  return { ...busLevels };
}

export const audio = { init, registerSfx, play, startLoop, stopLoop, setListener, setVolumes, diagnostics: () => ({ ...diagnostics }) };
window.__hmAudioDiagnostics = diagnostics;
