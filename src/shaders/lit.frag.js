export default `
#include <common>
#include <packing>
#include <fog_pars_fragment>
#include <color_pars_fragment>
#include <lights_pars_begin>
#include <cube_uv_reflection_fragment>
uniform float fogHeightMax;
#include <shadowmap_pars_fragment>
#include <shadowmask_pars_fragment>
uniform sampler2D map;
uniform bool hasMap;
uniform sampler2D normalMap;
uniform bool hasNormalMap;
uniform float normalScale;
uniform sampler2D ormMap;
uniform bool hasOrm;
uniform float matMetalness;
uniform float matRoughness;
uniform samplerCube hmEnvMap;
uniform bool hmHasEnvMap;
uniform sampler2D hmPmremMap;
uniform bool hmHasPmrem;
uniform float hmEnvIntensity;
uniform mat3 normalMapTransform;
uniform mat3 ormMapTransform;
uniform vec3 baseColor;
varying vec3 vNormal;
varying vec3 vWorldPos;
varying vec2 vUv;
varying vec2 vRawUv;
vec3 perturbNormal(vec3 N, vec3 V, vec2 uv) {
  vec3 dp1 = dFdx(V); vec3 dp2 = dFdy(V);
  vec2 duv1 = dFdx(uv); vec2 duv2 = dFdy(uv);
  vec3 dp2perp = cross(dp2, N); vec3 dp1perp = cross(N, dp1);
  vec3 T = dp2perp * duv1.x + dp1perp * duv2.x;
  vec3 B = dp2perp * duv1.y + dp1perp * duv2.y;
  float maxLenSq = max(dot(T, T), dot(B, B));
  if (maxLenSq <= 1e-12) return N;
  float invmax = inversesqrt(maxLenSq);
  mat3 TBN = mat3(T * invmax, B * invmax, N);
  vec3 mapN = texture2D(normalMap, uv).xyz * 2.0 - 1.0;
  mapN.xy *= normalScale;
  vec3 perturbed = TBN * mapN;
  float pLen = length(perturbed);
  return pLen > 1e-6 ? perturbed / pLen : N;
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
float hmSpecularAA(vec3 geoN, float roughness) {
  vec3 du = dFdx(geoN);
  vec3 dv = dFdy(geoN);
  float variance = 0.14 * (dot(du, du) + dot(dv, dv));
  float kernel = min(variance, 0.012);
  return sqrt(clamp(roughness * roughness + kernel, 0.002, 1.0));
}
// Stable extension points: preserve these when editing lighting or emissive response.
// HM_FOLIAGE_DECLARATIONS
#ifndef HM_FOLIAGE_TEXEL
#define HM_FOLIAGE_TEXEL(value) (value)
#endif
void main() {
  // HM_FOLIAGE_ALPHA
  vec3 albedo = baseColor * (hasMap ? HM_FOLIAGE_TEXEL(texture2D(map, vUv).rgb) : vec3(1.0));
  #if defined( USE_COLOR ) || defined( USE_COLOR_ALPHA )
    albedo *= vColor.rgb;
  #endif
  float geoNLen = length(vNormal);
  vec3 geoN = geoNLen > 1e-6 ? vNormal / geoNLen : vec3(0.0, 1.0, 0.0);
  vec3 n = geoN;
  vec3 viewVec = vWorldPos - cameraPosition;
  if (hasNormalMap) { n = perturbNormal(n, viewVec, (normalMapTransform * vec3(vRawUv, 1.0)).xy); }
  // 双面材质的背面也要按朝向受光，避免显现后仍然发黑。
  if (!gl_FrontFacing) { n = -n; }
  float roughness = matRoughness;
  float metalness = matMetalness;
  float bakedAo = 1.0;
  if (hasOrm) {
    vec3 orm = texture2D(ormMap, (ormMapTransform * vec3(vRawUv, 1.0)).xy).rgb;
    roughness *= orm.g;
    metalness *= orm.b;
    if (orm.r > 0.02) bakedAo = mix(1.0, orm.r, 0.85);
  }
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
  roughness = hmSpecularAA(geoN, clamp(roughness, 0.04, 1.0));
  metalness = clamp(metalness, 0.0, 1.0);
  vec3 toCam = cameraPosition - vWorldPos;
  float toCamLen = length(toCam);
  vec3 viewDir = toCamLen > 1e-6 ? toCam / toCamLen : vec3(0.0, 0.0, 1.0);
  float ggxA = max(roughness * roughness, 0.002);
  vec3 metalF0 = mix(albedo, max(albedo, vec3(0.055)), 0.35);
  vec3 f0 = mix(vec3(0.04), metalF0, metalness);
  float hmMetalMask = smoothstep(0.18, 0.70, metalness);
  float glintRough = mix(0.068, 0.145, clamp(roughness, 0.0, 1.0));
  float glintA = max(glintRough * glintRough, 0.002);
  float glintMask = clamp(hmMetalMask * smoothstep(0.88, 0.26, roughness) + (1.0 - hmMetalMask) * smoothstep(0.35, 0.10, roughness) * 0.22, 0.0, 1.0) * mix(0.32, 1.0, bakedAo);
  vec3 glintF0 = mix(vec3(0.04), metalF0 * 1.45 + vec3(0.025), hmMetalMask);
  float NdotV = max(dot(n, viewDir), 1e-4);
  vec2 dfg = hmEnvBRDFApprox(roughness, NdotV);
  vec3 multiScatterComp = 1.0 + f0 * (1.0 / max(dfg.x + dfg.y, 1e-4) - 1.0);
  mat3 v2w = transpose(mat3(viewMatrix));
  vec3 ambient = ambientLightColor / PI;
  vec3 reflDir = reflect(-viewDir, n);
  vec3 envRefl = ambientLightColor / PI;
  #if NUM_HEMI_LIGHTS > 0
  for (int i = 0; i < NUM_HEMI_LIGHTS; i++) {
    vec3 hDir = v2w * hemisphereLights[i].direction;
    float hMix = 0.5 + 0.5 * dot(n, hDir);
    ambient += mix(hemisphereLights[i].groundColor, hemisphereLights[i].skyColor, hMix) / PI;
    float rMix = 0.5 + 0.5 * dot(mix(reflDir, n, roughness), hDir);
    envRefl += mix(hemisphereLights[i].groundColor, hemisphereLights[i].skyColor, rMix) / PI;
  }
  #endif
  vec3 direct = vec3(0.0);
  vec3 specTotal = vec3(0.0);
  #if NUM_DIR_LIGHTS > 0
  for (int i = 0; i < NUM_DIR_LIGHTS; i++) {
    vec3 l = v2w * directionalLights[i].direction;
    float NdotL = dot(n, l);
    if (NdotL <= 0.0) continue;
    vec3 rad = directionalLights[i].color * NdotL * hmDirSh[i];
    vec3 hVec = l + viewDir;
    float hLen = length(hVec);
    vec3 h = hLen > 1e-5 ? hVec / hLen : n;
    float NdotH = max(dot(n, h), 0.0);
    float VdotH = max(dot(viewDir, h), 0.0);
    vec3 Fd = F_Schlick(f0, VdotH);
    direct += (vec3(1.0) - Fd) * (rad / PI);
    vec3 lobe = D_GGX(NdotH, ggxA) * V_SmithGGX(NdotL, NdotV, ggxA) * Fd * multiScatterComp;
    if (glintMask > 0.005) {
      vec3 Fg = F_Schlick(glintF0, VdotH);
      lobe += glintMask * 0.92 * D_GGX(NdotH, glintA) * V_SmithGGX(NdotL, NdotV, glintA) * Fg;
    }
    specTotal += lobe * rad;
  }
  #endif
  #if NUM_POINT_LIGHTS > 0
  for (int i = 0; i < NUM_POINT_LIGHTS; i++) {
    vec3 pWorldPos = v2w * pointLights[i].position + cameraPosition;
    vec3 pDir = pWorldPos - vWorldPos;
    float pDist = length(pDir);
    if (pointLights[i].distance > 0.0 && pDist >= pointLights[i].distance) continue;
    pDir /= max(pDist, 1e-5);
    float pNdotL = dot(n, pDir);
    if (pNdotL <= 0.0) continue;
    float pAtt = 1.0 / max(pow(pDist, pointLights[i].decay), 0.01);
    if (pointLights[i].distance > 0.0) { float pw = clamp(1.0 - pow(pDist / pointLights[i].distance, 4.0), 0.0, 1.0); pAtt *= pw * pw; }
    vec3 pRad = pointLights[i].color * pNdotL * pAtt * hmPointSh[i];
    vec3 pHVec = pDir + viewDir;
    float pHLen = length(pHVec);
    vec3 pH = pHLen > 1e-5 ? pHVec / pHLen : n;
    float pNdotH = max(dot(n, pH), 0.0);
    float pVdotH = max(dot(viewDir, pH), 0.0);
    vec3 pFd = F_Schlick(f0, pVdotH);
    direct += (vec3(1.0) - pFd) * (pRad / PI);
    vec3 pLobe = D_GGX(pNdotH, ggxA) * V_SmithGGX(pNdotL, NdotV, ggxA) * pFd * multiScatterComp;
    if (glintMask > 0.005) pLobe += glintMask * 1.15 * D_GGX(pNdotH, glintA) * V_SmithGGX(pNdotL, NdotV, glintA) * F_Schlick(glintF0, pVdotH);
    specTotal += pLobe * pRad;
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
    float sNdotL = dot(n, sDir);
    if (sNdotL <= 0.0) continue;
    float sAtt = 1.0 / max(pow(sDist, spotLights[i].decay), 0.01);
    if (spotLights[i].distance > 0.0) { float sw = clamp(1.0 - pow(sDist / spotLights[i].distance, 4.0), 0.0, 1.0); sAtt *= sw * sw; }
    float sSh = hmSpotSh[i];
    vec3 sRad = spotLights[i].color * sNdotL * sAtt * spotEffect * sSh;
    vec3 sHVec = sDir + viewDir;
    float sHLen = length(sHVec);
    vec3 sH = sHLen > 1e-5 ? sHVec / sHLen : n;
    float sNdotH = max(dot(n, sH), 0.0);
    float sVdotH = max(dot(viewDir, sH), 0.0);
    vec3 sFd = F_Schlick(f0, sVdotH);
    direct += (vec3(1.0) - sFd) * (sRad / PI);
    vec3 sLobe = D_GGX(sNdotH, ggxA) * V_SmithGGX(sNdotL, NdotV, ggxA) * sFd * multiScatterComp;
    if (glintMask > 0.005) sLobe += glintMask * 1.28 * D_GGX(sNdotH, glintA) * V_SmithGGX(sNdotL, NdotV, glintA) * F_Schlick(glintF0, sVdotH);
    specTotal += sLobe * sRad;
  }
  #endif
  vec3 diffuseAmb = albedo * (1.0 - metalness) * bakedAo;
  vec3 diffuseDir = albedo * (1.0 - metalness);
  vec3 envSpec = vec3(0.0);
  #ifdef ENVMAP_TYPE_CUBE_UV
  if (hmHasPmrem) {
    vec3 prefiltered = textureCubeUV(hmPmremMap, reflDir, roughness).rgb;
    vec3 fssEss = f0 * dfg.x + dfg.y;
    float ess = dfg.x + dfg.y;
    float ems = 1.0 - ess;
    vec3 fAvg = f0 + (1.0 - f0) / 21.0;
    vec3 fms = fssEss * fAvg / max(1.0 - (1.0 - ess) * fAvg, 1e-4);
    vec3 kS = fssEss + fms * ems;
    vec3 hGeoN = dot(geoN, n) < 0.0 ? -geoN : geoN;
    float horiz = clamp(1.0 + dot(reflDir, hGeoN), 0.0, 1.0);
    float specOcc = horiz * horiz;
    float dielectricRoughFade = mix(1.0, 0.12, smoothstep(0.28, 0.78, roughness));
    float roughEnvFade = mix(dielectricRoughFade * 0.34, mix(1.0, 0.55, roughness * roughness), hmMetalMask);
    float envShadowCoupling = mix(mix(0.42, 1.0, hmMainSh), 1.0, hmMetalMask);
    envSpec = prefiltered * kS * hmEnvIntensity * specOcc * bakedAo * roughEnvFade * envShadowCoupling;
    if (glintMask > 0.01 && hmMetalMask > 0.01) {
      vec3 glintEnv = textureCubeUV(hmPmremMap, reflDir, max(glintRough, 0.28)).rgb;
      vec3 glintEnvF = F_Schlick(metalF0, NdotV);
      envSpec += glintEnv * glintEnvF * glintMask * hmMetalMask * smoothstep(0.18, 0.55, roughness) * 0.22 * hmEnvIntensity * specOcc;
    }
  } else
  #endif
  {
    float fresnel = pow(1.0 - NdotV, 5.0);
    envSpec = envRefl * albedo * metalness * mix(1.0, 0.25, roughness) * (0.85 + 0.3 * fresnel) * PI;
    if (hmHasEnvMap) {
      vec3 reflected = textureCube(hmEnvMap, reflDir, clamp(roughness, 0.0, 1.0) * 6.0).rgb;
      vec3 envF = F_Schlick(f0, NdotV);
      envSpec = reflected * envF * mix(1.0, 0.18, roughness);
    }
  }
  vec3 hmWorkshopDiffuse = diffuseAmb * ambient * vec3(1.12, .98, .91) + diffuseDir * direct;
  vec3 hmWorkshopSpec = (specTotal + envSpec * mix(.62, .92, hmMetalMask)) * mix(.58, .98, hmMetalMask);
  float hmWorkshopShoulder = dot(hmWorkshopSpec, vec3(.2126, .7152, .0722));
  vec3 color = hmWorkshopDiffuse + hmWorkshopSpec / (1.0 + .21 * max(hmWorkshopShoulder - .22, 0.0));
  float rim = pow(1.0 - NdotV, 3.2);
  float rimDrive = length(direct);
  rimDrive = rimDrive / (1.0 + rimDrive);
  color += rim * 0.34 * rimDrive * smoothstep(0.95, 0.22, roughness) * mix(color, color * 1.2 + albedo * 0.22, metalness);
  // HM_FOLIAGE_COLOR
  // HM_MATERIAL_EMISSIVE
  color = vec3(color.r >= 0.0 ? min(color.r, 64.0) : 0.0, color.g >= 0.0 ? min(color.g, 64.0) : 0.0, color.b >= 0.0 ? min(color.b, 64.0) : 0.0);
  gl_FragColor = vec4(color, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  // HM_ATMOSPHERE_FOG_BEGIN
  #ifdef USE_FOG
  // Three.js r170 的 fog:true 会按当前渲染目标更新 fogColor 的色彩空间；
  // 此处已完成 colorspace_fragment，直接混合，不再对 fogColor 调 linearToOutputTexel / sRGB 编码。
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
