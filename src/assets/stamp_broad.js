// 由 slot 声明「One tall upright silver steel leather punch with visibly flared broad curved bevel profile on top, shiny thin facets and knurled long cylindrical shaft underneath. Broad solid shallow trapezoid blade with rounded bevel corners; bottom-center on shaft base.」自动派生的白盒占位。
// 它只是占位：资产生产完成后运行时会改用生成的产物，而生成的形体来自声明描述与比例，
// 不来自这个文件。
export const resourceOwnership = "instance";
export function createAsset({ THREE }) {
  const mesh = new THREE.Mesh(
    new THREE.CylinderGeometry(0.115, 0.115, 0.75, 16),
    new THREE.MeshStandardMaterial({ color: new THREE.Color("#93908b"), roughness: 0.85, metalness: 0.05 })
  );
  const group = new THREE.Group();
  group.add(mesh);
  return group;
}
