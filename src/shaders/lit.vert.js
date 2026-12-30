export default `
#include <common>
#include <fog_pars_vertex>
#include <shadowmap_pars_vertex>
#include <color_pars_vertex>
varying vec3 vNormal;
varying vec3 vWorldPos;
varying vec3 vTexPos;      // 纹理映射用：局部坐标×物体缩放
varying vec3 vTexNormal;   // 纹理映射用：局部法线
varying vec2 vUv;
varying vec2 vRawUv;
uniform mat3 mapTransform;
// HM_FOLIAGE_VERTEX_DECLARATIONS
void main() {
  #include <color_vertex>
  vRawUv = uv;
  vUv = (mapTransform * vec3(uv, 1.0)).xy;
  vec3 tPos = position;
  vec3 tNor = normal;
  // HM_FOLIAGE_VERTEX_DEFORM
  #ifdef USE_INSTANCING
    tPos = (instanceMatrix * vec4(position, 1.0)).xyz;
    tNor = mat3(instanceMatrix) * normal;
  #endif
  vec4 worldPosition = modelMatrix * vec4(tPos, 1.0);
  vWorldPos = worldPosition.xyz;
  // ★ 纹理映射专用坐标：局部坐标 × 物体缩放 ★
  // 为什么不能直接用 vWorldPos 做 triplanar：世界坐标把纹理"钉"在世界空间，物体一平移/旋转，
  // 表面纹理就滑过物体（像物体在一张固定纹理上滑行）。用局部坐标则纹理跟着物体走。
  // 为什么要乘物体缩放：局部坐标不含 scale，若物体 scale=3，同一段局部坐标覆盖 3 倍世界尺寸
  // → 纹理被拉成 1/3 密度（砖块变大）。乘回缩放后 uvScale 的含义与世界坐标版完全一致，
  // 既有的 uvScale 数值不用改；缩放物体只会让纹理数量变多，密度不变。
  // 取 modelMatrix 各列长度即各轴缩放（旋转是正交的，不影响列长）。instancing 时 tPos 已含
  // instanceMatrix 变换，故每个实例的纹理也各自跟随。
  vec3 objScale = vec3(length(modelMatrix[0].xyz), length(modelMatrix[1].xyz), length(modelMatrix[2].xyz));
  vTexPos = tPos * objScale;
  // 三平面权重要用**局部**法线：坐标系已换成局部，若仍用世界法线，物体旋转后权重与坐标不同步，
  // 纹理会在三个投影面之间跳。
  vTexNormal = normalize(tNor);
  vNormal = normalize(mat3(modelMatrix) * tNor);
  vec3 transformedNormal = normalMatrix * tNor;
  vec4 mvPosition = modelViewMatrix * vec4(tPos, 1.0);
  gl_Position = projectionMatrix * mvPosition;
  #include <fog_vertex>
  #include <shadowmap_vertex>
}`;
