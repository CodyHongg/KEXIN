// 由 slot 声明「Small cream celadon round ceramic saucer lid with a low knob, worn glazed rim.」自动派生的白盒占位。
// 它只是占位：资产生产完成后运行时会改用生成的产物，而生成的形体来自声明描述与比例，
// 不来自这个文件。
export const resourceOwnership = "instance";
export function createAsset({ THREE }) {
  const mesh = new THREE.Mesh(
    new THREE.CylinderGeometry(0.215, 0.215, 0.105, 16),
    new THREE.MeshStandardMaterial({ color: new THREE.Color("#b8a683"), roughness: 0.85, metalness: 0.05 })
  );
  const group = new THREE.Group();
  group.add(mesh);
  return group;
}
