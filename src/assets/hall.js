// 由 slot 声明「Single traditional Chinese courtyard hall exterior, elegant sweeping gray blue tiled roof curved upward at all ends, tiered tiled ridge and lifted eaves, dark warm wood post facade with warm amber illuminated lattice openings and one lantern attached underneath. Detailed modest facade seen in rainy dusk, no ground slab beyond foundation.」自动派生的白盒占位。
// 它只是占位：资产生产完成后运行时会改用生成的产物，而生成的形体来自声明描述与比例，
// 不来自这个文件。
export const resourceOwnership = "instance";
export function createAsset({ THREE }) {
  const mesh = new THREE.Mesh(
    new THREE.BoxGeometry(6.2, 4.85, 3.6),
    new THREE.MeshStandardMaterial({ color: new THREE.Color("#323448"), roughness: 0.85, metalness: 0.05 })
  );
  const group = new THREE.Group();
  group.add(mesh);
  return group;
}
