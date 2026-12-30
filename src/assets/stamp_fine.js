// 由 slot 声明「One tall narrow silver steel leather stamping implement standing upright; end profile visible at top, fine textured beveled square tip about 0.13m wide, narrow rounded shoulder then straight knurled long cylindrical shaft. Model used both upright in rack with tip on top and flipped when punching.」自动派生的白盒占位。
// 它只是占位：资产生产完成后运行时会改用生成的产物，而生成的形体来自声明描述与比例，
// 不来自这个文件。
export const resourceOwnership = "instance";
export function createAsset({ THREE }) {
  const mesh = new THREE.Mesh(
    new THREE.CylinderGeometry(0.07, 0.07, 0.72, 16),
    new THREE.MeshStandardMaterial({ color: new THREE.Color("#93908b"), roughness: 0.85, metalness: 0.05 })
  );
  const group = new THREE.Group();
  group.add(mesh);
  return group;
}
