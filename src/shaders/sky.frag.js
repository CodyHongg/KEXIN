export default `
// 此天空未启用 fog:true：fogColor 是手动传入的线性工作空间颜色，与自动更新的雾 uniform 不同。
// 下方先在线性空间调色，再统一 tone mapping / 输出转换一次。atmosphere 的 sky 模式会在输出
// 转换前按相机最远距离计算距离/高度雾，不按天空球半径计算，也不修改基础渐变的 fogColor。
uniform vec3 zenithColor;
uniform vec3 fogColor;
uniform sampler2D skyMap;
uniform bool hasSkyMap;
uniform float skyRotation;
uniform float skyRepeat;
uniform vec2 skyElevationRange;
uniform vec2 skyVerticalUvRange;
uniform float skyEdgeFade;
uniform float skySeamBlend;
uniform float skyIntensity;
uniform float skyExplicitZenith;
// 整个天空在线性空间调色；RGB 倍率可大于 1，输出转换前不截断。
uniform vec3 color_mul;
varying vec3 vWorldPos;
void main() {
  vec3 dir = normalize(vWorldPos - cameraPosition);
  float skyT = smoothstep(0.0, 0.5, dir.y);
  vec3 color = mix(fogColor, zenithColor, skyT);
  if (hasSkyMap) {
    // 天空带：横向环绕，纵向只覆盖配置的仰角；不是完整球面全景。
    float elevation = asin(clamp(dir.y, -1.0, 1.0));
    float repeats = max(1.0, floor(skyRepeat));
    float u = fract((atan(dir.x, -dir.z) / 6.28318530718 + 0.5 + skyRotation / 6.28318530718) * repeats);
    float v = clamp((elevation - skyElevationRange.x) / max(0.0001, skyElevationRange.y - skyElevationRange.x), 0.0, 1.0);
    // Remap the source crop without changing sky coverage or edge fading; never repeat vertically.
    vec2 crop = clamp(skyVerticalUvRange, 0.0, 1.0);
    float cropMin = min(crop.x, crop.y);
    float cropMax = max(crop.x, crop.y);
    v = mix(cropMin, cropMax, v);
    // Differentiate the direction, not wrapped UVs: fract/atan seams otherwise select coarse mip levels.
    vec3 dx = dFdx(dir), dy = dFdy(dir);
    float azimuthScale = repeats / (6.28318530718 * max(dot(dir.xz, dir.xz), 0.000001));
    vec2 uvDx = vec2((dir.x * dx.z - dir.z * dx.x) * azimuthScale, dFdx(v));
    vec2 uvDy = vec2((dir.x * dy.z - dir.z * dy.x) * azimuthScale, dFdy(v));
    vec3 mapped = textureGrad(skyMap, vec2(u, v), uvDx, uvDy).rgb;
    // 原图边缘未完全连续时，在窄带内对两端做对称过渡；不宣称修复云形等内容。
    float seam = 0.5 * (1.0 - smoothstep(0.0, max(0.00001, skySeamBlend), min(u, 1.0-u)));
    if (skySeamBlend > 0.0) mapped = mix(mapped, textureGrad(skyMap, vec2(1.0-u, v), uvDx * vec2(-1.0, 1.0), uvDy * vec2(-1.0, 1.0)).rgb, seam);
    float fade = max(0.0001, skyEdgeFade);
    float bottomCov = smoothstep(skyElevationRange.x, skyElevationRange.x + fade, elevation);
    if (skyExplicitZenith < 0.5) {
      // 未显式指定 zenithColor 时，沿贴图顶边取多方位均值作为无缝天顶帽，避免退回默认白天蓝
      // #4d84c4 形成头顶蓝斑，并在较宽过渡带内柔化圆柱贴图向 90° 极点收敛时的辐射拉丝。
      float span = max(0.0001, skyElevationRange.y - skyElevationRange.x);
      float topFade = max(fade, min(0.28, span * 0.35));
      float topStart = skyElevationRange.y - topFade;
      vec3 skyColor = mapped;
      if (elevation > topStart) {
        float cropNear = mix(cropMin, cropMax, 0.94);
        vec3 cap = vec3(0.0);
        for (int i = 0; i < 8; i++) {
          float su = (float(i) + 0.5) * 0.125;
          cap += textureGrad(skyMap, vec2(su, cropMax), vec2(0.0), vec2(0.0)).rgb;
        }
        for (int i = 0; i < 4; i++) {
          float su = (float(i) + 0.25) * 0.25;
          cap += textureGrad(skyMap, vec2(su, cropNear), vec2(0.0), vec2(0.0)).rgb;
        }
        cap /= 12.0;
        float capT = smoothstep(topStart, skyElevationRange.y, elevation);
        capT = capT * capT * (3.0 - 2.0 * capT);
        skyColor = mix(mapped, cap, capT);
      }
      color = mix(color, skyColor * skyIntensity, bottomCov);
    } else {
      float topCov = skyElevationRange.y >= 1.562
        ? 1.0
        : (1.0 - smoothstep(skyElevationRange.y - fade, skyElevationRange.y, elevation));
      color = mix(color, mapped * skyIntensity, bottomCov * topCov);
    }
  }
  gl_FragColor = vec4(color * color_mul, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;
