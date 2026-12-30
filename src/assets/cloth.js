// 由 slot 声明「Coarse woven gray brown cotton cloth, rumpled compact rectangle with overlapping draped folds, nearly flat, soft and worn, thick uneven folded edges.」自动派生的白盒占位。
// 它只是占位：资产生产完成后运行时会改用生成的产物，而生成的形体来自声明描述与比例，
// 不来自这个文件。
export const resourceOwnership = "instance";
export function createAsset({ THREE }) {
  const mesh = new THREE.Mesh(
    new THREE.BoxGeometry(1.27, 0.16, 1.22),
    new THREE.MeshStandardMaterial({ color: new THREE.Color("#6b5a4d"), roughness: 0.85, metalness: 0.05 })
  );
  const group = new THREE.Group();
  group.add(mesh);
  return group;
}
