// 由 slot 声明「Chunky ochre hand sponge irregular rounded rectangular body, porous crenellated sea-sponge cells with layered warm shadow, naturally ragged rounded sides, single solid object touching surface at bottom.」自动派生的白盒占位。
// 它只是占位：资产生产完成后运行时会改用生成的产物，而生成的形体来自声明描述与比例，
// 不来自这个文件。
export const resourceOwnership = "instance";
export function createAsset({ THREE }) {
  const mesh = new THREE.Mesh(
    new THREE.SphereGeometry(0.34, 16, 12),
    new THREE.MeshStandardMaterial({ color: new THREE.Color("#b38143"), roughness: 0.85, metalness: 0.05 })
  );
  const group = new THREE.Group();
  group.add(mesh);
  return group;
}
