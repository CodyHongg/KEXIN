// Selected from the brief. Tune this template; no resize loop or extra render pass.
// profile names the installed fragment template; changing the label alone does not replace GLSL.
// The default template retains its original material/light controls. Style uniforms tune flat/toon only.
export const SHADING_STYLE = {
  "profile": "default",
  "lighting": 1,
  "hardness": 0,
  "bands": 3,
  "shadow": 1,
  "specular": 1,
  "normal": 1,
  "toneMapped": true
};
export function syncShadingUniforms() { return false; }
export function shadingUniforms() { return {}; }
