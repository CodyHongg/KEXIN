// 由 slot 声明「Single long narrow cinnamon leather scrap, curled back at one end, sunken dark grain with exposed pale edge; irregular taper.」自动派生的白盒占位。
// 它只是占位：资产生产完成后运行时会改用生成的产物，而生成的形体来自声明描述与比例，
// 不来自这个文件。
export const resourceOwnership = "instance";
export function createAsset({ THREE }) {
  const mesh = new THREE.Mesh(
    new THREE.BoxGeometry(0.36, 0.14, 0.79),
    new THREE.MeshStandardMaterial({ color: new THREE.Color("#743919"), roughness: 0.85, metalness: 0.05 })
  );
  const group = new THREE.Group();
  group.add(mesh);
  return group;
}
