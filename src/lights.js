import * as THREE from 'three';
export function addLights(scene){
 const sun=new THREE.DirectionalLight(0xffc18b,1.48);sun.position.set(-4.8,6.8,3.2);sun.target.position.set(0,0.9,-0.6);sun.castShadow=true;sun.shadow.mapSize.set(2048,2048);Object.assign(sun.shadow.camera,{left:-5.6,right:5.6,top:4.4,bottom:-4.4,near:0.5,far:17});sun.shadow.camera.updateProjectionMatrix();sun.shadow.normalBias=.016;sun.shadow.bias=-.00015;sun.shadow.radius=2.8;
 const hemi=new THREE.HemisphereLight(0xacc1ed,0x6c3020,.68);
 const lamp=new THREE.PointLight(0xffb15d,17,4.9,2);lamp.position.set(-3.14,1.95,-.93);
 const windowFill=new THREE.PointLight(0x7696ec,15,7.8,2);windowFill.position.set(2.73,2.53,-2.31);
 const garden=new THREE.DirectionalLight(0x8ba4ee,0.69);garden.position.set(14,11,-21);
 scene.add(sun,sun.target,hemi,lamp,windowFill,garden);
 return {sun,hemi,lamp,windowFill};
}
