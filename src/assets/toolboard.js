// 由 slot 声明「Tall rectangular walnut wall mounted tool board frame with six fixed vertical worn narrow metal tools, varied blades and dark pear-shaped turned wood handles hanging by their slender ends, small brass hooks. Strong carved volumes visible from front.」自动派生的白盒占位。
// 它只是占位：资产生产完成后运行时会改用生成的产物，而生成的形体来自声明描述与比例，
// 不来自这个文件。
export const resourceOwnership = "instance";
export function createAsset({ THREE }) {
  const mesh = new THREE.Mesh(
    new THREE.BoxGeometry(1.52, 1.59, 0.19),
    new THREE.MeshStandardMaterial({ color: new THREE.Color("#c8ccd4"), roughness: 0.85, metalness: 0.05 })
  );
  const group = new THREE.Group();
  group.add(mesh);
  return group;
}
