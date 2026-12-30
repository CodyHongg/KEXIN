// 由 slot 声明「Chinese rainy leathercraft workroom structural shell. +Z interior camera facing -Z back wall. Actual back wall inner face z=-depth/2, side walls retreat toward +Z and floor at y=0. Back wall continuous vertical worn walnut boards. Upper right open rectangular traditional see-through window spanning x=0.7 to 4.12, y=1.17 to 3.85 (relative to center floor), real openings no glass geometry. Heavy dark sill and frame, central mullion around x=2.46, stepped angular open lattice along bottom and outer sides. A few translucent/fibrous dark tan paper panels ONLY in small outer openings, central upper areas entirely open. Continuous wood wall surrounding aperture. No furnishings, props, artificial light, exterior scenery or ceiling fixtures. Indoor imagery depth, physically modeled wood trim with bevels. Fitted to dimensions.」自动派生的白盒占位。
// 它只是占位：资产生产完成后运行时会改用生成的产物，而生成的形体来自声明描述与比例，
// 不来自这个文件。
export const resourceOwnership = "instance";
export function createAsset({ THREE }) {
  const mesh = new THREE.Mesh(
    new THREE.BoxGeometry(8.8, 4, 5.4),
    new THREE.MeshStandardMaterial({ color: new THREE.Color("#c8ccd4"), roughness: 0.85, metalness: 0.05 })
  );
  const group = new THREE.Group();
  group.add(mesh);
  return group;
}
