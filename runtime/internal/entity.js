import { Group } from "three";
import { claimEntityRoot, releaseEntityRoot } from "./scene-ownership.js";

const components = new WeakMap();
const entities = new WeakMap();
let nextWorldId = 1;

function synchronous(value) {
  if (value && typeof value.then === "function") {
    Promise.resolve(value).catch(() => {});
    throw new Error(
      "Component lifecycle and tick callbacks must be synchronous",
    );
  }
  return value;
}

function recordEntityError(entity, phase, component, error) {
  const data = entities.get(entity);
  data.errors.push(
    Object.freeze({
      phase,
      component,
      tick: data.world.tick,
      message: error instanceof Error ? error.message : String(error),
    }),
  );
}

function disposeComponent(component, errors) {
  const data = components.get(component);
  if (data.disposed) return;
  data.disposed = true;
  try {
    synchronous(component.onDispose());
  } catch (error) {
    if (data.owner) recordEntityError(data.owner, "onDispose", data.key, error);
    else errors.push(error);
  } finally {
    data.owner = null;
  }
}

/** Small ownership/lifecycle base. No clock, transform or physics world of its own. */
export class Component {
  constructor({ requires = [], phase = "afterPhysics" } = {}) {
    if (
      !Array.isArray(requires) ||
      requires.some((key) => typeof key !== "string" || !key.trim()) ||
      new Set(requires).size !== requires.length ||
      !["beforePhysics", "afterPhysics"].includes(phase)
    )
      throw new TypeError("Invalid component dependencies or phase");
    components.set(this, {
      owner: null,
      key: null,
      disposed: false,
      enabled: true,
      error: null,
      requires: Object.freeze([...requires]),
      phase,
    });
  }
  get owner() {
    return components.get(this).owner;
  }
  get enabled() {
    return components.get(this).enabled;
  }
  get disposed() {
    return components.get(this).disposed;
  }
  get error() {
    return components.get(this).error;
  }
  get phase() {
    return components.get(this).phase;
  }
  get requires() {
    return components.get(this).requires;
  }
  setEnabled(value) {
    const data = components.get(this);
    if (data.disposed || typeof value !== "boolean") return false;
    if (data.enabled === value) return true;
    let accepted;
    const change = () => {
      accepted = synchronous(this.onEnabledChanged(value));
    };
    if (data.owner) entities.get(data.owner).lifecycle(change);
    else change();
    if (
      accepted === false ||
      data.disposed ||
      data.owner?.state === "destroying"
    )
      return false;
    data.enabled = value;
    if (value) data.error = null;
    return true;
  }
  onAttach(_owner) {}
  onEnabledChanged(_enabled) {}
  onDispose() {}
  /** Attached components are destroyed with their entity to preserve dependencies. */
  dispose() {
    const data = components.get(this);
    if (data.disposed) return false;
    if (data.owner)
      throw new Error("Destroy the owning entity to dispose its components");
    const errors = [];
    disposeComponent(this, errors);
    if (errors.length)
      throw new AggregateError(errors, "Component disposal failed");
    return true;
  }
}

function dependencyOrder(data) {
  const result = [];
  const visited = new Set();
  const visiting = new Set();
  function visit(key) {
    if (visited.has(key)) return;
    if (visiting.has(key))
      throw new Error(`Cyclic component dependency: ${key}`);
    const component = data.components.get(key);
    if (!component) throw new Error(`Missing component dependency: ${key}`);
    visiting.add(key);
    for (const dependency of component.requires) visit(dependency);
    visiting.delete(key);
    visited.add(key);
    result.push(component);
  }
  for (const key of data.components.keys()) visit(key);
  return result;
}

