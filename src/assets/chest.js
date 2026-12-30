// 由 slot 声明「Low dark worn walnut wooden chest with iron hasp and ring, gently rounded lid edge, laminar timber, warm Chinese artisan workshop.」自动派生的白盒占位。
// 它只是占位：资产生产完成后运行时会改用生成的产物，而生成的形体来自声明描述与比例，
// 不来自这个文件。
export const resourceOwnership = "instance";
export function createAsset({ THREE }) {
  const mesh = new THREE.Mesh(
    new THREE.BoxGeometry(1.35, 0.58, 0.61),
    new THREE.MeshStandardMaterial({ color: new THREE.Color("#432618"), roughness: 0.85, metalness: 0.05 })
  );
  const group = new THREE.Group();
  group.add(mesh);
  return group;
}
