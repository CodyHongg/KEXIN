// 由 slot 声明「Broad thin rectangular stitched worn oxblood woven leathercraft work mat, precise slim bound edges, rubbed burgundy mottles, almost flat rectangular upper surface. Empty.」自动派生的白盒占位。
// 它只是占位：资产生产完成后运行时会改用生成的产物，而生成的形体来自声明描述与比例，
// 不来自这个文件。
export const resourceOwnership = "instance";
export function createAsset({ THREE }) {
  const mesh = new THREE.Mesh(
    new THREE.BoxGeometry(6.52, 0.045, 3.71),
    new THREE.MeshStandardMaterial({ color: new THREE.Color("#632a29"), roughness: 0.85, metalness: 0.05 })
  );
  const group = new THREE.Group();
  group.add(mesh);
  return group;
}
