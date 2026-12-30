import * as THREE from "three";

// Rotational effects run after the base pose and collision, never inside the tracking state.
const SHAKE_PRESETS = Object.freeze({
  shot: { duration: 0.13, amplitude: 0.007, frequency: 24 },
  hit: { duration: 0.3, amplitude: 0.022, frequency: 15 },
  explosion: { duration: 0.65, amplitude: 0.035, frequency: 10 },
});

/** Rotational camera impulse generator modeled after Cinemachine Impulse. */
export function createCameraEffects() {
  const impulses = [];
  const angles = new THREE.Euler(0, 0, 0, "YXZ");
  const delta = new THREE.Quaternion();
  let scale = 1;
  let sequence = 0;

  return {
    trigger(name = "hit", options = {}) {
      const preset = SHAKE_PRESETS[name];
      if (!Object.hasOwn(SHAKE_PRESETS, name))
        throw new Error(`Unknown camera shake: ${name}`);
      const intensity = options.intensity ?? 1;
      const duration = options.duration ?? preset.duration;
      if (
        !Number.isFinite(intensity) ||
        intensity < 0 ||
        !Number.isFinite(duration) ||
        duration <= 0
      ) {
        throw new Error(
          "Camera shake requires nonnegative intensity and positive duration",
        );
      }
      if (scale === 0 || intensity === 0) return;
      if (impulses.length === 8) impulses.shift();
      impulses.push({
        ...preset,
        amplitude: preset.amplitude * Math.min(intensity, 2),
        duration: Math.min(duration, 10),
        time: 0,
        phase: ++sequence * 2.399963,
      });
    },
    clear() {
      impulses.length = 0;
    },
    setScale(value) {
      if (!Number.isFinite(value)) return;
      scale = THREE.MathUtils.clamp(value, 0, 1);
      if (scale === 0) impulses.length = 0;
    },
    get active() {
      return impulses.length > 0;
    },
    computeCorrection(dt, out = delta) {
      angles.set(0, 0, 0, "YXZ");
      for (let i = impulses.length - 1; i >= 0; i--) {
        const impulse = impulses[i];
        impulse.time += dt;
        if (impulse.time >= impulse.duration) {
          impulses.splice(i, 1);
          continue;
        }
        const envelope = (1 - impulse.time / impulse.duration) ** 2;
        const amplitude = impulse.amplitude * envelope * scale;
        const phase =
          impulse.phase + impulse.time * impulse.frequency * Math.PI * 2;
        angles.x += Math.sin(phase) * amplitude;
        angles.y += Math.sin(phase * 0.83 + 1.7) * amplitude * 0.65;
        angles.z += Math.sin(phase * 0.67 + 3.1) * amplitude * 0.35;
      }
      if (!impulses.length) {
        out.identity();
        return false;
      }
      for (const axis of ["x", "y", "z"])
        angles[axis] = THREE.MathUtils.clamp(angles[axis], -0.06, 0.06);
      out.setFromEuler(angles);
      return true;
    },
    apply(camera, dt) {
      if (this.computeCorrection(dt, delta)) camera.quaternion.multiply(delta);
    },
  };
}
