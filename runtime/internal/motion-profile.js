const profiles = new WeakMap();
const positive = (v) => Number.isFinite(v) && v > 0;
// Standalone counterpart of game-contract's locomotion policy; boundary tests cover both.
const plausible = (speed, height, rigType) => {
  if (!Number.isFinite(speed) || !positive(height)) return false;
  if (rigType === "quadruped") {
    const ratio = speed / height;
    return ratio >= 0.15 && ratio <= 22;
  }
  return (speed * 1.8) / height >= 0.2 && (speed * 1.8) / height <= 12;
};

/** Call only after checking provenance against the actual loaded resource. */
export function parseMotionProfile(profile, hash, scale = 1, rigType) {
  const valid =
    profile?.schemaVersion === 1 &&
    ["in_place_foot_support_v1", "in_place_contact_fit_v2"].includes(
      profile.method,
    ) &&
    typeof hash === "string" &&
    /^[a-f0-9]{64}$/.test(hash) &&
    profile.modelSha256 === hash &&
    positive(profile.referenceHeight) &&
    positive(scale) &&
    profile.clips &&
    typeof profile.clips === "object" &&
    !Array.isArray(profile.clips) &&
    Object.keys(profile.clips).length <= 128;
  const status = !profile ? "missing" : valid ? "verified" : "rejected";
  const clips = Object.create(null);
  if (valid)
    for (const [name, c] of Object.entries(profile.clips)) {
      if (
        c?.status === "calibrated" &&
        positive(c.speed) &&
        plausible(c.speed, profile.referenceHeight, rigType) &&
        (c.estimatedSpeed == null ||
          plausible(c.estimatedSpeed, profile.referenceHeight, rigType)) &&
        positive(c.speed * scale) &&
        positive(c.duration) &&
        Number.isFinite(c.confidence) &&
        c.confidence >= 0 &&
        (profile.method === "in_place_foot_support_v1"
          ? c.confidence >= 0.75
          : c.fit &&
            ["heel_toe", "foot_bone", "mixed"].includes(c.fit.contactModel) &&
            Number.isSafeInteger(c.fit.segments) &&
            c.fit.segments >= 2 &&
            Number.isSafeInteger(c.fit.sampleCount) &&
            c.fit.sampleCount >= 8 &&
            Number.isFinite(c.fit.coverage) &&
            c.fit.coverage >= 0.08 &&
            c.fit.coverage <= 1 &&
            Number.isFinite(c.fit.relativeDrift) &&
            c.fit.relativeDrift >= 0 &&
            c.fit.relativeDrift <= 0.025 &&
            Number.isFinite(c.fit.rmsDrift) &&
            c.fit.rmsDrift >= 0 &&
            Math.abs(
              c.fit.rmsDrift / profile.referenceHeight - c.fit.relativeDrift,
            ) < 1e-6 &&
            Number.isFinite(c.fit.maxDrift) &&
            c.fit.maxDrift >= c.fit.rmsDrift) &&
        c.confidence <= 1 &&
        Array.isArray(c.issues) &&
        c.issues.length === 0
      )
        clips[name] = Object.freeze({
          duration: c.duration,
          speed: c.speed * scale,
        });
    }
  return Object.freeze({ status, clips: Object.freeze(clips) });
}

export function registerMotionProfile(root, profile, hash, scale = 1, rigType) {
  const parsed = parseMotionProfile(profile, hash, scale, rigType);
  profiles.set(root, parsed);
  return parsed.status;
}

export function readMotionProfile(root) {
  for (let node = root; node; node = node.parent) {
    const profile = profiles.get(node);
    if (profile) return profile;
  }
  return Object.freeze({ status: "missing", clips: Object.freeze({}) });
}

export function motionProfileStatus(root, clipMetadata) {
  if (clipMetadata && typeof clipMetadata.status === "string")
    return clipMetadata.status;
  for (let node = root; node; node = node.parent) {
    const profile = profiles.get(node);
    if (profile) return profile.status;
  }
  return "missing";
}

export function getClipNominalSpeed(clipMetadata, root, clipName, duration) {
  const lookup = (profile) => {
    const clip = profile?.clips?.[clipName];
    if (!clip) return null;
    if (duration !== undefined && Math.abs(clip.duration - duration) > 0.001)
      return null;
    return clip.speed;
  };
  if (clipMetadata?.clips) {
    const speed = lookup(clipMetadata);
    if (speed !== null) return speed;
  }
  for (let node = root; node; node = node.parent) {
    const profile = profiles.get(node);
    if (!profile) continue;
    return lookup(profile);
  }
  return null;
}

export function calibratedBinding(
  root,
  source,
  binding,
  semantic,
  enabled,
  clipMetadata,
) {
  // Semantic binding is the caller's classification. Never auto-retime a jump,
  // montage, trimmed clip, or an explicit manually calibrated binding.
  if (
    !enabled ||
    (binding.retime !== true &&
      !/^(walk|run|sprint)(_(forward|forward_right|right|back_right|back|back_left|left|forward_left))?$/.test(
        semantic,
      )) ||
    binding.nominalSpeed !== undefined ||
    binding.retime === false ||
    binding.inPlace ||
    binding.startTime !== undefined ||
    binding.endTime !== undefined ||
    binding.loop === false
  )
    return {};
  const speed = getClipNominalSpeed(
    clipMetadata,
    root,
    source.name,
    source.duration,
  );
  if (speed === null) return {};
  return { nominalSpeed: speed, retime: true };
}
