import { Box3, Quaternion, Ray, Vector3 } from 'three';
import { createMouseLook } from '../runtime/mouse-look.js';

const RAD = Math.PI / 180;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const mix = (a, b, t) => a + (b - a) * t;
const ease = t => t * t * t * (t * (t * 6 - 15) + 10);
const valid = Number.isFinite;
const UP = new Vector3(0, 1, 0);
const BACK = new Vector3(0, 0, -1);
const DESIGN_ASPECT = 16 / 9;
const PHASES = new Set(['cover', 'play', 'pause', 'result', 'cutscene']);

function read(out, p) {
  if (!p) return false;
  const array = Array.isArray(p);
  const x = array ? p[0] : p.x;
  const y = array ? p[1] : p.y;
  const z = array ? p[2] : p.z;
  if (!valid(x) || !valid(y) || !valid(z)) return false;
  out.set(x, y, z);
  return true;
}

/** Seated workshop camera. Craft input is never captured, redirected, or consumed. */
export function createGameCamera(world, options = {}) {
  const camera = world.camera;
  const canvas = world.renderer.domElement;
  world.cameraRig?.setPreset('manual');
  const look = createMouseLook(canvas, { enabled: false, hideCursor: false });
  const perspective = camera.isPerspectiveCamera;
  const eye = new Vector3();
  const gaze = new Vector3();
  const baseEye = new Vector3();
  const baseGaze = new Vector3();
  const fromEye = new Vector3();
  const fromGaze = new Vector3();
  const focusEye = new Vector3();
  const focusGaze = new Vector3();
  const center = new Vector3();
  const sample = new Vector3();
  const panFrom = new Vector3();
  const panGoal = new Vector3();
  const boom = new Vector3();
  const dir = new Vector3(0, 0, 1);
  const orientation = new Quaternion();
  const aim = new Ray(new Vector3(), new Vector3(0, 0, 1));
  const boundsBox = new Box3();
  const extent = new Vector3();
  const coverOffset = new Vector3();
  const view = [0, 0, 1];
  let phase = PHASES.has(options.initialPhase) ? options.initialPhase : 'cover';
  let posePhase = phase;
  let aspect = (canvas.clientWidth || canvas.width || 16) / (canvas.clientHeight || canvas.height || 9);
  // Design gate: a 2.37 × 1.27 sheet. The optical axis meets the bench
  // behind the sheet center, reserving the upper frame for the workshop.
  let distance = 2.085;
  let height = 2.065;
  let fov = 46;
  let yaw = 0.025;
  let pitch = -38.5 * RAD;
  let mapBounds = null;
  let registered = false;
  let scale = 1;
  let disposed = false;
  let initialized = false;
  let focused = false;
  let focusFov = fov;
  let elapsed = 0;
  let duration = 0;
  let panned = false;
  let panElapsed = 0;
  let panDuration = 0;
  let currentFov = fov;
  let baseFov = fov;
  let occlusion = Infinity;
  let obstructed = false;
  let stateYaw = yaw;
  let statePitch = pitch;
  let stateDistance = distance;
  let orthoSpan = 0;
  const state = Object.freeze({
    get phase() { return phase; },
    get locked() { return false; },
    get obstructed() { return obstructed; },
    get yaw() { return stateYaw; },
    get pitch() { return statePitch; },
    get distance() { return stateDistance; },
    get fov() { return currentFov; },
    get viewDirection() { return [view[0], view[1], view[2]]; },
  });

  function sampleBench() {
    if (panned || registered) return;
    const s = options.getSubject?.();
    if (!read(sample, s?.position)) return;
    center.copy(sample);
    // An optional thin tabletop subject gives the setup a physical scale. Never
    // follow its live transform: the leather will later lift and turn off the mat.
    if (!registered && s.object) {
      boundsBox.setFromObject(s.object);
      if (!boundsBox.isEmpty()) {
        boundsBox.getSize(extent);
        if (Math.min(extent.x, extent.z) > 0.05 && extent.y < 0.16 * Math.min(extent.x, extent.z)) {
          scale = clamp(Math.max(extent.x / 2.37, extent.z / 1.27), 0.06, 30);
          boundsBox.getCenter(center);
          center.y = boundsBox.max.y;
        }
      }
    }
    registered = true;
  }

  function constrain(p) {
    if (!mapBounds) return;
    p.x = clamp(p.x, mapBounds.minX, mapBounds.maxX);
    p.z = clamp(p.z, mapBounds.minZ, mapBounds.maxZ);
  }

  function groundY(x, z) {
    const g = options.getGroundHeight?.(x, z);
    return valid(g) ? g + 0.35 : -Infinity;
  }

  // Boom parameter in meters; expand boxes by the near-plane footprint. Ignore
  // boxes containing the bench anchor (e.g. the tabletop itself).
  function boxEntry(b, origin, along, pad, limit) {
    let enter = 0;
    let exit = limit;
    for (let i = 0; i < 3; i++) {
      const axis = i === 0 ? 'x' : i === 1 ? 'y' : 'z';
      const p = origin[axis];
      const d = along[axis];
      const lo = b.min[axis] - pad;
      const hi = b.max[axis] + pad;
      if (Math.abs(d) < 1e-9) {
        if (p < lo || p > hi) return limit;
      } else {
        const a = (lo - p) / d;
        const z = (hi - p) / d;
        enter = Math.max(enter, Math.min(a, z));
        exit = Math.min(exit, Math.max(a, z));
        if (exit < enter) return limit;
      }
    }
    return enter > 0 ? enter : limit;
  }

  function compose(dt, settle) {
    const result = posePhase === 'result';
    // Preserve horizontal working width on narrow displays. A wider lens helps
    // first; the remaining fit comes from a seated dolly back and a small rise.
    const narrow = clamp((DESIGN_ASPECT - aspect) / (DESIGN_ASPECT - 0.65), 0, 1);
    const vFov = clamp(fov + narrow * 11 - (result ? 1.5 : 0), 16, 100);
    const fit = Math.max(1, DESIGN_ASPECT * Math.tan(fov * RAD / 2) /
      (Math.max(0.1, aspect) * Math.tan((vFov + (result ? 1.5 : 0)) * RAD / 2)));
    const headingX = Math.sin(yaw);
    const headingZ = Math.cos(yaw);
    const back = distance * scale * fit * (result ? 0.94 : 1);
    const rise = height * scale * (1 + (fit - 1) * 0.63);
    baseEye.set(center.x - headingX * back, center.y + rise, center.z - headingZ * back);
    if (posePhase === 'cover') baseEye.add(coverOffset);
    baseEye.y = Math.max(baseEye.y, groundY(baseEye.x, baseEye.z));
    const tilt = clamp(pitch + narrow * 5 * RAD + (result ? 9 * RAD : 0), -1.49, 1.49);
    const lookLength = Math.hypot(back, rise);
    baseGaze.set(headingX * Math.cos(tilt), Math.sin(tilt), headingZ * Math.cos(tilt));
    baseGaze.multiplyScalar(lookLength).add(baseEye);
    baseFov = vFov;

    sample.copy(center);
    sample.y += 0.11 * scale;
    boom.subVectors(baseEye, sample);
    const length = boom.length();
    if (length < 1e-6) return;
    boom.multiplyScalar(1 / length);
    let limit = length;
    const boxes = options.getObstacles?.();
    if (boxes) {
      const pad = Math.max(0.06 * scale, Math.min(0.35, camera.near || 0.1));
      for (let i = 0; i < boxes.length; i++) {
        const box = boxes[i];
        if (!box.containsPoint(sample)) limit = boxEntry(box, sample, boom, pad, limit);
      }
    }
    if (options.getGroundHeight) {
      for (let i = 1; i <= 20; i++) {
        const d = limit * i / 20;
        if (sample.y + boom.y * d < groundY(sample.x + boom.x * d, sample.z + boom.z * d)) {
          // Ignore a blocked interval immediately beside the work surface; the
          // eye still receives the final hard floor clamp below.
          if (d > Math.max(0.8, 0.40 * scale)) {
            limit = Math.max(0, d - limit / 20);
            break;
          }
        }
      }
    }
    const previous = Math.min(occlusion, length);
    occlusion = settle ? limit : Math.min(limit, mix(previous, limit, 1 - Math.exp(-dt / 0.45)));
    obstructed = occlusion < length - 0.002;
    if (obstructed) {
      baseEye.copy(sample).addScaledVector(boom, occlusion);
      baseEye.y = Math.max(baseEye.y, groundY(baseEye.x, baseEye.z));
      baseGaze.copy(center).addScaledVector(UP, 0.08 * scale);
    }
  }

  function applyLens() {
    let dirty = false;
    if (perspective) {
      if (camera.fov !== currentFov || camera.aspect !== aspect) {
        camera.fov = currentFov;
        camera.aspect = aspect;
        dirty = true;
      }
    } else {
      const span = 2 * Math.max(0.01, stateDistance) * Math.tan(currentFov * RAD / 2);
      if (orthoSpan !== span || camera.right !== span * aspect / 2) {
        orthoSpan = span;
        camera.left = -span * aspect / 2;
        camera.right = span * aspect / 2;
        camera.top = span / 2;
        camera.bottom = -span / 2;
        dirty = true;
      }
    }
    if (dirty) camera.updateProjectionMatrix();
  }

  function renderPose() {
    dir.subVectors(gaze, eye);
    if (dir.lengthSq() > 1e-12) dir.normalize();
    else dir.copy(aim.direction);
    camera.up.copy(UP);
    camera.position.copy(eye);
    camera.lookAt(sample.copy(eye).add(dir));
    camera.updateMatrixWorld(true);
    camera.getWorldPosition(aim.origin);
    camera.getWorldQuaternion(orientation);
    aim.direction.copy(BACK).applyQuaternion(orientation).normalize();
    view[0] = aim.direction.x; view[1] = aim.direction.y; view[2] = aim.direction.z;
    stateYaw = Math.atan2(view[0], view[2]);
    statePitch = Math.asin(clamp(view[1], -1, 1));
    stateDistance = eye.distanceTo(center);
    applyLens();
  }

  let fromFov = fov;
  function transition(seconds) {
    fromEye.copy(eye);
    fromGaze.copy(gaze);
    fromFov = currentFov;
    elapsed = 0;
    duration = seconds;
  }
  const seconds = (value, fallback) => valid(value) ? clamp(value, 0, 20) : fallback;

  function step(dt, settle = false) {
    sampleBench();
    if (panElapsed < panDuration) {
      panElapsed = settle ? panDuration : Math.min(panElapsed + dt, panDuration);
      center.lerpVectors(panFrom, panGoal, ease(panElapsed / panDuration));
    }
    constrain(center);
    compose(dt, settle);
    elapsed = settle ? duration : Math.min(elapsed + dt, duration);
    const t = duration > 0 ? ease(elapsed / duration) : 1;
    const targetEye = focused ? focusEye : baseEye;
    const targetGaze = focused ? focusGaze : baseGaze;
    const targetFov = focused ? focusFov : baseFov;
    if (t >= 1) {
      eye.copy(targetEye);
      gaze.copy(targetGaze);
      currentFov = targetFov;
    } else {
      eye.lerpVectors(fromEye, targetEye, t);
      gaze.lerpVectors(fromGaze, targetGaze, t);
      currentFov = mix(fromFov, targetFov, t);
    }
    renderPose();
    initialized = true;
  }

  function update(dt) {
    if (disposed) return;
    look.consume(); // Deliberately discarded in every phase, including play.
    if (phase === 'pause' && initialized) return;
    step(valid(dt) ? clamp(dt, 0, 1) : 0);
  }

  function snap() {
    if (disposed) return;
    look.consume();
    step(0, true);
  }

  function resize(w, h) {
    if (disposed || !valid(w) || !valid(h) || w <= 0 || h <= 0) return;
    aspect = w / h;
    world.cameraDirector?.resize(w, h);
    step(0);
  }

  function setPhase(next, opts) {
    if (disposed || !PHASES.has(next)) return;
    const priorPose = posePhase;
    phase = next;
    if (next !== 'pause') {
      posePhase = next;
      if (next !== priorPose) {
        if (next === 'cover' || (next === 'play' && priorPose === 'result')) focused = false;
        transition(next === 'result' ? 1.2 : 0.85);
      }
    }
    if (opts?.snap) snap();
  }

  function focus(spec) {
    if (disposed || !read(sample, spec?.position) || !read(boom, spec.lookAt)) return;
    transition(seconds(spec.duration, 1.15));
    focusEye.copy(sample);
    focusGaze.copy(boom);
    focusFov = valid(spec.fov) ? clamp(spec.fov, 12, 148) : baseFov;
    focused = true;
    if (duration === 0) step(0);
  }

  function clearFocus(opts) {
    if (disposed || !focused) return;
    transition(seconds(opts?.duration, 1.1));
    focused = false;
    if (duration === 0) step(0);
  }

  function panTo(target, opts) {
    if (disposed || !target) return;
    const a = Array.isArray(target);
    const x = a ? target[0] : target.x;
    const z = a ? target[target.length === 2 ? 1 : 2] : target.z;
    const y = a ? (target.length === 3 ? target[1] : center.y) : target.y ?? center.y;
    if (!valid(x) || !valid(y) || !valid(z)) return;
    panned = true;
    panFrom.copy(center);
    panGoal.set(x, y, z);
    constrain(panGoal);
    panElapsed = 0;
    panDuration = opts?.snap ? 0 : seconds(opts?.duration, 0.9);
    if (panDuration === 0) { center.copy(panGoal); snap(); }
  }

  function tune(patch) {
    if (disposed || !patch) return;
    transition(0.6);
    if (valid(patch.distance)) distance = clamp(patch.distance, 0.05, 10000) / scale;
    if (valid(patch.height)) height = clamp(patch.height, 0.01, 10000) / scale;
    if (valid(patch.fov)) fov = clamp(patch.fov, 16, 96);
    if (valid(patch.yaw)) yaw = patch.yaw;
    if (valid(patch.pitch)) pitch = clamp(patch.pitch, -1.49, 1.49);
    read(coverOffset, patch.coverOffset);
    const b = patch.bounds;
    if (b && valid(b.minX) && valid(b.maxX) && valid(b.minZ) && valid(b.maxZ)) {
      mapBounds = { minX: Math.min(b.minX, b.maxX), maxX: Math.max(b.minX, b.maxX),
        minZ: Math.min(b.minZ, b.maxZ), maxZ: Math.max(b.minZ, b.maxZ) };
      constrain(panGoal);
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    look.dispose();
  }

  snap();
  return { setPhase, capturePointer() {}, releasePointer() { if (!disposed) look.release(); },
    pulse() {}, focus, clearFocus, panTo, tune, snap, update, resize,
    getAimRay() { return aim.clone(); }, get state() { return state; }, dispose };
}
