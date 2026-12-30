// 由 slot 声明「Round antique cream porcelain lidded jar with distinct indigo blue floral brushwork, bulbous curved belly, short neck and domed lid with knob. Worn irregular glaze, softly faceted Chinese workshop.」自动派生的白盒占位。
// 它只是占位：资产生产完成后运行时会改用生成的产物，而生成的形体来自声明描述与比例，
// 不来自这个文件。
export const resourceOwnership = "instance";
export function createAsset({ THREE }) {
  const mesh = new THREE.Mesh(
    new THREE.SphereGeometry(0.39, 16, 12),
    new THREE.MeshStandardMaterial({ color: new THREE.Color("#b9b2a0"), roughness: 0.85, metalness: 0.05 })
  );
  const group = new THREE.Group();
  group.add(mesh);
  return group;
}
