export default `
varying vec3 vWorldPos;
void main() {
  vWorldPos = position + cameraPosition;
  gl_Position = projectionMatrix * viewMatrix * vec4(vWorldPos, 1.0);
  gl_Position.z = gl_Position.w;
}`;
