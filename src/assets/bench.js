// 由 slot 声明「Chinese traditional low-poly walnut workbench. Broad hand-worn rectangular top built from long horizontal planks with subtly rounded board edges and visible aged side apron; sturdy thick legs. Flat work surface at top of nominal height; no props.」自动派生的白盒占位。
// 它只是占位：资产生产完成后运行时会改用生成的产物，而生成的形体来自声明描述与比例，
// 不来自这个文件。
export const resourceOwnership = "instance";
export function createAsset({ THREE }) {
  const mesh = new THREE.Mesh(
    new THREE.BoxGeometry(8.2, 0.94, 4.4),
    new THREE.MeshStandardMaterial({ color: new THREE.Color("#4e2a18"), roughness: 0.85, metalness: 0.05 })
  );
  const group = new THREE.Group();
  group.add(mesh);
  return group;
}
