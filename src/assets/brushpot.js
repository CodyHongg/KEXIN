// 由 slot 声明「Decorated amber cylindrical Chinese ceramic brush-pot with dark floral ink decoration and a few tall spread stationary worn brush handles bristles up; thickness at scalloped lip, brown rough pottery.」自动派生的白盒占位。
// 它只是占位：资产生产完成后运行时会改用生成的产物，而生成的形体来自声明描述与比例，
// 不来自这个文件。
export const resourceOwnership = "instance";
export function createAsset({ THREE }) {
  const mesh = new THREE.Mesh(
    new THREE.CylinderGeometry(0.28, 0.28, 1.22, 16),
    new THREE.MeshStandardMaterial({ color: new THREE.Color("#805b32"), roughness: 0.85, metalness: 0.05 })
  );
  const group = new THREE.Group();
  group.add(mesh);
  return group;
}
