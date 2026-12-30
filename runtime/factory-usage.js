import * as THREE from "three";

const facts = Object.create(null);
const geometrySources = new WeakMap();
const animationSources = new WeakMap();
const objectSources = new WeakMap();
const materialSources = new WeakMap();
const textureSources = new WeakMap();
const materialHooks = new WeakMap();
const textureScans = new WeakMap();
let textureEpoch = 0;
let gameScene;
factoryFact.attachScene = (scene) => {
  gameScene = scene;
};
const MAX_FACTS = 512;
let truncated = false;
export function factoryFact(kind, id, unit, resource) {
  const key =
    kind +
    ":" +
    id +
    ":" +
    unit +
    (kind === "model" ? ":" + (resource || "") : "");
  if (!facts[key]) {
    if (Object.keys(facts).length >= MAX_FACTS) {
      truncated = true;
      return null;
    }
    facts[key] = {
      kind,
      slotId: id,
      unitId: unit,
      resource: resource || null,
      loaded: false,
      used: false,
    };
  }
  return facts[key];
}
// Business requests are integration evidence, independent of loading or a draw.
// Keep them in the existing facts registry; explicit action requests retain their own unit.
factoryFact.request = function request(kind, id, unit) {
  const fact = factoryFact(
    kind,
    id,
    unit === undefined ? "request" : "request:" + unit,
    null,
  );
  if (fact) fact.requested = true;
};
// Internal source provenance; only the asset lease supplies these object identities.
factoryFact.linkBindingSource = (root, source) => {
  animationSources.set(root, source);
};
function registeredAction(sourceClips, clip) {
  const keys = Object.keys(sourceClips).filter(
    (key) => sourceClips[key] === clip,
  );
  return keys.length === 1 ? keys[0] : null;
}
// Keep the played source private; the public weight snapshot still uses its display name.
factoryFact.weightSources = new WeakMap();
factoryFact.playbackKey = (weight, sourceClips, key) => {
  const clip = factoryFact.weightSources.get(weight);
  return !clip || clip === sourceClips[key]
    ? key
    : registeredAction(sourceClips, clip);
};
factoryFact.noteBinding = (root, clip) => {
  const source = animationSources.get(root);
  if (
    !source ||
    typeof source.slotId !== "string" ||
    !source.slotId ||
    !source.active()
  )
    return;
  // The registry keys identify the original actions even if a consumer renames a clip.
  const key = registeredAction(source.sourceClips, clip);
  if (key) factoryFact.request("animation", source.slotId, key);
};
export function trackFactoryObject(object, kind, id, unit, resource) {
  const fact = factoryFact(kind, id, unit, resource);
  if (!fact) return;
  object.traverse((child) => {
    const positions = child.geometry?.getAttribute?.("position");
    if (
      !positions ||
      positions.count === 0 ||
      !positions.array.every(Number.isFinite)
    )
      return;
    fact.loaded = true;
    const sources = geometrySources.get(child.geometry) || new Set();
    sources.add(fact);
    geometrySources.set(child.geometry, sources);
    objectSources.set(child, fact);
    for (const material of [].concat(child.material || [])) {
      const sources = materialSources.get(material) || new Set();
      sources.add(fact);
      materialSources.set(material, sources);
    }
    try {
      trackFactoryMaterial(child.material);
    } catch {}
  });
}
export function trackFactoryTexture(texture, id, layer, resource) {
  if (!texture) return;
  const fact = factoryFact("surface", id, layer, resource);
  if (fact) {
    fact.loaded ||= !!texture.image;
    const source = texture.source || texture;
    if (textureSources.get(source) !== fact) {
      textureSources.set(source, fact);
      textureEpoch++;
    }
  }
}
function observeTexture(texture) {
  const fact = texture && textureSources.get(texture.source || texture);
  if (fact && texture.image) {
    fact.loaded = true;
    fact.used = true;
    fact.usageSource ??= "draw";
  }
}
export function markFactorySurfaceUsed(id, layer, resource) {
  const fact = factoryFact("surface", id, layer, resource);
  if (!fact) return;
  fact.loaded = true;
  fact.used = true;
  fact.usageSource ??= "dom";
}
function observeDraw(scene, object, material) {
  if (
    scene?.overrideMaterial ||
    material.isMeshDepthMaterial ||
    material.isMeshDistanceMaterial
  )
    return;
  const positions = object.geometry?.getAttribute?.("position");
  if (!positions?.count || (object.isInstancedMesh && object.count <= 0))
    return;
  const fact = objectSources.get(object);
  if (fact) {
    if (!fact.used && !fact.error && (!fact.needsUpdate || fact.updated))
      fact.used = true;
  } else {
    const sources = geometrySources.get(object.geometry);
    if (sources?.size === 1) {
      const source = sources.values().next().value;
      if (
        !source.used &&
        !source.error &&
        (!source.needsUpdate || source.updated)
      )
        source.used = true;
    } else {
      for (const source of sources || materialSources.get(material) || [])
        source.sourceUnknown = true;
    }
  }
  // Keep model/animation evidence independent of the surface-only scene filter.
  if (gameScene && scene !== gameScene) return;
  const scanned = textureScans.get(material);
  if (scanned?.epoch === textureEpoch && scanned.version === material.version) {
    if (!scanned.pending.length) return;
    let ready = false;
    for (const texture of scanned.pending) {
      if (texture.image) {
        ready = true;
        break;
      }
    }
    if (!ready) return;
  }
  const pending = [];
  function scan(texture) {
    if (!texture?.isTexture) return;
    if (!texture.image && textureSources.has(texture.source || texture))
      pending.push(texture);
    else observeTexture(texture);
  }
  for (const key of Object.keys(material)) scan(material[key]);
  for (const key of Object.keys(material.uniforms || {}))
    scan(material.uniforms[key]?.value);
  textureScans.set(material, {
    epoch: textureEpoch,
    version: material.version,
    pending,
  });
}
export function trackFactoryMaterial(material) {
  for (const entry of [].concat(material || [])) {
    const previous = entry.onBeforeRender;
    if (materialHooks.get(entry) === previous || previous === probeRender)
      continue;
    const hook = function (renderer, scene, camera, geometry, object, group) {
      previous.call(this, renderer, scene, camera, geometry, object, group);
      try {
        observeDraw(scene, object, this);
      } catch {}
    };
    entry.onBeforeRender = hook;
    materialHooks.set(entry, hook);
  }
}
// Material callbacks also run for InstancedMesh made from a tracked template's geometry.
// Renderer.render is an instance method in Three.js; patching its prototype misses real draws.
const beforeRender = THREE.Material.prototype.onBeforeRender;
const probeRender = function (
  renderer,
  scene,
  camera,
  geometry,
  object,
  group,
) {
  beforeRender.call(this, renderer, scene, camera, geometry, object, group);
  try {
    observeDraw(scene, object, this);
  } catch {}
};
THREE.Material.prototype.onBeforeRender = probeRender;
try {
  Object.defineProperty(window, "__HM_FACTORY_DIAGNOSTICS__", {
    get: () => ({
      facts: Object.values(facts).map((fact) => ({ ...fact })),
      truncated,
    }),
  });
} catch {}
