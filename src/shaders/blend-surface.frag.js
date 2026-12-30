export default `
#include <common>
#include <packing>
#include <fog_pars_fragment>
#include <lights_pars_begin>
#include <cube_uv_reflection_fragment>
uniform float fogHeightMax;
#include <shadowmap_pars_fragment>
#include <shadowmask_pars_fragment>
#ifdef HM_BLEND_MAP_BASE
uniform sampler2D mapBase;
#endif
#ifdef HM_BLEND_MAP_BLEND
uniform sampler2D mapBlend;
#endif
#ifdef HM_BLEND_MAP_ELEVATION
uniform sampler2D mapElevation;
#endif
#ifdef HM_BLEND_MAP_CLIFF
uniform sampler2D mapCliff;
#endif
uniform bool hasMapBase;
uniform bool hasMapBlend;
uniform bool hasMapElevation;
uniform bool hasMapCliff;
#ifdef HM_BLEND_PMREM
uniform sampler2D hmPmremMap;
uniform bool hmHasPmrem;
uniform float hmEnvIntensity;
#endif
#ifdef HM_BLEND_PBR
uniform sampler2D hmPbrNormalAtlas;
uniform sampler2D hmPbrOrmAtlas;
uniform vec4 hmPbrBaseRect;
uniform vec4 hmPbrBaseParam;
uniform vec4 hmPbrBlendRect;
uniform vec4 hmPbrBlendParam;
uniform vec4 hmPbrElevRect;
uniform vec4 hmPbrElevParam;
uniform vec4 hmPbrCliffRect;
uniform vec4 hmPbrCliffParam;
uniform float hmPbrNormalScale;
uniform float hmPbrAoStrength;
uniform float hmPbrRoughStrength;
uniform float hmPbrReady;
#endif
uniform float surfaceRoughness; // 控高光锐度/范围（越低越光滑、高光越锐）
uniform float specStrength;     // 控高光强度（0=无高光，湿石/沥青/瓷砖/冰面等给高值）
uniform float noiseScale;
uniform float noiseContrast;
uniform float noiseOffset;
uniform float uvScale;
uniform int noiseOctaves;
uniform float noiseLacunarity;
uniform float distortionScale;
uniform bool enableElevationBlend;
uniform float elevationMin;
uniform float elevationBlendSmooth;
uniform float elevationNoiseStrength;
uniform bool enableCliffBlend;
uniform float cliffAngleMin;
uniform float cliffBlendSmooth;
uniform float cliffNoiseStrength;
uniform float triplanarSharpness;
varying vec3 vNormal;
varying vec3 vWorldPos;
varying vec3 vTexPos;      // 纹理映射用：局部坐标×物体缩放
varying vec3 vTexNormal;   // 纹理映射用：局部法线
varying vec2 vUv;
vec2 hash2(vec2 p) { p = vec2(dot(p, vec2(127.1, 311.7)), dot(p, vec2(269.5, 183.3))); return -1.0 + 2.0 * fract(sin(p) * 43758.5453123); }
float vnoise(vec2 p) {
  vec2 i = floor(p); vec2 f = fract(p);
  vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  float a = dot(hash2(i), f);
  float b = dot(hash2(i + vec2(1.0, 0.0)), f - vec2(1.0, 0.0));
  float c = dot(hash2(i + vec2(0.0, 1.0)), f - vec2(0.0, 1.0));
  float d = dot(hash2(i + vec2(1.0, 1.0)), f - vec2(1.0, 1.0));
  return 0.5 + 0.5 * mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}
float fbm(vec2 p) {
  float v = 0.0; float amp = 0.5;
  for (int i = 0; i < 8; i++) { if (i >= noiseOctaves) break; v += amp * vnoise(p); p *= noiseLacunarity; amp *= 0.5; }
  return v / max(1.0 - pow(0.5, float(noiseOctaves)), 1e-4);
}
vec3 triplanar(sampler2D tex, vec3 wpos, vec3 blendW, float scale) {
  vec3 acc = vec3(0.0);
  float wSum = 0.0;
  if (blendW.x > 0.01) { acc += texture2D(tex, wpos.zy * scale).rgb * blendW.x; wSum += blendW.x; }
  if (blendW.y > 0.01) { acc += texture2D(tex, wpos.xz * scale).rgb * blendW.y; wSum += blendW.y; }
  if (blendW.z > 0.01) { acc += texture2D(tex, wpos.xy * scale).rgb * blendW.z; wSum += blendW.z; }
  return acc / max(wSum, 1e-4);
}
float fbmTriplanar(vec3 wpos, vec3 blendW, float scale) {
  float acc = 0.0;
  float wSum = 0.0;
  if (blendW.x > 0.01) { acc += fbm(wpos.zy * scale) * blendW.x; wSum += blendW.x; }
  if (blendW.y > 0.01) { acc += fbm(wpos.xz * scale) * blendW.y; wSum += blendW.y; }
  if (blendW.z > 0.01) { acc += fbm(wpos.xy * scale) * blendW.z; wSum += blendW.z; }
  return acc / max(wSum, 1e-4);
}
float D_GGX(float NdotH, float a) {
  float a2 = a * a;
  float d = NdotH * NdotH * (a2 - 1.0) + 1.0;
  return a2 / max(PI * d * d, 1e-7);
}
float V_SmithGGX(float NdotL, float NdotV, float a) {
  float a2 = a * a;
  float ggxV = NdotL * sqrt(max(NdotV * NdotV * (1.0 - a2) + a2, 1e-7));
  float ggxL = NdotV * sqrt(max(NdotL * NdotL * (1.0 - a2) + a2, 1e-7));
  return 0.5 / max(ggxV + ggxL, 1e-7);
}
vec3 F_Schlick(vec3 f0, float VdotH) {
  return f0 + (1.0 - f0) * pow(clamp(1.0 - VdotH, 0.0, 1.0), 5.0);
}
vec2 hmEnvBRDFApprox(float roughness, float NdotV) {
  const vec4 c0 = vec4(-1.0, -0.0275, -0.572, 0.022);
  const vec4 c1 = vec4(1.0, 0.0425, 1.04, -0.04);
  vec4 r = roughness * c0 + c1;
  float a004 = min(r.x * r.x, exp2(-9.28 * NdotV)) * r.x + r.y;
  return vec2(-1.04, 1.04) * a004 + r.zw;
}
#ifdef HM_BLEND_PBR
vec3 hmPbrSampleAtlas(sampler2D atlas, vec4 rect, vec4 param, vec2 uv) {
  vec2 gdx = dFdx(uv) * rect.zw;
  vec2 gdy = dFdy(uv) * rect.zw;
  float maxG = param.z;
  float lx = length(gdx);
  if (lx > maxG && lx > 1e-7) gdx *= maxG / lx;
  float ly = length(gdy);
  if (ly > maxG && ly > 1e-7) gdy *= maxG / ly;
  vec2 auv = rect.xy + param.xy + fract(uv) * rect.zw;
  #if __VERSION__ >= 300
  return textureGrad(atlas, auv, gdx, gdy).rgb;
  #else
  return texture2D(atlas, auv).rgb;
  #endif
}
vec3 hmPbrDecodeN(vec3 rgb, float str) {
  vec3 t = rgb * 2.0 - 1.0;
  t.xy *= str;
  t.z = max(t.z, 0.16);
  return normalize(t);
}
vec3 hmPbrAdaptiveN(sampler2D atlas, vec4 rect, vec4 param, vec3 wpos, vec3 geoN, vec3 blendW, float scale, float str) {
  float sy = geoN.y >= 0.0 ? 1.0 : -1.0;
  if (abs(geoN.y) > 0.85) {
    vec3 ty = hmPbrDecodeN(hmPbrSampleAtlas(atlas, rect, param, wpos.xz * scale), str);
    return normalize(vec3(ty.x + geoN.x, abs(ty.z) * sy, ty.y + geoN.z));
  }
  vec3 acc = vec3(0.0);
  if (blendW.x > 0.01) {
    vec3 tx = hmPbrDecodeN(hmPbrSampleAtlas(atlas, rect, param, wpos.zy * scale), str);
    float sx = geoN.x >= 0.0 ? 1.0 : -1.0;
    acc += vec3(abs(tx.z) * sx, tx.y + geoN.y, tx.x + geoN.z) * blendW.x;
  }
  if (blendW.y > 0.01) {
    vec3 ty = hmPbrDecodeN(hmPbrSampleAtlas(atlas, rect, param, wpos.xz * scale), str);
    acc += vec3(ty.x + geoN.x, abs(ty.z) * sy, ty.y + geoN.z) * blendW.y;
  }
  if (blendW.z > 0.01) {
    vec3 tz = hmPbrDecodeN(hmPbrSampleAtlas(atlas, rect, param, wpos.xy * scale), str);
    float sz = geoN.z >= 0.0 ? 1.0 : -1.0;
    acc += vec3(tz.x + geoN.x, tz.y + geoN.y, abs(tz.z) * sz) * blendW.z;
  }
  float accLen = length(acc);
  return accLen > 1e-6 ? acc / accLen : geoN;
}
vec2 hmPbrAdaptiveOR(sampler2D atlas, vec4 rect, vec4 param, vec3 wpos, vec3 geoN, vec3 blendW, float scale) {
  if (abs(geoN.y) > 0.85) {
    return hmPbrSampleAtlas(atlas, rect, param, wpos.xz * scale).rg;
  }
  vec2 acc = vec2(0.0);
  float wSum = 0.0;
  if (blendW.x > 0.01) { acc += hmPbrSampleAtlas(atlas, rect, param, wpos.zy * scale).rg * blendW.x; wSum += blendW.x; }
  if (blendW.y > 0.01) { acc += hmPbrSampleAtlas(atlas, rect, param, wpos.xz * scale).rg * blendW.y; wSum += blendW.y; }
  if (blendW.z > 0.01) { acc += hmPbrSampleAtlas(atlas, rect, param, wpos.xy * scale).rg * blendW.z; wSum += blendW.z; }
  return acc / max(wSum, 1e-4);
}
#endif
void main() {
  float geoNLen = length(vNormal);
  vec3 geoN = geoNLen > 1e-6 ? vNormal / geoNLen : vec3(0.0, 1.0, 0.0);
  vec3 n_dir = geoN;
  float texNLen = length(vTexNormal);
  vec3 texN = texNLen > 1e-6 ? vTexNormal / texNLen : vec3(0.0, 1.0, 0.0);
  vec3 blendW = pow(abs(texN), vec3(triplanarSharpness));
  blendW /= max(blendW.x + blendW.y + blendW.z, 1e-5);
  // 每米重复次数；Author 可改成独立分层尺度或其他投影。
  float uvS = uvScale;
#ifdef HM_BLEND_MAP_BASE
  vec3 colBase = hasMapBase ? triplanar(mapBase, vTexPos, blendW, uvS) : vec3(0.5);
#else
  vec3 colBase = vec3(0.5);
#endif
  vec3 albedo = colBase;
#ifdef HM_BLEND_PBR
  float hmPbrWBase = 1.0;
  float hmPbrWBlend = 0.0;
  float hmPbrWElev = 0.0;
  float hmPbrWCliff = 0.0;
#endif
#ifdef HM_BLEND_MAP_BLEND
  if (hasMapBlend) {
    float n = fbmTriplanar(vTexPos, blendW, noiseScale * 0.05);
    float blend = clamp((n - 0.5) * noiseContrast + 0.5 + noiseOffset, 0.0, 1.0);
    vec3 colBlend = triplanar(mapBlend, vTexPos, blendW, uvS);
    albedo = mix(colBase, colBlend, blend);
#ifdef HM_BLEND_PBR
    hmPbrWBase *= (1.0 - blend);
    hmPbrWBlend = blend;
#endif
  }
#endif
  float noiseDist = 0.0;
  if ((enableElevationBlend && hasMapElevation) || (enableCliffBlend && hasMapCliff)) {
    noiseDist = fbmTriplanar(vTexPos, blendW, distortionScale * 0.05) - 0.5;
  }
#ifdef HM_BLEND_MAP_ELEVATION
  if (enableElevationBlend && hasMapElevation) {
    float height = vWorldPos.y + noiseDist * elevationNoiseStrength;
    float elevMix = 1.0 - smoothstep(elevationMin, elevationMin + elevationBlendSmooth, height);
    vec3 colElev = triplanar(mapElevation, vTexPos, blendW, uvS);
    albedo = mix(albedo, colElev, elevMix);
#ifdef HM_BLEND_PBR
    float hmPbrElevKeep = 1.0 - elevMix;
    hmPbrWBase *= hmPbrElevKeep;
    hmPbrWBlend *= hmPbrElevKeep;
    hmPbrWElev = elevMix;
#endif
  }
#endif
#ifdef HM_BLEND_MAP_CLIFF
  if (enableCliffBlend && hasMapCliff) {
    vec3 up = vec3(0.0, 1.0, 0.0);
    float slopeDot = dot(geoN, up);
    float slopeAngle = acos(clamp(slopeDot, 0.0, 1.0));
    slopeAngle += noiseDist * cliffNoiseStrength;
    float cFactor = smoothstep(cliffAngleMin, cliffAngleMin + cliffBlendSmooth, slopeAngle);
    vec3 colCliff = triplanar(mapCliff, vTexPos, blendW, uvS);
    albedo = mix(albedo, colCliff, cFactor);
#ifdef HM_BLEND_PBR
    float hmPbrCliffKeep = 1.0 - cFactor;
    hmPbrWBase *= hmPbrCliffKeep;
    hmPbrWBlend *= hmPbrCliffKeep;
    hmPbrWElev *= hmPbrCliffKeep;
    hmPbrWCliff = cFactor;
#endif
  }
#endif
  mat3 v2w = transpose(mat3(viewMatrix));
  float hmB_lum = dot(albedo, vec3(0.299, 0.587, 0.114));
  float hmB_camDist = length(cameraPosition - vWorldPos);
  float hmB_bumpFade = 1.0 - smoothstep(16.0, 56.0, hmB_camDist);
  if (hasMapBase && hmB_bumpFade > 0.001) {
    vec3 hmB_dPosX = dFdx(vWorldPos);
    vec3 hmB_dPosY = dFdy(vWorldPos);
    float hmB_dLumX = dFdx(hmB_lum);
    float hmB_dLumY = dFdy(hmB_lum);
    vec3 hmB_r1 = cross(hmB_dPosY, geoN);
    vec3 hmB_r2 = cross(geoN, hmB_dPosX);
    float hmB_det = dot(hmB_dPosX, hmB_r1);
    if (abs(hmB_det) > 1e-7) {
      vec3 hmB_grad = sign(hmB_det) * (hmB_dLumX * hmB_r1 + hmB_dLumY * hmB_r2);
      vec3 hmB_delta = hmB_grad * min(0.75 * hmB_bumpFade / max(abs(hmB_det), 1e-4), 4.0);
      float hmB_dLen = length(hmB_delta);
      if (hmB_dLen > 0.34) hmB_delta *= 0.34 / hmB_dLen;
      n_dir = normalize(geoN - hmB_delta);
    }
  }
#ifdef HM_BLEND_PBR
  float hmPbrDistFade = 1.0 - smoothstep(45.0, 155.0, hmB_camDist);
  vec3 hmPbrWorldN = geoN;
  vec2 hmPbrOR = vec2(1.0, clamp(surfaceRoughness, 0.14, 0.95));
  float hmPbrCoverage = 0.0;
  if (hmPbrReady > 0.5 && hmPbrDistFade > 0.005) {
    vec3 hmPbrAccN = vec3(0.0);
    vec2 hmPbrAccOR = vec2(0.0);
    float hmPbrAccW = 0.0;
    if (hmPbrBaseParam.w > 0.5 && hmPbrWBase > 0.02) {
      hmPbrAccN += hmPbrAdaptiveN(hmPbrNormalAtlas, hmPbrBaseRect, hmPbrBaseParam, vTexPos, geoN, blendW, uvS, hmPbrNormalScale) * hmPbrWBase;
      hmPbrAccOR += hmPbrAdaptiveOR(hmPbrOrmAtlas, hmPbrBaseRect, hmPbrBaseParam, vTexPos, geoN, blendW, uvS) * hmPbrWBase;
      hmPbrAccW += hmPbrWBase;
    }
    if (hmPbrBlendParam.w > 0.5 && hmPbrWBlend > 0.02) {
      hmPbrAccN += hmPbrAdaptiveN(hmPbrNormalAtlas, hmPbrBlendRect, hmPbrBlendParam, vTexPos, geoN, blendW, uvS, hmPbrNormalScale) * hmPbrWBlend;
      hmPbrAccOR += hmPbrAdaptiveOR(hmPbrOrmAtlas, hmPbrBlendRect, hmPbrBlendParam, vTexPos, geoN, blendW, uvS) * hmPbrWBlend;
      hmPbrAccW += hmPbrWBlend;
    }
    if (hmPbrElevParam.w > 0.5 && hmPbrWElev > 0.02) {
      hmPbrAccN += hmPbrAdaptiveN(hmPbrNormalAtlas, hmPbrElevRect, hmPbrElevParam, vTexPos, geoN, blendW, uvS, hmPbrNormalScale) * hmPbrWElev;
      hmPbrAccOR += hmPbrAdaptiveOR(hmPbrOrmAtlas, hmPbrElevRect, hmPbrElevParam, vTexPos, geoN, blendW, uvS) * hmPbrWElev;
      hmPbrAccW += hmPbrWElev;
    }
    if (hmPbrCliffParam.w > 0.5 && hmPbrWCliff > 0.02) {
      hmPbrAccN += hmPbrAdaptiveN(hmPbrNormalAtlas, hmPbrCliffRect, hmPbrCliffParam, vTexPos, geoN, blendW, uvS, hmPbrNormalScale) * hmPbrWCliff;
      hmPbrAccOR += hmPbrAdaptiveOR(hmPbrOrmAtlas, hmPbrCliffRect, hmPbrCliffParam, vTexPos, geoN, blendW, uvS) * hmPbrWCliff;
      hmPbrAccW += hmPbrWCliff;
    }
    if (hmPbrAccW > 0.01) {
      hmPbrWorldN = normalize(hmPbrAccN / hmPbrAccW);
      hmPbrOR = hmPbrAccOR / hmPbrAccW;
      hmPbrCoverage = clamp(hmPbrAccW, 0.0, 1.0);
      vec3 hmPbrN = normalize(mix(geoN, hmPbrWorldN, hmPbrDistFade * hmPbrCoverage));
      n_dir = normalize(mix(n_dir, hmPbrN, hmPbrCoverage));
    }
  }
  float hmPbrAo = mix(1.0, clamp(hmPbrOR.x, 0.30, 1.0), clamp(hmPbrAoStrength, 0.0, 1.5) * hmPbrDistFade * hmPbrCoverage);
#endif
  // 逐灯阴影：hmDirSh / hmSpotSh / hmPointSh，见 PER_LIGHT_SHADOWS_GLSL。

  #if NUM_SPOT_LIGHTS > 0
  float hmSpotSh[ NUM_SPOT_LIGHTS ];
  #pragma unroll_loop_start
  for ( int i = 0; i < NUM_SPOT_LIGHTS; i ++ ) {
    hmSpotSh[ i ] = 1.0;
    #if defined( USE_SHADOWMAP ) && ( UNROLLED_LOOP_INDEX < NUM_SPOT_LIGHT_SHADOWS )
    hmSpotSh[ i ] = getShadow( spotShadowMap[ i ], spotLightShadows[ i ].shadowMapSize, spotLightShadows[ i ].shadowIntensity, spotLightShadows[ i ].shadowBias, spotLightShadows[ i ].shadowRadius, vSpotLightCoord[ i ] );
    #endif
  }
  #pragma unroll_loop_end
  #endif
  float hmMainSh = 1.0;
  #if defined( USE_SHADOWMAP ) && NUM_DIR_LIGHT_SHADOWS > 0
  hmMainSh = getShadow( directionalShadowMap[ 0 ], directionalLightShadows[ 0 ].shadowMapSize, directionalLightShadows[ 0 ].shadowIntensity, directionalLightShadows[ 0 ].shadowBias, directionalLightShadows[ 0 ].shadowRadius, vDirectionalShadowCoord[ 0 ] );
  #elif defined( USE_SHADOWMAP ) && NUM_SPOT_LIGHT_SHADOWS > 0
  hmMainSh = hmSpotSh[ 0 ];
  #endif
  // 主光阴影的旧名字：风格模板（hmShade）、植被叶面高光、以及 Author 改过的旧 shader 都按这个名字取主光阴影。
  // 声明行保持原样：渲染工匠的补丁按这行文本定位插入点。
  float shadow = 1.0;
  shadow = hmMainSh;
  #if NUM_DIR_LIGHTS > 0
  float hmDirSh[ NUM_DIR_LIGHTS ];
  #pragma unroll_loop_start
  for ( int i = 0; i < NUM_DIR_LIGHTS; i ++ ) {
    hmDirSh[ i ] = hmMainSh;
    #if defined( USE_SHADOWMAP ) && ( UNROLLED_LOOP_INDEX < NUM_DIR_LIGHT_SHADOWS )
    hmDirSh[ i ] = getShadow( directionalShadowMap[ i ], directionalLightShadows[ i ].shadowMapSize, directionalLightShadows[ i ].shadowIntensity, directionalLightShadows[ i ].shadowBias, directionalLightShadows[ i ].shadowRadius, vDirectionalShadowCoord[ i ] );
    #endif
  }
  #pragma unroll_loop_end
  #endif
  #if NUM_POINT_LIGHTS > 0
  float hmPointSh[ NUM_POINT_LIGHTS ];
  #pragma unroll_loop_start
  for ( int i = 0; i < NUM_POINT_LIGHTS; i ++ ) {
    hmPointSh[ i ] = 1.0;
    #if defined( USE_SHADOWMAP ) && ( UNROLLED_LOOP_INDEX < NUM_POINT_LIGHT_SHADOWS )
    hmPointSh[ i ] = getPointShadow( pointShadowMap[ i ], pointLightShadows[ i ].shadowMapSize, pointLightShadows[ i ].shadowIntensity, pointLightShadows[ i ].shadowBias, pointLightShadows[ i ].shadowRadius, vPointShadowCoord[ i ], pointLightShadows[ i ].shadowCameraNear, pointLightShadows[ i ].shadowCameraFar );
    #endif
  }
  #pragma unroll_loop_end
  #endif
  vec3 hmB_toCam = cameraPosition - vWorldPos;
  float hmB_toCamLen = length(hmB_toCam);
  vec3 viewDir = hmB_toCamLen > 1e-6 ? hmB_toCam / hmB_toCamLen : vec3(0.0, 0.0, 1.0);
  float NdotV = max(dot(n_dir, viewDir), 1e-4);
  float hmB_baseRough = clamp(surfaceRoughness, 0.14, 0.95);
  float hmB_roughness = clamp(hmB_baseRough - 0.08 + (0.45 - hmB_lum) * 0.34, 0.16, 0.96);
  vec3 hmB_dndu = dFdx(geoN); vec3 hmB_dndv = dFdy(geoN);
  hmB_roughness = sqrt(clamp(hmB_roughness * hmB_roughness + min(0.14 * (dot(hmB_dndu, hmB_dndu) + dot(hmB_dndv, hmB_dndv)), 0.012), 0.004, 1.0));
  float hmB_ggxA = max(hmB_roughness * hmB_roughness, 0.004);
  float hmB_glintA = max(0.032, hmB_ggxA * 0.22);
  float hmB_glintWeight = smoothstep(0.88, 0.32, hmB_roughness) * 0.32;
  float hmB_specWeight = clamp(specStrength > 0.0 ? mix(0.65, 1.45, clamp(specStrength, 0.0, 1.0)) : 0.0, 0.0, 1.6);
  vec3 hmB_f0 = vec3(0.04 * hmB_specWeight);
#ifdef HM_BLEND_PBR
  if (hmPbrCoverage > 0.001 && hmPbrDistFade > 0.005) {
    float hmPbrR = clamp(mix(hmB_roughness, clamp(hmPbrOR.y, 0.14, 0.98), clamp(hmPbrRoughStrength, 0.0, 1.5) * hmPbrCoverage * hmPbrDistFade), 0.14, 0.98);
    hmB_roughness = sqrt(clamp(hmPbrR * hmPbrR + min(0.14 * (dot(hmB_dndu, hmB_dndu) + dot(hmB_dndv, hmB_dndv)), 0.012), 0.004, 1.0));
    hmB_ggxA = max(hmB_roughness * hmB_roughness, 0.004);
    hmB_glintA = max(0.032, hmB_ggxA * 0.22);
    hmB_glintWeight = smoothstep(0.62, 0.20, hmB_roughness) * 0.20;
    if (specStrength > 0.0) {
      hmB_specWeight = mix(hmB_specWeight, max(hmB_specWeight, 0.48), hmPbrCoverage * hmPbrDistFade);
      hmB_f0 = vec3(0.04 * hmB_specWeight);
    }
  }
#endif
  vec3 ambient = ambientLightColor / PI;
  #if NUM_HEMI_LIGHTS > 0
  for (int i = 0; i < NUM_HEMI_LIGHTS; i++) {
    vec3 hDir = v2w * hemisphereLights[i].direction;
    float hMix = 0.5 + 0.5 * dot(n_dir, hDir);
    ambient += mix(hemisphereLights[i].groundColor, hemisphereLights[i].skyColor, hMix) / PI;
  }
  #endif
  vec3 direct = vec3(0.0);
  vec3 specTotal = vec3(0.0);
  #if NUM_DIR_LIGHTS > 0
  for (int i = 0; i < NUM_DIR_LIGHTS; i++) {
    vec3 l = v2w * directionalLights[i].direction;
    float NdotL = dot(n_dir, l);
    if (NdotL <= 0.0) continue;
    vec3 rad = directionalLights[i].color * NdotL * hmDirSh[i];
    vec3 hVec = l + viewDir;
    float hLen = length(hVec);
    vec3 h = hLen > 1e-5 ? hVec / hLen : n_dir;
    float NdotH = max(dot(n_dir, h), 0.0);
    vec3 Fd = F_Schlick(hmB_f0, max(dot(viewDir, h), 0.0));
    direct += (vec3(1.0) - Fd) * (rad / PI);
    specTotal += (D_GGX(NdotH, hmB_ggxA) * V_SmithGGX(NdotL, NdotV, hmB_ggxA) + hmB_glintWeight * D_GGX(NdotH, hmB_glintA) * V_SmithGGX(NdotL, NdotV, hmB_glintA)) * Fd * rad;
  }
  #endif
  #if NUM_POINT_LIGHTS > 0
  for (int i = 0; i < NUM_POINT_LIGHTS; i++) {
    vec3 pWorldPos = v2w * pointLights[i].position + cameraPosition;
    vec3 pDir = pWorldPos - vWorldPos;
    float pDist = length(pDir);
    if (pointLights[i].distance > 0.0 && pDist >= pointLights[i].distance) continue;
    pDir /= max(pDist, 1e-5);
    float pNdotL = dot(n_dir, pDir);
    if (pNdotL <= 0.0) continue;
    float pAtt = 1.0 / max(pow(pDist, pointLights[i].decay), 0.01);
    if (pointLights[i].distance > 0.0) { float pw = clamp(1.0 - pow(pDist / pointLights[i].distance, 4.0), 0.0, 1.0); pAtt *= pw * pw; }
    vec3 pRad = pointLights[i].color * pNdotL * pAtt * hmPointSh[i];
    vec3 pHVec = pDir + viewDir;
    float pHLen = length(pHVec);
    vec3 pH = pHLen > 1e-5 ? pHVec / pHLen : n_dir;
    float pNdotH = max(dot(n_dir, pH), 0.0);
    vec3 pFd = F_Schlick(hmB_f0, max(dot(viewDir, pH), 0.0));
    direct += (vec3(1.0) - pFd) * (pRad / PI);
    specTotal += (D_GGX(pNdotH, hmB_ggxA) * V_SmithGGX(pNdotL, NdotV, hmB_ggxA) + hmB_glintWeight * D_GGX(pNdotH, hmB_glintA) * V_SmithGGX(pNdotL, NdotV, hmB_glintA)) * pFd * pRad;
  }
  #endif
  #if NUM_SPOT_LIGHTS > 0
  for (int i = 0; i < NUM_SPOT_LIGHTS; i++) {
    vec3 sWorldPos = v2w * spotLights[i].position + cameraPosition;
    vec3 sWorldDir = v2w * spotLights[i].direction;
    vec3 sToFrag = sWorldPos - vWorldPos;
    float sDist = length(sToFrag);
    if (spotLights[i].distance > 0.0 && sDist >= spotLights[i].distance) continue;
    vec3 sDir = sToFrag / max(sDist, 1e-5);
    float angleCos = dot(sDir, sWorldDir);
    float spotEffect = smoothstep(spotLights[i].coneCos, spotLights[i].penumbraCos, angleCos);
    if (spotEffect <= 0.0) continue;
    float sNdotL = dot(n_dir, sDir);
    if (sNdotL <= 0.0) continue;
    float sAtt = 1.0 / max(pow(sDist, spotLights[i].decay), 0.01);
    if (spotLights[i].distance > 0.0) { float sw = clamp(1.0 - pow(sDist / spotLights[i].distance, 4.0), 0.0, 1.0); sAtt *= sw * sw; }
    float sSh = hmSpotSh[i];
    vec3 sRad = spotLights[i].color * sNdotL * sAtt * spotEffect * sSh;
    vec3 sHVec = sDir + viewDir;
    float sHLen = length(sHVec);
    vec3 sH = sHLen > 1e-5 ? sHVec / sHLen : n_dir;
    float sNdotH = max(dot(n_dir, sH), 0.0);
    vec3 sFd = F_Schlick(hmB_f0, max(dot(viewDir, sH), 0.0));
    direct += (vec3(1.0) - sFd) * (sRad / PI);
    specTotal += (D_GGX(sNdotH, hmB_ggxA) * V_SmithGGX(sNdotL, NdotV, hmB_ggxA) + hmB_glintWeight * D_GGX(sNdotH, hmB_glintA) * V_SmithGGX(sNdotL, NdotV, hmB_glintA)) * sFd * sRad;
  }
  #endif
  vec3 hmB_envSpec = vec3(0.0);
  #if defined(HM_BLEND_PMREM) && defined(ENVMAP_TYPE_CUBE_UV)
  if (hmHasPmrem && hmB_specWeight > 0.0) {
    vec3 hmB_reflDir = reflect(-viewDir, n_dir);
    vec3 hmB_prefiltered = textureCubeUV(hmPmremMap, hmB_reflDir, hmB_roughness).rgb;
    vec2 hmB_dfg = hmEnvBRDFApprox(hmB_roughness, NdotV);
    vec3 hmB_kS = hmB_f0 * hmB_dfg.x + min(hmB_f0.r * 25.0, 1.0) * hmB_dfg.y;
    float hmB_roughFade = mix(1.0, 0.08, hmB_roughness * hmB_roughness);
    float hmB_shMod = mix(0.28, 1.0, hmMainSh);
    hmB_envSpec = hmB_prefiltered * hmB_kS * hmEnvIntensity * hmB_shMod * hmB_roughFade * 0.55;
  }
  #endif
  specTotal += hmB_envSpec;
#ifdef HM_BLEND_PBR
  ambient *= hmPbrAo;
  direct *= mix(1.0, hmPbrAo, 0.42);
  specTotal *= mix(1.0, hmPbrAo, 0.55);
#endif
  vec3 hmWorkshopDiffuse = albedo * (ambient * vec3(1.12, .98, .91) + direct);
  vec3 hmWorkshopSpec = specTotal * .58;
  float hmWorkshopShoulder = dot(hmWorkshopSpec, vec3(.2126, .7152, .0722));
  vec3 color = hmWorkshopDiffuse + hmWorkshopSpec / (1.0 + .21 * max(hmWorkshopShoulder - .22, 0.0));
  // HM_MATERIAL_EMISSIVE
  color = vec3(color.r >= 0.0 ? min(color.r, 64.0) : 0.0, color.g >= 0.0 ? min(color.g, 64.0) : 0.0, color.b >= 0.0 ? min(color.b, 64.0) : 0.0);
  gl_FragColor = vec4(color, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  // HM_ATMOSPHERE_FOG_BEGIN
  #ifdef USE_FOG
  float fogDepth = length(vWorldPos - cameraPosition);
  #ifdef FOG_EXP2
  float distFog = 1.0 - exp(-fogDensity * fogDensity * fogDepth * fogDepth);
  #else
  float distFog = smoothstep(fogNear, fogFar, fogDepth);
  #endif
  float heightAtt = 1.0 - smoothstep(0.0, fogHeightMax, max(vWorldPos.y, 0.0));
  gl_FragColor.rgb = mix(gl_FragColor.rgb, fogColor, distFog * heightAtt);
  #endif
  // HM_ATMOSPHERE_FOG_END
}`;
