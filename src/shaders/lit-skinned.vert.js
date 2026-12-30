// 蒙皮版顶点着色器：由 lit.vert.js **派生**，不另抄一份 —— 改那个文件，这里自动跟着变。
//
// 为什么非要另出一份：自写 ShaderMaterial 只做它 GLSL 里写的事，而 lit.vert 没有骨骼混合，
// 于是蒙皮模型的顶点永远停在绑定姿态（人定格成 T-pose）。更坑的是阴影走 MeshDepthMaterial
// （自带蒙皮）→ 会出现「人定格、影子却在走路」。
import LIT_VERT from "./lit.vert.js";

export default LIT_VERT
  .replace("#include <shadowmap_pars_vertex>", "#include <shadowmap_pars_vertex>\n#include <skinning_pars_vertex>")
  .replace("  vec4 worldPosition = modelMatrix * vec4(tPos, 1.0);", "  // —— 骨骼蒙皮（官方 chunk；仅 SkinnedMesh 生效）——\n  vec3 objectNormal = tNor;\n  vec3 transformed = tPos;\n  #include <skinbase_vertex>\n  #include <skinnormal_vertex>\n  #include <skinning_vertex>\n  tPos = transformed;\n  tNor = objectNormal;\n  vec4 worldPosition = modelMatrix * vec4(tPos, 1.0);");
