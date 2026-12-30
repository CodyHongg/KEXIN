import * as THREE from "three";
import { acquireAnimationSource } from "../asset-animation.js";
import { createAnimInstance } from "./anim-instance.js";

const scratchWorldScale = new THREE.Vector3();

/** Reads the dominant positive world scale of a character root without per-frame allocation. */
export function readUniformRootScale(root) {
  if (!root?.isObject3D) return 1;
  if (!root.parent || root.parent.isScene) {
    const { x, y, z } = root.scale;
    const max = Math.max(Math.abs(x), Math.abs(y), Math.abs(z));
    return Number.isFinite(max) && max > 1e-6 ? max : 1;
  }
  root.getWorldScale(scratchWorldScale);
  const max = Math.max(
    Math.abs(scratchWorldScale.x),
    Math.abs(scratchWorldScale.y),
    Math.abs(scratchWorldScale.z),
  );
  return Number.isFinite(max) && max > 1e-6 ? max : 1;
}

/** Skinned meshes animate outside bind-pose spheres; skip static frustum culling. */
export function disableSkinnedFrustumCulling(root) {
  root?.traverse?.((node) => {
    if (node.isSkinnedMesh) node.frustumCulled = false;
  });
}

/**
 * Bind a visual source to its animation instance; the owning Mesh supplies inputs and clock.
 * Pass an assets-created outer root, or a visual Object3D with explicit clips.
 * A placeholder can acquire its real source later; graph state survives.
 * setVisual changes the animation binding only: the caller owns scene attachment.
 * dispose hands an assets-created source back to legacy animation after disposing the mixer.
 */
