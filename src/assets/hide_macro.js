// 由 slot 声明「Broad softly mottled chestnut and russet natural leather tone variation over a complete hide, organic gradual reddish darkening, no seams or pores.」自动派生的白盒占位。
// 它只是占位：资产生产完成后运行时会改用生成的产物，而生成的形体来自声明描述与比例，
// 不来自这个文件。
export const resourceOwnership = "instance";
export function createAsset({ THREE }) {
  const mesh = new THREE.Mesh(
    new THREE.PlaneGeometry(1, 1),
    new THREE.MeshStandardMaterial({ color: new THREE.Color("#c8ccd4"), roughness: 0.85, metalness: 0.05 })
  );
  mesh.rotation.x = -Math.PI / 2;
  const group = new THREE.Group();
  group.add(mesh);
  return group;
}
