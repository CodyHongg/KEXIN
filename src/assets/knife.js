// 由 slot 声明「Swivel cutting leather knife horizontal in XZ: shallow spoon-like short polished angled cutting tip on local +Z end, long dark almost black cylindrical ribbed rubber grip extending to -Z, thin bright collar. Entire tool is rigid, bottom-center origin, no hands.」自动派生的白盒占位。
// 它只是占位：资产生产完成后运行时会改用生成的产物，而生成的形体来自声明描述与比例，
// 不来自这个文件。
export const resourceOwnership = "instance";
export function createAsset({ THREE }) {
  const mesh = new THREE.Mesh(
    new THREE.BoxGeometry(0.24, 0.25, 1.72),
    new THREE.MeshStandardMaterial({ color: new THREE.Color("#2d211b"), roughness: 0.85, metalness: 0.05 })
  );
  const group = new THREE.Group();
  group.add(mesh);
  return group;
}