export function bindCharacterAnimator(options = {}) {
  if (!options || typeof options !== "object")
    throw new TypeError("Animator options must be an object");
  const {
    graph,
    movement,
    createInstance = createAnimInstance,
    ...settings
  } = options;
  if (typeof createInstance !== "function")
    throw new TypeError("createInstance must be a function");
  const emptyRoot = new THREE.Object3D();
  let outer = null;
  let lease = null;
  let explicitClips;
  let explicitClipMetadata;
  let source = null;
  let revision = 0;
  let lastTick = -1;
  let disposed = false;

  function validateVisual(value) {
    if (!value || typeof value !== "object")
      throw new TypeError("Visual options must be an object");
    if (value.root != null && value.root.isObject3D !== true)
      throw new TypeError("Visual root must be an Object3D or null");
    if (value.clips !== undefined && !Array.isArray(value.clips))
      throw new TypeError("clips must be an AnimationClip array");
  }
  function target(nextOuter, nextLease, clips) {
    const registered = nextLease?.read() || null;
    return {
      registered,
      root: registered?.root || (clips?.length ? nextOuter : emptyRoot),
      clips: clips === undefined ? registered?.clips || [] : clips,
    };
  }
  validateVisual(options);
  outer = options.root || null;
  explicitClips = options.clips;
  explicitClipMetadata = options.clipMetadata;
  lease = outer ? acquireAnimationSource(outer) : null;
  const initial = target(outer, lease, explicitClips);
  disableSkinnedFrustumCulling(outer);
  if (initial.root !== outer) disableSkinnedFrustumCulling(initial.root);
  let instance;
  try {
    instance = createInstance({
      ...settings,
      graph,
      root: initial.root,
      clips: initial.clips,
      clipMetadata: explicitClipMetadata,
      sourceMeta: initial.registered?.meta,
    });
    for (const name of [
      "update",
      "getSnapshot",
      "rebind",
      "getCapabilities",
      "setParameter",
      "trigger",
      "playMontage",
      "stopMontage",
      "drainEvents",
      "dispose",
    ])
      if (typeof instance?.[name] !== "function")
        throw new TypeError(`Animation instance must implement ${name}`);
  } catch (error) {
    instance?.dispose?.();
    lease?.release();
    throw error;
  }
  source = initial.registered;
  revision = source?.revision || 0;

  function synchronize() {
    if (disposed) return false;
    const next = target(outer, lease, explicitClips);
    const nextRevision = next.registered?.revision || 0;
    if (nextRevision === revision && next.registered?.root === source?.root)
      return true;
    if (
      instance.rebind({
        root: next.root,
        clips: next.clips,
        clipMetadata: explicitClipMetadata,
        sourceMeta: next.registered?.meta,
      }) === false
    )
      return false;
    disableSkinnedFrustumCulling(next.root);
    source = next.registered;
    revision = nextRevision;
    lease?.applyWeights(instance.getSnapshot().weights);
    return true;
  }

  return Object.freeze({
    /** The owning Mesh exposes this instance for graph configuration/debugging. */
    get instance() {
      return instance;
    },
    update(dt, snapshot = movement?.getSnapshot()) {
      if (
        disposed ||
        !Number.isFinite(dt) ||
        dt < 0 ||
        !snapshot ||
        !Number.isSafeInteger(snapshot.tick) ||
        snapshot.tick < lastTick
      )
        return false;
      if (!synchronize() || instance.update(dt, snapshot) === false)
        return false;
      lastTick = snapshot.tick;
      lease?.applyWeights(instance.getSnapshot().weights);
      return true;
    },
    setVisual(value) {
      if (disposed) return false;
      validateVisual(value);
      const nextOuter = value.root || null;
      if (nextOuter === outer) {
        const next = target(outer, lease, value.clips);
        const nextClipMetadata =
          value.clipMetadata !== undefined
            ? value.clipMetadata
            : explicitClipMetadata;
        if (
          instance.rebind({
            root: next.root,
            clips: next.clips,
            bindings: value.bindings,
            clipMetadata: nextClipMetadata,
            sourceMeta: next.registered?.meta,
          }) === false
        )
          return false;
        disableSkinnedFrustumCulling(outer);
        if (next.root !== outer) disableSkinnedFrustumCulling(next.root);
        explicitClips = value.clips;
        explicitClipMetadata = nextClipMetadata;
        source = next.registered;
        revision = source?.revision || 0;
        lease?.applyWeights(instance.getSnapshot().weights);
        return true;
      }
      const nextLease = nextOuter ? acquireAnimationSource(nextOuter) : null;
      const next = target(nextOuter, nextLease, value.clips);
      try {
        if (
          instance.rebind({
            root: next.root,
            clips: next.clips,
            bindings: value.bindings,
            clipMetadata: value.clipMetadata,
            sourceMeta: next.registered?.meta,
          }) === false
        ) {
          nextLease?.release();
          return false;
        }
      } catch (error) {
        nextLease?.release();
        throw error;
      }
      disableSkinnedFrustumCulling(nextOuter);
      if (next.root !== nextOuter) disableSkinnedFrustumCulling(next.root);
      // rebind has already uncached the old graph mixer before legacy can resume.
      lease?.release();
      outer = nextOuter;
      lease = nextLease;
      explicitClips = value.clips;
      explicitClipMetadata = value.clipMetadata;
      source = next.registered;
      revision = source?.revision || 0;
      lease?.applyWeights(instance.getSnapshot().weights);
      return true;
    },
    playMontage(name, settings) {
      if (!synchronize()) return { accepted: false, reason: "disposed" };
      return instance.playMontage(name, settings);
    },
    pauseMontage(settings) {
      return !disposed && (instance.pauseMontage?.(settings) ?? false);
    },
    resumeMontage(settings) {
      return !disposed && (instance.resumeMontage?.(settings) ?? false);
    },
    stopMontage(settings) {
      return !disposed && instance.stopMontage(settings);
    },
    trigger(name) {
      return !disposed && instance.trigger(name);
    },
    setParameter(name, value) {
      return !disposed && instance.setParameter(name, value);
    },
    setPlayRate(value) {
      return !disposed && (instance.setPlayRate?.(value) ?? false);
    },
    getPlayRate() {
      return instance.getPlayRate?.() ?? 1;
    },
    reset(options) {
      if (disposed || typeof instance.reset !== "function") return false;
      const ok = instance.reset(options);
      if (ok) lease?.applyWeights(instance.getSnapshot().weights);
      return ok;
    },
    drainEvents() {
      return instance.drainEvents();
    },
    getCapabilities() {
      return instance.getCapabilities();
    },
    getSnapshot() {
      const snapshot = instance.getSnapshot();
      return Object.freeze({
        ...snapshot,
        source: Object.freeze({
          available: (explicitClips || source?.clips || []).length > 0,
          managed: source !== null,
          revision,
        }),
      });
    },
    dispose() {
      if (disposed) return false;
      disposed = true;
      try {
        instance.dispose();
      } finally {
        try {
          lease?.release();
        } finally {
          lease = null;
          source = null;
        }
      }
      return true;
    },
  });
}
