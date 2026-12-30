// 由 slot 声明「Single long thin tapered wood dye brush with dark damp bristles at +Z and handle toward -Z, nearly horizontal, dark ochre warm lacquer and small bronze ferrule, no hands.」自动派生的白盒占位。
// 它只是占位：资产生产完成后运行时会改用生成的产物，而生成的形体来自声明描述与比例，
// 不来自这个文件。
export const resourceOwnership = "instance";
export function createAsset({ THREE }) {
  const mesh = new THREE.Mesh(
    new THREE.BoxGeometry(0.14, 0.14, 0.97),
    new THREE.MeshStandardMaterial({ color: new THREE.Color("#876443"), roughness: 0.85, metalness: 0.05 })
  );
  const group = new THREE.Group();
  group.add(mesh);
  return group;
}
