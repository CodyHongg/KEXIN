// 由 slot 声明「One draped vertically hung actual tanned leather hide; flowing asymmetric wavy lobes at lower edge with free hanging folds, not a rectangle. Russet and ochre tonal grain. Three silhouettes: broad flaring cow shoulder, narrower diagonal taper, and wide scalloped edge. Quiet Chinese leathercraft workshop.」自动派生的白盒占位。
// 它只是占位：资产生产完成后运行时会改用生成的产物，而生成的形体来自声明描述与比例，
// 不来自这个文件。
export const resourceOwnership = "instance";
export function createAsset({ THREE }) {
  const mesh = new THREE.Mesh(
    new THREE.BoxGeometry(0.94, 1.76, 0.23),
    new THREE.MeshStandardMaterial({ color: new THREE.Color("#6b3924"), roughness: 0.85, metalness: 0.05 })
  );
  const group = new THREE.Group();
  group.add(mesh);
  return group;
}
