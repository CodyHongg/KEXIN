// 由 slot 声明「Heavy rounded horizontal barrel-headed dark caramel timber leatherworking mallet. Cylinder head axis local X, fitted cylindrical wood handle extending toward local -Z and slightly down in resting pose. Polished wear. No detached parts.」自动派生的白盒占位。
// 它只是占位：资产生产完成后运行时会改用生成的产物，而生成的形体来自声明描述与比例，
// 不来自这个文件。
export const resourceOwnership = "instance";
export function createAsset({ THREE }) {
  const mesh = new THREE.Mesh(
    new THREE.BoxGeometry(0.92, 0.55, 1.63),
    new THREE.MeshStandardMaterial({ color: new THREE.Color("#704123"), roughness: 0.85, metalness: 0.05 })
  );
  const group = new THREE.Group();
  group.add(mesh);
  return group;
}
