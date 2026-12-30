// Shared claims prevent Entity roots and owned visual components from stealing
// each other's nodes. Borrowed SceneComponents do not acquire resource ownership.
const roots = new WeakMap();
const visuals = new WeakMap();

export function claimEntityRoot(object, entity) {
  if (roots.has(object) || visuals.has(object))
    throw new Error("Scene object already has an owner");
  roots.set(object, entity);
}
export function releaseEntityRoot(object, entity) {
  if (roots.get(object) === entity) roots.delete(object);
}
export function claimSceneObject(object, component) {
  if (roots.has(object) || visuals.has(object))
    throw new Error("Scene object already has an owning entity or component");
  visuals.set(object, component);
}
export function releaseSceneObject(object, component) {
  if (visuals.get(object) === component) visuals.delete(object);
}
