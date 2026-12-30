// Device render tier: one decision for every PC-only feature.
//
// "pc" for mouse/trackpad devices, "mobile" for touch devices. scene-renderer (AO,
// contact shadows), setupLighting (local-light shadows) and authored scatter read the
// same answer, so a phone never pays for one PC feature that another left on.
//
// Review captures pin the tier with ?mode=mobile, so screenshots show the baseline every
// player gets; PC extras only add on top of it. ?mode=pc forces the PC tier on a phone.

const forced =
  typeof location === "object" && location
    ? new URLSearchParams(location.search || "").get("mode")
    : null;
const coarse =
  typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;

export const RENDER_TIER =
  forced === "mobile" || forced === "pc" ? forced : coarse ? "mobile" : "pc";

/** Tier-scaled budgets. PC caps main shadow at 2048 and mobile at 1024 to bound shadow fill-rate. */
export const TIER = Object.freeze(
  RENDER_TIER === "pc"
    ? {
        /** Multiply scatter counts of grass, flowers, shrubs and trees (not rocks, props or collision). */
        scatterScale: 1.5,
        /** Multiply detail cull / fade distances of scattered vegetation. */
        detailDistanceScale: 1.5,
        /** Main light shadow map size (setupLighting). */
        mainShadowMapSize: 2048,
        /** Local spot/point lights that may cast shadows in addition to the main light. */
        localShadowLights: 3,
        /** Screen-space contact shadows from the main light (scene-renderer). */
        contactShadows: true,
      }
    : {
        scatterScale: 1,
        detailDistanceScale: 1,
        mainShadowMapSize: 1024,
        localShadowLights: 0,
        contactShadows: false,
      },
);

/** Integer count for a scatter loop: scaleCount(1800) → 2700 on PC, 1800 on mobile. */
export function scaleCount(count) {
  return Math.round(count * TIER.scatterScale);
}

/** Distance for vegetation culling or fading: scaleDistance(42) → 63 on PC. */
export function scaleDistance(distance) {
  return distance * TIER.detailDistanceScale;
}