/** Created by GameWorld; components are assembled before activation. */
export class Entity {
  constructor(token, data) {
    if (token !== entities)
      throw new TypeError("Create entities through GameWorld");
    entities.set(this, data);
  }
  get id() {
    return entities.get(this).id;
  }
  get name() {
    return entities.get(this).name;
  }
  get root() {
    return entities.get(this).root;
  }
  get world() {
    return entities.get(this).world;
  }
  get state() {
    return entities.get(this).state;
  }
  get errors() {
    return Object.freeze([...entities.get(this).errors]);
  }
  get components() {
    return Object.freeze([...entities.get(this).components.values()]);
  }
  getComponent(key) {
    return entities.get(this).components.get(key) ?? null;
  }
  addComponent(key, component) {
    const data = entities.get(this);
    const owned = components.get(component);
    if (!owned || owned.owner || owned.disposed)
      throw new TypeError("Component must be fresh and unowned");
    if (data.state === "destroying" || data.state === "destroyed") {
      // An asynchronous assembly may finish after World/Entity destruction.
      component.dispose();
      throw new Error("Entity was destroyed during assembly");
    }
    if (data.state !== "initializing" || data.activating)
      throw new Error("Components must be assembled before entity activation");
    if (typeof key !== "string" || !key.trim() || data.components.has(key))
      throw new TypeError("Component keys must be nonempty and unique");
    data.lifecycle(() => {
      data.components.set(key, component);
      owned.owner = this;
      owned.key = key;
      try {
        synchronous(component.onAttach(this));
      } catch (error) {
        data.components.delete(key);
        recordEntityError(this, "onAttach", key, error);
        disposeComponent(component, []);
        throw error;
      }
    });
    if (data.state === "destroying" || data.state === "destroyed")
      throw new Error("Entity was destroyed during component attachment");
    return component;
  }
  activate() {
    const data = entities.get(this);
    if (data.state !== "initializing" || data.activating) return false;
    data.order = dependencyOrder(data);
    data.activating = true;
    data.scheduleActivation(this);
    return data.state === "active" || data.state === "initializing";
  }
  destroy() {
    const data = entities.get(this);
    if (data.state === "destroying" || data.state === "destroyed") return false;
    data.state = "destroying";
    data.scheduleDestruction(this);
    return true;
  }
  dispose() {
    return this.destroy();
  }
}

