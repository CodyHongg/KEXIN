// 由 slot 声明「Single classical warm parchment Chinese monochrome ink scroll landscape, misty mountaintops and pine branches rendered in traditional washes, no text or rods.」自动派生的白盒占位。
// 它只是占位：资产生产完成后运行时会改用生成的产物，而生成的形体来自声明描述与比例，
// 不来自这个文件。
export const resourceOwnership = "instance";
export function createAsset({ THREE }) {
  const mesh = new THREE.Mesh(
    new THREE.PlaneGeometry(2, 0.05),
    new THREE.MeshStandardMaterial({ color: new THREE.Color("#c8ccd4"), roughness: 0.85, metalness: 0.05 })
  );
  mesh.rotation.x = -Math.PI / 2;
  const group = new THREE.Group();
  group.add(mesh);
  return group;
}
