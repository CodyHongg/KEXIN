// 由 slot 声明「Chinese standing rectangular glowing amber rice paper lantern on curved black walnut hardwood frame with corner posts and tiered foot. Big translucent amber panels with hand-painted black bamboo sprig silhouette, brightest golden light in workshop. Chiaroscuro wood details, softly faceted.」自动派生的白盒占位。
// 它只是占位：资产生产完成后运行时会改用生成的产物，而生成的形体来自声明描述与比例，
// 不来自这个文件。
export const resourceOwnership = "instance";
export function createAsset({ THREE }) {
  const mesh = new THREE.Mesh(
    new THREE.BoxGeometry(0.84, 1.78, 0.75),
    new THREE.MeshStandardMaterial({ color: new THREE.Color("#eba256"), roughness: 0.85, metalness: 0.05 })
  );
  const group = new THREE.Group();
  group.add(mesh);
  return group;
}
