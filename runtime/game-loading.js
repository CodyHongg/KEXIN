// Contract: runtime/game-loading.d.ts.
function preloadHighPriorityImage(url, timeoutMs) {
  return new Promise((resolve) => {
    if (!url || typeof Image !== 'function') { resolve(false); return; }
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), Math.max(100, timeoutMs));
    const img = new Image();
    try { img.fetchPriority = 'high'; } catch {}
    img.decoding = 'sync';
    img.onload = () => {
      if (typeof img.decode === 'function') img.decode().then(() => finish(true), () => finish(true));
      else finish(true);
    };
    img.onerror = () => finish(false);
    img.src = url;
  });
}

function waitFontsBounded(timeoutMs) {
  const ready = typeof document !== 'undefined' && document.fonts && document.fonts.ready;
  if (!ready || typeof ready.then !== 'function') return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const done = () => { if (!settled) { settled = true; clearTimeout(timer); resolve(); } };
    const timer = setTimeout(done, Math.max(50, Math.min(800, timeoutMs)));
    ready.then(done, done);
  });
}

function waitNextFrame() {
  if (typeof requestAnimationFrame !== 'function') return Promise.resolve();
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

async function runRegisteredWarmups(timeoutMs) {
  const registry = typeof globalThis !== 'undefined' ? globalThis.__HM_WARMUP_RENDERERS__ : null;
  if (!registry || typeof registry[Symbol.iterator] !== 'function') return;
  const ordered = [...registry].sort((a, b) => (a?.__hmWarmupOrder ?? 0) - (b?.__hmWarmupOrder ?? 0));
  for (const entry of ordered) {
    if (typeof entry?.warmup === 'function') {
      try {
        await entry.warmup({ timeoutMs });
      } catch {}
    }
  }
}

export function createGameLoading(options = {}) {
  const root = options.root || (typeof document !== 'undefined' ? document.querySelector('[data-hm-loading]') : null);
  const progress = options.progress || root?.querySelector('progress');
  const status = options.status || root?.querySelector('[data-hm-loading-status]');
  const button = options.startButton || (typeof document !== 'undefined' ? document.querySelector('#hm-game-start,[data-hm-action="start-game"]') : null);
  const ui = options.ui || null;
  const uiKitReady = options.uiKitReady === true;
  const loadingAssets = Array.isArray(options.loadingAssets)
    ? [...new Set(options.loadingAssets.map((u) => String(u || '').trim()).filter(Boolean))]
    : [];
  const loadingPhase = typeof options.loadingPhase === 'string' && options.loadingPhase.trim()
    ? options.loadingPhase.trim()
    : '';
  const assetTimeoutMs = Number.isFinite(Number(options.assetTimeoutMs)) && Number(options.assetTimeoutMs) > 0
    ? Number(options.assetTimeoutMs)
    : 3500;
  const warmupEnabled = options.warmup !== false;
  const warmupTimeoutMs = Number.isFinite(Number(options.warmupTimeoutMs)) && Number(options.warmupTimeoutMs) > 0
    ? Number(options.warmupTimeoutMs)
    : 3000;
  const labels = options.labels || {};
  let state = { phase: 'idle', stage: '', completed: 0, total: 0, failed: 0, progress: 0 };
  let customActive = false;
  let pending = null;

  function statusLabel() {
    return state.phase === 'failed'
      ? (labels.failed || 'Loading failed')
      : state.stage || (state.completed < state.total ? (labels.loading || 'Loading') : (labels.preparing || 'Preparing scene'));
  }

  function computeProgress() {
    if (state.phase === 'ready') return 1;
    if (state.total > 0) return Math.max(0, Math.min(1, state.completed / state.total));
    return 0;
  }

  function publish() {
    state.progress = computeProgress();
    const label = statusLabel();
    if (button) button.disabled = state.phase !== 'ready';
    if (root) {
      root.hidden = state.phase === 'ready' || customActive;
      root.dataset.phase = state.phase;
      root.dataset.hmHandoff = customActive ? 'custom' : 'fallback';
    }
    if (progress) {
      progress.max = Math.max(1, state.total);
      if (state.total > 0 && state.completed < state.total) progress.value = state.completed;
      else if (state.phase === 'ready') progress.value = progress.max;
      else progress.removeAttribute('value');
    }
    if (status) status.textContent = label;
    const snapshot = { ...state, stage: state.stage || label };
    if ((customActive || state.phase === 'ready') && typeof ui?.setLoading === 'function') {
      try { ui.setLoading(snapshot); } catch {}
    }
    try { Promise.resolve(options.onChange?.(snapshot)).catch(() => {}); } catch {}
  }

  async function prepareCustomLoading() {
    if (!ui || !uiKitReady || typeof ui.setLoading !== 'function') return false;
    if (loadingAssets.length > 0) {
      const decoded = await Promise.all(loadingAssets.map((url) => preloadHighPriorityImage(url, assetTimeoutMs)));
      if (!decoded.every(Boolean)) return false;
    }
    await waitFontsBounded(assetTimeoutMs);
    if (loadingPhase && typeof ui.setPhase === 'function') {
      ui.setPhase(loadingPhase);
      if (typeof ui.getPhase === 'function' && ui.getPhase() !== loadingPhase) return false;
    }
    let accepted;
    try {
      accepted = ui.setLoading({ ...state, stage: state.stage || statusLabel() });
    } catch {
      return false;
    }
    if (accepted === false) return false;
    await waitNextFrame();
    customActive = true;
    publish();
    return true;
  }

  publish();
  return {
    get state() { return { ...state }; },
    get customActive() { return customActive; },
    run(prepare) {
      if (pending) return pending;
      if (state.phase === 'ready') return Promise.resolve();
      state = { phase: 'loading', stage: '', completed: 0, total: 0, failed: 0, progress: 0 };
      customActive = false;
      publish();
      const controls = {
        report(value) {
          state.total = Math.max(0, Number(value.total) || 0);
          state.completed = Math.min(state.total, Math.max(0, Number(value.completed) || 0));
          state.failed = Math.min(state.completed, Math.max(0, Number(value.failed) || 0));
          publish();
        },
        setStage(label) { state.stage = String(label || ''); publish(); }
      };
      const needsCustomPrep = Boolean(ui && uiKitReady && typeof ui.setLoading === 'function');
      const start = needsCustomPrep
        ? Promise.resolve().then(() => prepareCustomLoading().catch(() => false)).then(() => prepare(controls))
        : Promise.resolve().then(() => prepare(controls));
      pending = start
        .then(async (result) => {
          if (warmupEnabled) {
            await runRegisteredWarmups(warmupTimeoutMs);
          }
          state.phase = 'ready'; state.progress = 1; publish(); return result;
        }, (error) => {
          state.phase = 'failed'; publish(); throw error;
        })
        .finally(() => { pending = null; });
      return pending;
    }
  };
}
