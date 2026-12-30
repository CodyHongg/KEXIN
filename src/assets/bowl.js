// 由 slot 声明「Shallow round stoneware dye bowl, raised thick irregular greenish slate glaze rim, earthy clay underside and visible recessed surface of very dark warm red dye. Slightly asymmetric footed teabowl silhouette.」自动派生的白盒占位。
// 它只是占位：资产生产完成后运行时会改用生成的产物，而生成的形体来自声明描述与比例，
// 不来自这个文件。
export const resourceOwnership = "instance";
export function createAsset({ THREE }) {
  const mesh = new THREE.Mesh(
    new THREE.CylinderGeometry(0.44, 0.44, 0.27, 16),
    new THREE.MeshStandardMaterial({ color: new THREE.Color("#5e6054"), roughness: 0.85, metalness: 0.05 })
  );
  const group = new THREE.Group();
  group.add(mesh);
  return group;
}