/** Phase scheduler driven by the existing simulation clock; never starts a loop. */
export function createGameWorld({ scene, systems = [] } = {}) {
  if (scene !== undefined && !scene?.isScene)
    throw new TypeError("World scene must be a Scene");
  if (
    !Array.isArray(systems) ||
    systems.some(
      (entry) =>
        entry?.phase !== "physics" ||
        typeof entry.system?.update !== "function",
    )
  )
    throw new TypeError(
      "World systems must declare the physics phase and update()",
    );
  const physics = systems.map((entry) => entry.system);
  if (new Set(physics).size !== physics.length)
    throw new TypeError("Duplicate world system");
  const members = new Set();
  const activating = new Set();
  const destroying = new Set();
  const prefix = nextWorldId++;
  let nextEntityId = 1;
  let stepping = false;
  let flushing = false;
  let lifecycleDepth = 0;
  let state = "active";
  let failed = false;
  let failure = null;
  let tick = 0;

  function flush() {
    if (stepping || flushing || lifecycleDepth > 0) return;
    flushing = true;
    const errors = [];
    try {
      // Three's added/removed events can enqueue more lifecycle work. Drain it
      // before touching shared systems, including work queued during activation.
      while (destroying.size || activating.size) {
        for (const entity of destroying) {
          destroying.delete(entity);
          activating.delete(entity);
          const data = entities.get(entity);
          if (data.state === "destroyed") continue;
          // Failed/unfinished assemblies still own every successfully attached component.
          let order = data.order;
          if (!order) {
            try {
              order = dependencyOrder(data);
            } catch {
              order = [...data.components.values()];
            }
          }
          for (const component of [...order].reverse())
            disposeComponent(component, errors);
          try {
            if (data.ownsRoot) data.root.removeFromParent();
          } catch (error) {
            recordEntityError(entity, "detachRoot", null, error);
          }
          releaseEntityRoot(data.root, entity);
          data.state = "destroyed";
          members.delete(entity);
        }
        if (activating.size) {
          const entity = activating.values().next().value;
          activating.delete(entity);
          const data = entities.get(entity);
          if (data.state !== "initializing" || state !== "active") continue;
          try {
            if (data.ownsRoot && scene && !data.root.parent)
              scene.add(data.root);
            if (data.state === "initializing" && state === "active")
              data.state = "active";
          } catch (error) {
            recordEntityError(entity, "activate", null, error);
            entity.destroy();
          }
        }
      }
      if (state === "disposing") {
        for (const system of [...physics].reverse()) {
          try {
            synchronous(system.dispose?.());
          } catch (error) {
            errors.push(error);
            failure = Object.freeze({
              tick,
              message: error instanceof Error ? error.message : String(error),
            });
          }
        }
        state = "disposed";
      }
    } finally {
      flushing = false;
    }
    if (errors.length)
      throw new AggregateError(errors, "World resource disposal failed");
  }

  function callbacks(list, name, dt, context, phase) {
    for (const entity of list) {
      if (state !== "active") return false;
      const data = entities.get(entity);
      for (const component of data.order) {
        if (data.state !== "active") break;
        if (!component.enabled || (phase && component.phase !== phase))
          continue;
        if (typeof component[name] !== "function") continue;
        try {
          if (synchronous(component[name](dt, context)) === false)
            throw new Error("Component update returned false");
        } catch (error) {
          // A component owns its failure. Quarantine it until explicitly enabled
          // again; unrelated entities and the shared simulation keep advancing.
          const owned = components.get(component);
          owned.enabled = false;
          owned.error = Object.freeze({
            phase: name,
            tick: context.tick,
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
    return state === "active";
  }

  function run(callback, frameTick = tick) {
    stepping = true;
    let result;
    const errors = [];
    try {
      result = callback();
    } catch (error) {
      errors.push(error);
    } finally {
      stepping = false;
      try {
        flush();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length || result === false) {
      failed = true;
      failure = Object.freeze({
        tick: frameTick,
        message: errors[0]?.message ?? "Shared world system update failed",
      });
    }
    if (errors.length)
      throw errors.length === 1
        ? errors[0]
        : new AggregateError(errors, "World update and cleanup failed");
    return result;
  }

  function lifecycle(callback) {
    lifecycleDepth++;
    const errors = [];
    try {
      callback();
    } catch (error) {
      errors.push(error);
    } finally {
      lifecycleDepth--;
      try {
        flush();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length)
      throw errors.length === 1
        ? errors[0]
        : new AggregateError(errors, "Component attachment and cleanup failed");
  }

  const world = Object.freeze({
    get scene() {
      return scene;
    },
    get state() {
      return failed && state === "active" ? "failed" : state;
    },
    get error() {
      return failure;
    },
    get tick() {
      return tick;
    },
    get entities() {
      return Object.freeze([...members]);
    },
    createEntity({ name = "", root = new Group(), ownsRoot = true } = {}) {
      if (state !== "active") throw new Error("World is disposed");
      if (failed) throw new Error("World has failed");
      if (
        typeof name !== "string" ||
        !root?.isObject3D ||
        typeof ownsRoot !== "boolean"
      )
        throw new TypeError("Entity requires a unique Object3D root");
      const entity = new Entity(entities, {
        id: `${prefix}:${nextEntityId++}`,
        name,
        root,
        ownsRoot,
        world,
        state: "initializing",
        activating: false,
        components: new Map(),
        errors: [],
        order: null,
        lifecycle,
        scheduleActivation(value) {
          activating.add(value);
          flush();
        },
        scheduleDestruction(value) {
          destroying.add(value);
          flush();
        },
      });
      claimEntityRoot(root, entity);
      members.add(entity);
      return entity;
    },
    async spawn(assemble, options) {
      if (typeof assemble !== "function")
        throw new TypeError("Entity assembler must be a function");
      const entity = world.createEntity(options);
      try {
        await assemble(entity);
        if (entity.state !== "initializing" || state !== "active" || failed)
          throw new Error("Entity was destroyed during assembly");
        if (!entity.activate())
          throw new Error("Entity was destroyed during activation");
        return entity;
      } catch (error) {
        try {
          entity.destroy();
        } catch (cleanupError) {
          throw new AggregateError(
            [error, cleanupError],
            "Entity assembly and cleanup failed",
          );
        }
        if (entity.errors.length) {
          const failure = new Error(
            error instanceof Error ? error.message : String(error),
            { cause: error },
          );
          failure.entityErrors = entity.errors;
          throw failure;
        }
        throw error;
      }
    },
    update(dt, context) {
      const nextTick = context?.tick ?? tick + 1;
      if (
        state !== "active" ||
        failed ||
        stepping ||
        lifecycleDepth > 0 ||
        !Number.isFinite(dt) ||
        dt <= 0 ||
        !Number.isSafeInteger(nextTick) ||
        nextTick <= tick
      )
        return false;
      dt = Math.min(dt, 0.1);
      const info = Object.freeze({ ...context, tick: nextTick });
      return run(() => {
        const list = [...members].filter((entity) => entity.state === "active");
        if (!callbacks(list, "fixedUpdate", dt, info, "beforePhysics"))
          return false;
        for (const system of physics) {
          if (
            state !== "active" ||
            synchronous(system.update(dt, info)) === false
          )
            return false;
        }
        if (!callbacks(list, "fixedUpdate", dt, info, "afterPhysics"))
          return false;
        // Presentation is part of the frame entry point, after every body has
        // published its final pose. Custom worlds need no second registration.
        if (!callbacks(list, "update", dt, info)) return false;
        tick = nextTick;
        return true;
      }, nextTick);
    },
    /** Optional extra presentation sample; normal update already includes one. */
    updatePresentation(dt, context = {}) {
      if (
        state !== "active" ||
        failed ||
        stepping ||
        lifecycleDepth > 0 ||
        !Number.isFinite(dt) ||
        dt <= 0
      )
        return false;
      return run(() =>
        callbacks(
          [...members].filter((entity) => entity.state === "active"),
          "update",
          dt,
          Object.freeze({ ...context, tick }),
        ),
      );
    },
    dispose() {
      if (state !== "active") return false;
      state = "disposing";
      // Batch destruction so failures cannot strand later entities or systems.
      for (const entity of members) {
        const data = entities.get(entity);
        data.state = "destroying";
        destroying.add(entity);
      }
      flush();
      return true;
    },
  });
  return world;
}
