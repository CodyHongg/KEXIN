import * as T from 'three';

// 仅在对应的庭院植被生产失败后启用；不替换任何已交付的植被。
export function addCourtyardFallback(scene,shrubRows,bambooRows){
 const group=new T.Group();group.name='雨庭植被简化替代';scene.add(group);
 const rnd=(i)=>{const f=Math.sin(i*81.519+17.71)*43751.372;return f-Math.floor(f);};
 if(shrubRows.length){
  const n=17;const mesh=new T.InstancedMesh(new T.IcosahedronGeometry(1,1),new T.MeshStandardMaterial({roughness:.86,flatShading:true}),n*shrubRows.length);
  const p=new T.Object3D(),a=new T.Color(0x1b3837),b=new T.Color(0x406054),t=new T.Color();
  shrubRows.forEach(([x,y,z,,scale],i)=>{for(let j=0;j<n;j++){
   const k=9+i*73+j*5,angle=j*2.399+i*.7,r=j===0?0:Math.sqrt(rnd(k+2))*.51;
   const ry=(.29+(1-r*1.45)*.19+rnd(k+3)*.12)*scale;p.position.set(x+Math.cos(angle)*r*scale,y+ry*.63,z+Math.sin(angle)*r*.73*scale);
   p.scale.set((.16+.13*rnd(k))*scale,ry,(.14+.12*rnd(k+1))*scale);p.rotation.set(.18,angle,.13);p.updateMatrix();mesh.setMatrixAt(i*n+j,p.matrix);mesh.setColorAt(i*n+j,t.copy(a).lerp(b,.12+.62*rnd(k+4)));
  }});mesh.computeBoundingSphere();group.add(mesh);
 }
 if(bambooRows.length){
  const stemMat=new T.MeshStandardMaterial({color:0x243c36,roughness:.84});
  const pos=[],ind=[];const color=[];
  const light=new T.Color(0x3b5f51),dark=new T.Color(0x1a3635),current=new T.Color();
  bambooRows.forEach(([x,y,z,r,scale],i)=>{for(let j=0;j<4;j++){
   const n=15+i*53+j*11,a=j*1.9+r,dx=Math.cos(a),dz=Math.sin(a),h=(1.26+.76*rnd(n))*scale;
   const start=new T.Vector3(x+(j-1.5)*.056,y,z+.06*dz);
   const path=new T.QuadraticBezierCurve3(start,start.clone().add(new T.Vector3(dx*.05,h*.55,dz*.05)),start.clone().add(new T.Vector3(dx*.44,h,dz*.44)));
   const stem=new T.Mesh(new T.TubeGeometry(path,7,.010*scale,4,false),stemMat);group.add(stem);
   for(let k=0;k<8;k++){
    const u=.38+k*.075,q=path.getPoint(u),dir=a+k*2.37+rnd(n+k)*.6;
    const leafLen=(.13+rnd(n+k+91)*.16)*scale, width=leafLen*.20;
    const ex=Math.cos(dir),ez=Math.sin(dir), rise=.056-(k%3)*.025;
    const f=pos.length/3;
    pos.push(q.x,q.y,q.z,q.x+ex*leafLen*.48-ez*width,q.y+rise,q.z+ez*leafLen*.48+ex*width,q.x+ex*leafLen,q.y+rise-.038,q.z+ez*leafLen,q.x+ex*leafLen*.45+ez*width,q.y+rise-.017,q.z+ez*leafLen*.45-ex*width,q.x+ex*leafLen*.46,q.y+rise+.019,q.z+ez*leafLen*.46);
    ind.push(f,f+1,f+4,f+1,f+2,f+4,f+2,f+3,f+4,f+3,f,f+4);
    current.copy(dark).lerp(light,.18+.63*rnd(n+k*3));for(let v=0;v<5;v++)color.push(current.r,current.g,current.b);
   }
  }});
  const leaves=new T.BufferGeometry();leaves.setAttribute('position',new T.Float32BufferAttribute(pos,3));leaves.setAttribute('color',new T.Float32BufferAttribute(color,3));leaves.setIndex(ind);leaves.computeVertexNormals();group.add(new T.Mesh(leaves,new T.MeshStandardMaterial({vertexColors:true,side:T.DoubleSide,roughness:.83})));
 }
 return group;
}
