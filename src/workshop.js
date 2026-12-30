import * as T from 'three';
import {assets} from '../runtime/asset-runtime.js';
import {createCourtyardRain} from './effects.js';
import {create as glassShader} from './scene/rain_window.fceb0c0e6b50bab3.440dfa8a.artisan.js';
import {scaleCount} from '../runtime/render-tier.js';
import {addCourtyardFallback} from './courtyard-fallback.js';
import {ASSET_SPECS} from './assets.generated.js';
const v=(x,y,z)=>new T.Vector3(x,y,z);
const mat=(color,roughness=.81,map=null)=>new T.MeshStandardMaterial({color,roughness,map});
// 在已交付模型的材质上加细纹与大片磨痕，保留模型本来的烘焙颜色与法线。
const finishes={bench:['planks',null,'vWorldPos.xz*vec2(.44,.81)',.24],workroom:['timber',null,'vec2(vWorldPos.x*.62,vWorldPos.y*.49)',.20],mat:['weave_red','mat_macro','vWorldPos.xz*2.2',.46],mallet:['planks',null,'vRawUv*vec2(1.15,2.7)',.25],cloth:['weave_gray',null,'vRawUv*3.6',.34],sponge:['sponge_cells',null,'vRawUv*2.4',.36],practice:['grain','hide_macro','vRawUv*vec2(6.,4.)',.24],offcut:['grain',null,'vRawUv*vec2(4.,2.)',.23],hall:['roof_tiles',null,'vRawUv*2.4',.16],wing:['roof_tiles',null,'vRawUv*2.4',.16]};
function dress(root,id){
 const isPunch=id==='stamp_fine'||id==='stamp_broad';
 if(isPunch){const seen=new Set();root.traverse(o=>{const m=o.material;if(!m||seen.has(m)||!m.uniforms?.matRoughness||m.userData.hmPunchFinish)return;seen.add(m);m.userData.hmPunchFinish=true;m.uniforms.matRoughness.value=Math.max(.40,m.uniforms.matRoughness.value);if(m.uniforms.normalScale)m.uniforms.normalScale.value*=.74;m.fragmentShader=m.fragmentShader.replace('// 逐灯阴影', 'roughness=max(roughness,.32);\n  // 逐灯阴影');m.needsUpdate=true;});return;}
 const plan=finishes[id];if(!plan)return;
 const [slot,macroId,uv,strength]=plan;const detail=assets.colorTextureOf(slot),macro=macroId?assets.colorTextureOf(macroId):null;
 if(!detail)return;
 const done=new Set();root.traverse(o=>{if(!o.isMesh)return;
  for(const m of Array.isArray(o.material)?o.material:[o.material]){
   if(!m?.uniforms?.baseColor||!m.fragmentShader?.includes('vec3 albedo')||done.has(m)||m.uniforms.hmCraftDetail)continue;
   done.add(m);
   if(id==='hall'||id==='wing'){
    m.uniforms.baseColor.value.multiply(new T.Color().setRGB(.56,.69,1.16));
    m.fragmentShader=m.fragmentShader.replace('gl_FragColor = vec4(color, 1.0);',`float courtyardDistance=length(cameraPosition-vWorldPos); float coolAir=smoothstep(9.,24.,courtyardDistance); float lampTone=smoothstep(.20,.83,max(color.r,max(color.g,color.b))); color=mix(color,vec3(.036,.065,.135),(.17+.35*coolAir)*(1.-.80*lampTone)); gl_FragColor=vec4(color,1.);`);m.needsUpdate=true;
    if(m.name&&!/roof|tile|slate/i.test(m.name))continue;
   }m.uniforms.hmCraftDetail={value:detail};if(macro)m.uniforms.hmCraftMacro={value:macro};
   const detailCode=`albedo*=mix(vec3(1.),clamp(texture2D(hmCraftDetail,${uv}).rgb*${id==='mat'?'6.6':'3.1'},vec3(.56),vec3(1.37)),${strength});`;
   let macroCode=macro?'albedo*=mix(vec3(1.),clamp(texture2D(hmCraftMacro,vWorldPos.xz*vec2(.19,.24)).rgb*6.,vec3(.60),vec3(1.36)),.38);':'';
   if(id==='mat')macroCode+=`vec2 domain=vWorldPos.xz-vec2(.15,-.19); vec2 mp=vec2(domain.x+.021*domain.y,domain.y-.021*domain.x); float scuff=sin(mp.x*5.3+sin(mp.y*6.2))+sin(mp.y*7.7+sin(mp.x*4.8))*.54+sin((mp.x-mp.y)*12.)*.21; albedo=mix(albedo,albedo*1.28+vec3(.027,.009,.005),smoothstep(.30,1.27,scuff)*.45); float along=abs(mp.y)>1.74?mp.x:mp.y; float rimDist=min(abs(abs(mp.y)-1.79),abs(abs(mp.x)-3.20)); float thread=(1.-smoothstep(.002,.007,rimDist))*(1.-smoothstep(.30,.39,abs(fract(along*20.)-.5)))*smoothstep(.65,.92,vNormal.y); albedo=mix(albedo,vec3(.17,.070,.034),thread*.69);`;
   m.fragmentShader='uniform sampler2D hmCraftDetail;\n'+(macro?'uniform sampler2D hmCraftMacro;\n':'')+m.fragmentShader.replace('float geoNLen',detailCode+'\n'+macroCode+'\n  float geoNLen');m.needsUpdate=true;
  }
 });
}
export async function buildWorkshop(world){
 const {scene,renderer}=world; const batch=[],objects=new Map();
 const place=async(id,x,y,z,ry=0,scale=1)=>{const root=await assets.create(id);root.position.set(x,y,z);root.rotation.y=ry;root.scale.setScalar(scale);scene.add(root);objects.set(id,root);dress(root,id);return root;};
 const ib=async(id,rows,options={})=>{const root=await assets.createInstanced(id,rows.map(([x,y,z,r=0,s=1],i)=>({position:[x,y,z],rotationY:r,scale:s,seed:i%4+1})),options);scene.add(root);batch.push(root);objects.set(id,root);dress(root,id);if(id==='bowl'){const mats=new Set();root.traverse(o=>{for(const m of (Array.isArray(o.material)?o.material:[o.material]))if(m?.uniforms?.baseColor&&!mats.has(m)){mats.add(m);m.fragmentShader=m.fragmentShader.replace('gl_FragColor = vec4(color, 1.0);',`vec2 bowlCenter=vWorldPos.x<-2.97?vec2(-3.34,-.37):vWorldPos.x<-2.30?vec2(-2.63,-.76):vec2(-2.045,-1.15); float beverage=(1.-smoothstep(.275,.353,length(vWorldPos.xz-bowlCenter)))*smoothstep(.99,1.115,vWorldPos.y)*smoothstep(.35,.79,abs(vNormal.y)); if(color.r>max(color.g,color.b)*1.24){vec3 tint=vWorldPos.x<-2.97?vec3(.09,.22,.42):vWorldPos.x<-2.30?vec3(.35,.24,.23):vec3(.22,.13,.23);color=mix(color,color*tint,beverage*.93);} gl_FragColor=vec4(color,1.);`);m.needsUpdate=true;}});}if((id==='shrub'||id==='bamboo')&&!ASSET_SPECS[id].ready)root.visible=false;return root;};
 const sky=assets.createSkyDome(scene,{map:assets.colorTextureOf('dusk'),zenithColor:0x283855,horizonColor:0x4a5475,elevationRange:[-12,58],radius:85});
 const room=await place('workroom',0,0,0);
 const interior=mat(0x4d3026,.92,assets.colorTextureOf('timber'));
 function architecture(size,at){const b=new T.Mesh(new T.BoxGeometry(...size),interior);b.position.set(...at);b.receiveShadow=true;scene.add(b);return b;}
 // 窄屏上仍能看到完整的室内边界；窗外的雨不穿进工坊。
 architecture([8.8,.14,8.1],[0,4.07,1.35]);
 architecture([8.8,.16,4.8],[0,-.08,5.10]);
 architecture([.19,4.03,4.65],[-4.39,2,5.025]);architecture([.19,4.03,4.65],[4.39,2,5.025]);
 for(const z of [-1.97,-.34,1.29,2.92,4.55])architecture([8.68,.17,.19],[0,3.92,z]);
 const garden=new T.Mesh(new T.PlaneGeometry(95,85),mat(0x253638));garden.rotation.x=-Math.PI/2;garden.position.set(8,-.92,-39);garden.receiveShadow=true;scene.add(garden);
 const hillMat=assets.createBlendSurfaceMaterial('hill_macro',{tilingMeters:38,noiseScale:.08,roughness:.95})||mat(0x303951);
 for(let i=0;i<8;i++){const x=-34+i*12;const hill=new T.Mesh(new T.SphereGeometry(1,18,10),hillMat);hill.position.set(x,-.8,-33-(i%3)*7);hill.scale.set(13+(i%3)*5,2.7+1.8*Math.sin(i*.85)**2,5+i%3);scene.add(hill);}
 const bed=new T.Mesh(new T.BoxGeometry(16,.34,1.1),mat(0x343746));bed.position.set(4,-.75,-6.4);bed.receiveShadow=true;scene.add(bed);
 const wall=new T.Mesh(new T.BoxGeometry(33,1.25,.6),mat(0x424964));wall.position.set(8,-.295,-16.5);scene.add(wall);
 const bench=await place('bench',0,0,.08);bench.scale.z=1.16;bench.updateWorldMatrix(true,true);
 const contactRay=new T.Raycaster();const down=new T.Vector3(0,-1,0);
 function supporting(x,z,roots,otherwise){contactRay.set(v(x,2.7,z),down);return contactRay.intersectObjects(roots,true).find(hit=>hit.point.y>.86&&hit.point.y<1.07)?.point.y??otherwise;}
 const tabletop=await place('mat',.15,supporting(.15,-.19,[bench],.94)+.001,-.19,-.021);tabletop.updateWorldMatrix(true,true);
 const tableAt=(x,z)=>supporting(x,z,[tabletop,bench],.94);
 const restSurface=tableAt(.07,.22);
 const prop=(id,x,z,r=0,s=1,offset=.002)=>place(id,x,tableAt(x,z)+offset,z,r,s);
 const onTable=rows=>rows.map(([x,z,r,s])=>[x,tableAt(x,z)+.002,z,r,s]);
 const shrubs=Array.from({length:scaleCount(5)},(_,i)=>[.65+i*1.13,-.578,-6.40+Math.sin(i*1.7)*.29,i*.73,.89+(i%3)*.09]);
 const bamboos=[[2.32,-.919,-7.83,-.19,.84],[7.42,-.578,-6.47,-.52,.81],[9.03,-.919,-8.36,.12,1]];
 await Promise.all([
  prop('lantern',-3.57,-1.69,.10,1.05),prop('chest',-2.19,-1.86,-.037),place('toolboard',-.20,1.12,-2.50),place('scroll',-3.7,3.58,-2.51),
  ib('hide',[[-2.66,3.47,-2.33,.04,[2.3,3.2,1.18]],[-1.34,3.49,-2.30,.13,[1.65,2.54,.86]]],{variant:'v1'}),
  ib('hide',[[-2.07,3.55,-2.07,.12,[2.5,3.4,.92]]],{variant:'v2'}),ib('hide',[[-1.62,3.47,-2.21,-.11,[1.8,2.75,1]]],{variant:'v3'}),
  ib('strap',[[.64,2.59,-2.44,.03,[1.5,1.92,1]],[.37,2.86,-2.49,-.08,[1.4,1.8,.86]]]),
  prop('jar',-2.93,-1.48,.09),ib('bowl',onTable([[-3.34,-.37,.08,1],[-2.63,-.76,-.13,.88],[-2.045,-1.15,.1,.73]]).map(([x,y,z,r,s])=>[x,y-.009,z,r,s]),{castShadow:true,receiveShadow:true}),
  prop('lid',-3.17,-.94),ib('brushpot',onTable([[3.75,-1.18,-.1,1],[-3.29,-2.10,.4,.69]])),
  prop('practice',-2.53,.37,.21,1.04),prop('offcut',2.79,1.69,.48,.85),
  ...(ASSET_SPECS.hall.ready?[ib('hall',[[7.9,-.92,-10.4,-.23,1],[15.1,-.92,-18.3,.16,.78]],{castShadow:false})]:[]),
  ib('wing',[[2.75,-.92,-14.30,.14,1.45],[-1.92,-.92,-15.7,.17,.92],...(ASSET_SPECS.hall.ready?[]:[[7.58,-.92,-10.72,-.16,[2.4,2.64,1.52]],[14.10,-.92,-16.4,.06,[2.15,1.8,1.48]]])],{castShadow:false}),
  ...(ASSET_SPECS.shrub.ready?[ib('shrub',shrubs,{castShadow:false})]:[]),
  ...(ASSET_SPECS.bamboo.ready?[ib('bamboo',bamboos,{castShadow:false})]:[])
 ]);
 // 上游已确认两项植被未交付；用浅层低模植被维持窗下轮廓。
 addCourtyardFallback(scene,ASSET_SPECS.shrub.ready?[]:shrubs,ASSET_SPECS.bamboo.ready?[]:bamboos);
 const lantern=objects.get('lantern'),paper=assets.colorTextureOf('paper');
 if(lantern&&paper){const screen=new T.Mesh(new T.PlaneGeometry(.56,1.11),new T.MeshStandardMaterial({map:paper,color:0xe3ad68,emissiveMap:paper,emissive:0xff931f,emissiveIntensity:2.25,roughness:.98,side:T.DoubleSide}));screen.position.set(-.02,.92,.284);lantern.add(screen);const imprint=assets.cutoutPlane('bamboo_ink',.49);imprint.position.set(-.02,.92,.289);imprint.castShadow=false;lantern.add(imprint);}
 const scroll=objects.get('scroll'),inkMap=assets.graphicTexture('landscape_ink');
 if(scroll&&inkMap){const parchment=new T.Mesh(new T.PlaneGeometry(.80,1.20),new T.MeshStandardMaterial({map:inkMap,roughness:1,color:0xe7d0b1}));parchment.position.set(0,-.88,.052);scroll.add(parchment);}
 const jar=objects.get('jar');
 if(jar&&assets.graphicTexture('blue_botanical')){
  // 蓝描贴花随圆腹弧面落位，不再悬在器物前的一张平片上。
  jar.updateWorldMatrix(true,true);const geo=new T.PlaneGeometry(.37,.36,8,8),pos=geo.attributes.position;
  const origin=new T.Vector3(),end=new T.Vector3(),dir=new T.Vector3();
  for(let i=0;i<pos.count;i++){
   const x=pos.getX(i)+.025,y=pos.getY(i)+.415;
   jar.localToWorld(origin.set(x,y,.57));jar.localToWorld(end.set(x,y,0));dir.subVectors(end,origin).normalize();contactRay.set(origin,dir);
   const hit=contactRay.intersectObject(jar,true)[0];const z=hit?jar.worldToLocal(hit.point.clone()).z+.0025:.21;
   pos.setXYZ(i,x,y,z);
  }
  geo.computeVertexNormals();const dec=new T.Mesh(geo,assets.cutoutMaterial('blue_botanical',{color:0x7886a5,roughness:.83}));dec.receiveShadow=true;jar.add(dec);
 }
 if(assets.graphicTexture('pot_floral')){const dec=assets.cutoutPlane('pot_floral',.22);dec.position.set(3.75,tableAt(3.75,-1.18)+.22,-.934);dec.rotation.y=-.10;dec.castShadow=false;scene.add(dec);}
 // 外墙的透光窗格贴在实际立面上；不在雨里留悬浮光点。
 const exterior=objects.get(ASSET_SPECS.hall.ready?'hall':'wing');exterior?.updateWorldMatrix(true,true);
 const balconyRay=new T.Raycaster(),outward=v(0,0,-1),litPaper=assets.colorTextureOf('paper');
 for(const [x,y,size,glow] of [[6.30,1.64,.22,2.95],[8.22,1.50,.19,2.28],[2.93,.68,.16,1.75]]){
  balconyRay.set(v(x,y,-7.70),outward);const hit=exterior?balconyRay.intersectObject(exterior,true)[0]:null;
  if(!hit||hit.distance>8.1)continue;
  const window=new T.Mesh(new T.BoxGeometry(size*.70,size,.027),new T.MeshStandardMaterial({map:litPaper,emissiveMap:litPaper,color:0xd4985b,emissive:0xff932e,emissiveIntensity:glow,roughness:.92}));
  window.position.copy(hit.point);window.position.z+=.016;scene.add(window);
 }
 for(const [x,y,z,hue,power,reach] of [[6.10,1.56,-8.84,0xffa654,3.6,2.7],[2.93,.64,-12.65,0xf7c381,1.9,2.45]]){
  const light=new T.PointLight(hue,power,reach,2);light.position.set(x,y,z);scene.add(light);
 }
 const rack=await prop('rack',2.66,-1.12,-.30,.94);rack.updateWorldMatrix(true,true);
 const tips=[];const metal=new T.MeshStandardMaterial({color:0xaba8a4,metalness:.83,roughness:.3});
 for(let i=0;i<6;i++){
  const id=i===5?'stamp_broad':'stamp_fine';const x=(i-2.5)*.293;const q=rack.localToWorld(v(x,.145,0));const o=await place(id,q.x,q.y,q.z,rack.rotation.y,.91);
  const height=assets.actualSize(id)[1]||.72;o.scale.y=(.65-(i%3)*.024)/height;o.userData.hitHeight=height*o.scale.y;
  let shape=null;
  if(i===1)shape=new T.BoxGeometry(.113,.048,.152);
  if(i===2)shape=new T.CylinderGeometry(.083,.086,.052,18);
  if(i===3)shape=new T.CylinderGeometry(.012,.085,.13,7);
  if(i===4){const s=new T.Shape();s.moveTo(0,.115);s.quadraticCurveTo(.14,-.06,0,-.081);s.quadraticCurveTo(-.14,-.06,0,.115);const h=new T.Path();h.absellipse(0,-.009,.041,.051,0,Math.PI*2,true,0);s.holes.push(h);shape=new T.ExtrudeGeometry(s,{depth:.027,bevelSize:.003,bevelThickness:.002,steps:1,bevelSegments:1});shape.rotateX(-Math.PI/2);}
  if(shape){
   const a=new T.Mesh(shape,metal);
   a.position.y=height-.013+(i===3?.034:0);a.castShadow=true;o.add(a);
   shape.computeBoundingBox();
   o.userData.hitHeight=Math.max(height,a.position.y+shape.boundingBox.max.y)*o.scale.y;
  }
  tips.push(o);
 }
 const [sponge,knife,mallet,brush,cloth]=await Promise.all([
  prop('sponge',-1.23,1.84,.38,1.06),prop('knife',2.21,.69,-3.09,1.04),prop('mallet',3.03,.39,-2.88,1.04),
  prop('dye_brush',-1.28,-1.54,1.35),prop('cloth',-2.42,1.86,.16,.91)]);
 const rain=createCourtyardRain({intensity:.32});rain.position.set(3.8,2.65,-8.79);scene.add(rain);
 let env=null;
 try{env=assets.captureEnvironmentOnce(scene,renderer,{position:[.2,2.2,.9],exclude:[rain]});}catch(e){console.warn(e);}
 metal.envMap=env;metal.envMapIntensity=.54;
 const glass=glassShader(T,{paneSize:[3.46,2.67],environmentMap:env,transparency:.955,rainIntensity:.68,reflectionStrength:.26});
 const pane=new T.Mesh(new T.PlaneGeometry(3.46,2.67),glass.material);pane.position.set(2.39,2.512,-2.77);scene.add(pane);
 const all=[sponge,knife,mallet,brush,cloth,...tips];
 const base=new Map(all.map(o=>[o,{p:o.position.clone(),q:o.quaternion.clone(),s:o.scale.clone()}]));
 // 接触点使用生成模型在底面中心对齐后的局部坐标。染笔的刷毛实际在 -Z 端。
 const edge=v(-.069,.088,.777), bristles=v(0,.034,-.485), head=v(.044,.031,.778);
 const contact=v(0,0,0);
 const handheld=[sponge,knife,brush,cloth];
 const returning=new Map();
 function placeAt(o,point,local,lift){
  o.position.copy(point);
  if(local)o.position.sub(contact.copy(local).multiply(o.scale).applyQuaternion(o.quaternion));
  o.position.y+=lift;
 }
 function carry(o,pose,down,aim){
  const lift=down ? .003 : .078;
  if(o===knife){
   o.scale.setScalar(.74);
   o.rotation.set(.56,-2.42+aim*.45,0,'YXZ');
   placeAt(o,pose,edge,lift);
  }else if(o===brush){
   o.rotation.set(-.80,.65+aim*.58,0,'YXZ');
   placeAt(o,pose,bristles,lift);
  }else{
   o.scale.copy(base.get(o).s).multiplyScalar(o===cloth ? .46 : .82);
   o.scale.y*=down ? .58 : .82;
   o.rotation.set(0,.24+aim*.45,0);
   placeAt(o,pose,null,lift);
  }
 }
 function dock(o,dt){
  const b=base.get(o),state=returning.get(o);
  if(!state)return;
  if(!state.p){
   state.p=o.position.clone();state.q=o.quaternion.clone();state.s=o.scale.clone();
  }
  state.age+=dt;
  const t=T.MathUtils.smoothstep(state.age,0,.22);
  o.position.lerpVectors(state.p,b.p,t);
  o.position.y+=.88*t*(1-t);
  o.quaternion.slerpQuaternions(state.q,b.q,t);
  o.scale.lerpVectors(state.s,b.s,t);
  if(t===1)returning.delete(o);
 }
 let lastTip=null;
 function stampMotion(hit){
  const tip=hit&&tips[hit.which];
  if(lastTip&&lastTip!==tip){
   for(const o of [lastTip,mallet]){
    const b=base.get(o);o.position.copy(b.p);o.quaternion.copy(b.q);
   }
  }
  lastTip=tip;
  if(!tip)return;
  const {age,at}=hit;
  // 在落印的 .108 秒处准确接触；按动画时间计算，低帧率时也不会落在光标旁边。
  const plunge=age<.108?T.MathUtils.smootherstep(age,.046,.108):1-T.MathUtils.smoothstep(age,.145,.255);
  const lift=1-plunge, flight=1-T.MathUtils.smoothstep(age,0,.075)+T.MathUtils.smoothstep(age,.28,.51);
  const height=tip.userData.hitHeight;
  tip.rotation.set(0,0,Math.PI);
  placeAt(tip,at,null,height+.13*lift);
  mallet.rotation.set(.28-.40*lift,-2.52,-.15,'YXZ');
  placeAt(mallet,at,head,height+.49*lift);
  for(const o of [tip,mallet]){
   const b=base.get(o);
   o.position.lerp(b.p,flight);
   o.position.y+=1.6*flight*(1-flight);
   o.quaternion.slerp(b.q,flight);
  }
 }
 function tools(dt,stage,pose,down,which,hit,aim=0){
  const active=stage===1?sponge:stage===3?knife:stage===5?brush:stage===6?cloth:null;
  for(const o of handheld){
   if(o===active&&pose){
    // 接触中直接跟随皮面，不对刀尖和笔尖再做一次滞后插值。
    carry(o,pose,down,aim);
    if(!returning.has(o)||returning.get(o).p)returning.set(o,{age:0});
   }else dock(o,dt);
  }
  stampMotion(stage===4?hit:null);
 }
 return {tools,pane,glass,env,rain,room,sky,rack,tips,base,knife,restSurface,update(dt){glass.update(dt);assets.updateWind(dt);},pickStamp(raycaster){return raycaster.intersectObjects(tips,true).map(hit=>tips.findIndex(o=>{for(let p=hit.object;p;p=p.parent)if(p===o)return true;return false;})).find(i=>i>=0);}};
}
