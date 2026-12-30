import * as THREE from 'three';
export const params={intensity:0.8};
export function create(opts={}){
 const g=new THREE.Group(), p={...params,...opts.params};g.userData.params=p;
 const n=9900, data=new Float32Array(n*4), traits=new Float32Array(n*4);let s=9183;const rnd=()=>{s=(Math.imul(s,1664525)+1013904223)>>>0;return s/4294967296;};
 for(let i=0;i<n;i++){let j=i*4;for(let k=0;k<4;k++){data[j+k]=rnd();traits[j+k]=rnd();}}
 const geo=new THREE.InstancedBufferGeometry();geo.setAttribute('position',new THREE.Float32BufferAttribute([-1,0,0,1,0,0,-1,1,0,1,1,0],3));geo.setIndex([0,1,2,2,1,3]);geo.setAttribute('seed',new THREE.InstancedBufferAttribute(data,4));geo.setAttribute('trait',new THREE.InstancedBufferAttribute(traits,4));geo.instanceCount=n;geo.boundingSphere=new THREE.Sphere(new THREE.Vector3(),10.5);
 const mat=new THREE.ShaderMaterial({transparent:true,depthWrite:false,side:THREE.DoubleSide,uniforms:{age:{value:0},strength:{value:.8}},vertexShader:`
 attribute vec4 seed,trait;uniform float age;varying vec2 uvR;varying vec4 detail;varying float opacity,warm;
 void main(){
 float speed=mix(6.,11.,trait.x);vec3 dir=normalize(vec3(-mix(.105,.235,trait.y),-1.,mix(-.09,.015,seed.w)));
 vec3 head=mod(seed.xyz*vec3(15.,8.,12.)+age*speed*dir,vec3(15.,8.,12.))-vec3(7.5,4.,6.);
 float lengthR=mix(.088,.31,pow(trait.z,1.55));
 vec3 tail=head-dir*lengthR;
 float edge=smoothstep(0.,.52,min(min(7.5-abs(head.x),6.-abs(head.z)),min(head.y+4.,4.-tail.y)));
 vec3 center=mix(head,tail,position.y);
 vec3 v=(modelViewMatrix*vec4(center,1.)).xyz;vec3 vd=mat3(modelViewMatrix)*dir;
 vec3 across=normalize(cross(vd,normalize(v))+vec3(.00001,0.,0.));
 v+=across*position.x*(mix(.0027,.006,pow(trait.w,2.))+clamp(-v.z*.00073,0.,.027));
 gl_Position=projectionMatrix*vec4(v,1.);
 uvR=position.xy;detail=trait;
 opacity=edge*smoothstep(.20,1.15,length(v))*mix(.24,1.,seed.w)*(1.-.48*smoothstep(8.,24.,length(v)));
 warm=step(.87,seed.w)*smoothstep(1.5,5.6,head.x)*smoothstep(-.3,2.5,head.y)*smoothstep(0.,4.,-head.z);
 }`,fragmentShader:`
 uniform float strength,age;varying vec2 uvR;varying vec4 detail;varying float opacity,warm;
 void main(){float y=uvR.y;float crossfall=exp(-3.8*uvR.x*uvR.x)*(1.-smoothstep(.70,1.,abs(uvR.x)));
 float body=smoothstep(0.,.105,y)*(1.-smoothstep(.38,1.,y));
 float breaks=mix(.22,1.,smoothstep(-.48,.48,sin(y*mix(10.,23.,detail.y)+detail.x*24.)));
 float glint=.72+.28*sin(age*(13.+detail.x*10.)+detail.z*53.+y*5.);
 vec3 hue=mix(vec3(.35,.52,.77),vec3(.66,.77,.89),detail.w);hue=mix(hue,vec3(.93,.69,.43),warm);
 gl_FragColor=vec4(hue,crossfall*body*breaks*opacity*strength*glint*.68);
 #include <colorspace_fragment>
 }`});
 const rain=new THREE.Mesh(geo,mat);g.add(rain);
 g.userData.update=(t)=>{const a=Number.isFinite(+p.intensity)?Math.max(0,Math.min(1,+p.intensity)):.8;mat.uniforms.age.value=Math.max(0,t);mat.uniforms.strength.value=Math.sqrt(a);geo.instanceCount=Math.floor(n*a);rain.visible=a>0;};
 g.userData.dispose=()=>{geo.dispose();mat.dispose();};g.userData.update(0);return g;
}
