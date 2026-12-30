// 由 slot 声明「Low rectangular heavy beveled walnut stamp holder drilled with six evenly spaced upright holes in one straight row along X, open all holes and leave empty. Aged rough timber edges. Flat top.」自动派生的白盒占位。
// 它只是占位：资产生产完成后运行时会改用生成的产物，而生成的形体来自声明描述与比例，
// 不来自这个文件。
export const resourceOwnership = "instance";
export function createAsset({ THREE }) {
  const mesh = new THREE.Mesh(
    new THREE.BoxGeometry(2.02, 0.24, 0.48),
    new THREE.MeshStandardMaterial({ color: new THREE.Color("#5b3420"), roughness: 0.85, metalness: 0.05 })
  );
  const group = new THREE.Group();
  group.add(mesh);
  return group;
}
