// 由 slot 声明「Flat rough-edged torn tan practice leather offcut, asymmetric broad rhomboid. Top surface has exactly three small real depressions: parallel cuts, square stippling, carved little leaf. Fine leather pebble.」自动派生的白盒占位。
// 它只是占位：资产生产完成后运行时会改用生成的产物，而生成的形体来自声明描述与比例，
// 不来自这个文件。
export const resourceOwnership = "instance";
export function createAsset({ THREE }) {
  const mesh = new THREE.Mesh(
    new THREE.BoxGeometry(1.28, 0.04, 0.74),
    new THREE.MeshStandardMaterial({ color: new THREE.Color("#a1653b"), roughness: 0.85, metalness: 0.05 })
  );
  const group = new THREE.Group();
  group.add(mesh);
  return group;
}
