// 由 slot 声明「Single low traditional Chinese courtyard wing exterior, sweeping slate tiled roof, turn-up eaves and long ridge tile caps, simple dark timber walls and occasional warm amber lattice opening. Lower horizontal silhouette for below and behind main hall at rainy dusk.」自动派生的白盒占位。
// 它只是占位：资产生产完成后运行时会改用生成的产物，而生成的形体来自声明描述与比例，
// 不来自这个文件。
export const resourceOwnership = "instance";
export function createAsset({ THREE }) {
  const mesh = new THREE.Mesh(
    new THREE.BoxGeometry(4.5, 2.85, 2.34),
    new THREE.MeshStandardMaterial({ color: new THREE.Color("#34384d"), roughness: 0.85, metalness: 0.05 })
  );
  const group = new THREE.Group();
  group.add(mesh);
  return group;
}
