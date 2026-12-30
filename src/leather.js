import * as T from 'three';
import {assets} from '../runtime/asset-runtime.js';
import {create as leatherShader} from './scene/working_leather.c0c70b41f7ce24d1.1d4d6a5e.artisan.js';
import {sampleMotif} from './motifs.js';
export const W=900,H=600, SW=3.63, SD=2.42;
const clamp=(n,a=0,b=1)=>Math.max(a,Math.min(b,n));
// 润皮、上油共用笔触衰减表，避免快速滑动时逐像素重复求幂。
const falloff=Uint8Array.from({length:8193},(_,i)=>Math.round(255*(1-(i/8192)**2)**1.7));

// 用刻线的采样点围出要吃色的部位。卷草、绳结和云尾的两条线要反向拼接，
// 不能逐条闭合，否则染料会盖住叶间的空白或填满绳结中间的孔。
function motifMask(idx,lines){
 const mask=new Uint8Array(W*H);
 const pt=(x,y)=>({x:x*W/1000,y:y*H/640});
 function fill(points,strength){
  const rows=[];
  let a=points.at(-1);
  for(const b of points){
   for(let y=Math.ceil(Math.min(a.y,b.y));y<Math.max(a.y,b.y);y++){
    (rows[y]??=[]).push(Math.round(a.x+(b.x-a.x)*(y-a.y)/(b.y-a.y)));
   }
   a=b;
  }
  rows.forEach((xs,y)=>{
   xs.sort((a,b)=>a-b);
   for(let i=1;i<xs.length;i+=2)mask.fill(strength,y*W+xs[i-1],y*W+xs[i]);
  });
 }
 const band=(a,b,strength)=>fill([...lines[a],...lines[b].slice().reverse()],strength);
 if(idx===0){
  fill(lines[0],232);
  fill([...lines[1],pt(321,246),pt(267,256)],213);
  fill([...lines[2],pt(590,229),pt(527,228)],190);
  // 右边的云带和卷起的云梢共用一条线，分开着深浅两道色。
  const bend=lines[3].findIndex(p=>p.x>=lines[4][0].x&&p.y>=lines[4][0].y-2);
  fill([...lines[3].slice(0,bend+1),...lines[4]],241);
  fill([...lines[3].slice(bend),pt(865,301),pt(893,308)],193);
  band(5,6,236);
  fill([...lines[7],pt(450,451),pt(566,472),pt(657,479)],182);
  fill(lines[8],208);
 }else if(idx===1){
  band(0,1,238);
  for(let i=2;i<lines.length;i++)fill(lines[i],i%2?201:233);
 }else{
  // 欠压的绳段先铺浅色，交叠处按上层绳带的走向覆盖。
  const under=(x,y,u,v)=>fill([pt(x,y),pt(u,y),pt(u,v),pt(x,v)],157);
  under(352,285,380,350);under(620,235,648,350);
  under(440,235,468,286);under(532,235,560,415);
  under(300,342,701,370);under(390,484,446,512);under(554,484,600,512);
  for(const [a,b] of [[0,1],[2,3],[6,7],[8,9],[10,11],[12,14],[13,15],[16,17],[4,5]])band(a,b,a%4?208:241);
 }
 // 软化染料边缘，只在选纹样时算一次。
 const softened=new Uint8Array(mask.length),r=idx===0?5:3,span=2*r+1;
 for(let y=0;y<H;y++){
  let sum=0;
  for(let p=y*W+r+1;p<(y+1)*W-r;p++){
   sum+=mask[p+r]-mask[p-r-1];
   softened[p]=Math.round(sum/span);
  }
 }
 for(let x=0;x<W;x++){
  let sum=0;
  for(let p=x+(r+1)*W;p<mask.length-r*W;p+=W){
   sum+=softened[p+r*W]-softened[p-(r+1)*W];
   if(!sum)continue;
   const y=Math.floor(p/W);
   const wash=.96+.047*Math.sin(.032*x+.017*y)+.05*Math.sin(.055*y+.034*x);
   mask[p]=Math.min(255,Math.round(sum/span*wash));
  }
 }
 return mask;
}
export function createLeather(scene,environmentMap,restSurface=.989){
 const y0=restSurface+.028,z0=.22;
 const data=new Uint8Array(W*H*4), ink=new Uint8Array(data.length);
 const texture=(buffer)=>{const t=new T.DataTexture(buffer,W,H,T.RGBAFormat);t.minFilter=t.magFilter=T.LinearFilter;t.needsUpdate=true;return t;};
 const workMap=texture(data),dyeMap=texture(ink);dyeMap.colorSpace=T.SRGBColorSpace;
 const look=leatherShader(T,{workMap,dyeMap,environmentMap,baseTint:0xa16c42,grainScale:169,grainStrength:1.09,depthStrength:1.24,guideStrength:2.04,dyeStrength:.99,oilStrength:.86});
 look.material.envMapIntensity=.26;
 const grain=assets.dataTextureOf('grain');const macro=assets.colorTextureOf('hide_macro');
 const showcase={value:0}, lampGlow={value:0}, contactUV={value:new T.Vector2(-1,-1)};
 const compile=look.material.onBeforeCompile;
 look.material.onBeforeCompile=(s)=>{compile(s);Object.assign(s.uniforms,{lampGlow,showcase,contactUV,macro:{value:macro},realGrain:{value:grain}});s.fragmentShader='uniform float lampGlow,showcase; uniform vec2 contactUV; uniform sampler2D macro,realGrain;\n'+s.fragmentShader;
 s.fragmentShader=s.fragmentShader.replace('#include <emissivemap_fragment>',`#include <emissivemap_fragment>
 float glowOffset=(length((leatherUv-contactUV)*vec2(1.5,1.0))-.09)*25.;
 totalEmissiveRadiance+=vec3(.16,.072,.024)*lampGlow*exp(-glowOffset*glowOffset)*wet;
 totalEmissiveRadiance+=vec3(.58,.32,.10)*smoothstep(.04,.65,state.g);`);
 // The upright piece faces away from the work light. Compensate without washing out the cuts.
 s.fragmentShader=s.fragmentShader.replace('ink.rgb,clamp(ink.a','ink.rgb*1.42,clamp(ink.a');
 let detail='diffuseColor.rgb *= 1. + 1.32 * showcase;';
 if(macro)detail+=`vec3 saddle=texture2D(macro,leatherUv*vec2(1.27,1.04)+vec2(.11,.21)).rgb; float fleck=dot(saddle,vec3(.32,.49,.19)); diffuseColor.rgb*=mix(vec3(.85,.84,.84),vec3(1.12,1.14,1.08),smoothstep(.045,.29,fleck));`;
 if(grain)detail+=`float pore=texture2D(realGrain,leatherUv*vec2(5.8,4.3)).r; diffuseColor.rgb*=1.+(pore-.66)*mix(.22,.10,oil);`;
 s.fragmentShader=s.fragmentShader.replace('#include <roughnessmap_fragment>',detail+'\n#include <roughnessmap_fragment>');
 s.fragmentShader=s.fragmentShader.replace('-.55*grain*grainSlope','-(.33-.23*oil)*grain*grainSlope');
 s.fragmentShader=s.fragmentShader.replace('0.30,0.95);','0.30,0.95); roughnessFactor=max(roughnessFactor,mix(.75,.58,oil)-.035*core);');
 s.fragmentShader=s.fragmentShader.replace('diffuseColor.rgb*=1.+rim*vec3(.58,.35,.14);','diffuseColor.rgb*=1.+(rim*.80+max(0.,dot(cutSlope,vec2(.46,.29)))*.22)*vec3(.78,.48,.20);');};
 look.material.customProgramCacheKey=()=> 'workshop-leather-v4';
 const root=new T.Group();scene.add(root);
 const g=new T.PlaneGeometry(SW,SD);g.rotateX(-Math.PI/2);const u=g.getAttribute('uv');for(let i=0;i<u.count;i++)u.setY(i,1-u.getY(i));
 const face=new T.Mesh(g,look.material);face.receiveShadow=false;root.add(face);
 const side=new T.MeshStandardMaterial({color:0x86512c,roughness:.84});
 const back=new T.MeshStandardMaterial({color:0x9b6b4e,roughness:.99,map:assets.colorTextureOf('flesh')});
 const pos=[],index=[];for(const [y,b] of [[-.0006,0],[-.008,.007],[-.022,.007],[-.027,.001]])for(const [sx,sz] of [[-1,1],[1,1],[1,-1],[-1,-1]])pos.push(sx*(SW/2+b),y,sz*(SD/2+b));
 for(let row=0;row<3;row++)for(let i=0;i<4;i++){const a=row*4+i,b=row*4+(i+1)%4;index.push(a,a+4,b,b,a+4,b+4);}
 const ring=new T.BufferGeometry();ring.setAttribute('position',new T.Float32BufferAttribute(pos,3));ring.setIndex(index);const edge=new T.Mesh(ring.toNonIndexed(),side);edge.geometry.computeVertexNormals();edge.receiveShadow=true;edge.castShadow=true;root.add(edge);
 const backGeo=new T.PlaneGeometry(SW,SD);backGeo.rotateX(Math.PI/2);const underside=new T.Mesh(backGeo,back);underside.position.y=-.027;underside.receiveShadow=true;underside.castShadow=false;root.add(underside);
 root.position.set(.07,y0,z0);root.rotation.y=-.084;
 let dirty=false,inkDirty=false,wetCount=0,oilCount=0;
 let lines=[],lineLeft=[],total=0,remaining=0,lock=null,carvePrev=null,snapPoint=null;
 let wetFade=-1,oilFade=-1,guideDirty=false;const blooms=[];
 let washMask=null,washColor=null,washPosition=0;
 function paint(x,y,r,fn){
  for(let j=Math.max(0,Math.ceil(y-r));j<=Math.min(H-1,Math.floor(y+r));j++)for(let i=Math.max(0,Math.ceil(x-r));i<=Math.min(W-1,Math.floor(x+r));i++){
   const dx=(i-x)/r,dy=(j-y)/r,s=dx*dx+dy*dy;if(s<1)fn((j*W+i)*4,s,dx,dy,i,j);
  }
 }
 function dab(chan,x,y,r,power=1){dirty=true;paint(x,y,r,(p,s)=>{const a=Math.round(255*power*(1-s)**.68);if(a>data[p+chan])data[p+chan]=a;});}
 function spread(chan,x,y,r){paint(x,y,r,(p,s)=>{
  const v=falloff[Math.round(s*8192)],old=data[p+chan];if(v<=old)return;
  dirty=true;data[p+chan]=v;if(old<105&&v>=105){if(chan===0)wetCount++;else oilCount++;}
 });}
 function traceSegment(a,b,chan,r,amount=1){const n=Math.max(1,Math.ceil(Math.hypot(b.x-a.x,b.y-a.y)/(r*.6)));for(let i=0;i<=n;i++){const f=i/n;dab(chan,a.x+(b.x-a.x)*f,a.y+(b.y-a.y)*f,r,amount);}}
 function drawGuides(){
  dirty=true;
  for(let p=1;p<data.length;p+=4)data[p]=0;
  for(const line of lines)for(const p of line)if(!p.done)dab(1,p.x,p.y,3.5,.8);
 }
 function mark(k,i){
  const q=lines[k][i];
  if(q.done)return;
  q.done=true;
  lineLeft[k]--;
  remaining--;
  dab(2,q.x,q.y,4.4,.95);
  guideDirty=true;
 }
 function setMotif(idx,demo=false){
  endCut();
  if(lines.length)for(let p=2;p<data.length;p+=4)data[p]=0;
  if(lines.length){ink.fill(0);inkDirty=true;blooms.length=0;}
  lines=sampleMotif(idx,W,H);
  washMask=demo?null:motifMask(idx,lines);
  washColor=null;washPosition=0;
  lineLeft=lines.map(line=>line.length);
  total=remaining=lineLeft.reduce((n,count)=>n+count,0);
  if(demo)for(const k of [2,3,4,6])lines[k].forEach((p,i)=>{
   if(k!==2||p.x>=480)mark(k,i);
  });
  drawGuides();
  guideDirty=false;
 }
 function reset(demo=false){
  data.fill(0);ink.fill(0);blooms.length=0;dirty=inkDirty=true;
  wetCount=oilCount=0;wetFade=oilFade=-1;
  lines=[];lineLeft=[];total=remaining=0;endCut();guideDirty=false;
  washMask=washColor=null;washPosition=0;
  if(demo)setMotif(0,true);
 }
 function endCut(){lock=null;carvePrev=null;snapPoint=null;}
 function carveProgress(){return total?1-remaining/total:0;}
 function nextGuide(){
  const k=lineLeft.findIndex(count=>count>0);
  if(k<0)return null;
  const i=lines[k].findIndex(q=>!q.done),{x,y}=lines[k][i];
  return {x,y,k,i};
 }
 // 交叉处略偏向正在刻的笔画，但只要靠近另一条未刻引线就能换线。
 // 已完成的笔画仍用于判断是否偏刀，不再抢占落刀点。
 function nearest(p){
  let distance2=Infinity,score=Infinity,hit=null;
  for(let k=0;k<lines.length;k++){
   const line=lines[k];
   for(let i=0;i<line.length;i++){
    const q=line[i],d2=(q.x-p.x)**2+(q.y-p.y)**2;
    if(d2<distance2)distance2=d2;
    if(!lineLeft[k]||d2>42*42)continue;
    const cost=d2+(q.done?144:0)+(k===lock?0:81);
    if(cost<score){score=cost;hit={k,i,d2};}
   }
  }
  // 不因重复走过一条已刻的线而自动描出平行的另一条线。
  if(hit&&Math.sqrt(hit.d2)>Math.sqrt(distance2)+16)hit=null;
  return {hit,distance2};
 }
 function carve(p,preferred=null,preferredIndex=null){
  if(!remaining)return {};
  let k=preferred,i=preferredIndex;
  if(k===null){
   const {hit,distance2}=nearest(p);
   if(!hit){
    // 以实际位移判断偏刀，同一手势在不同触摸采样率下表现一致。
    const a=snapPoint;
    if(a&&distance2>62*62){
     const mag=Math.hypot(p.x-a.x,p.y-a.y);
     const b={x:clamp(a.x+(p.x-a.x)*37/mag,7,W-7),y:clamp(a.y+(p.y-a.y)*37/mag,7,H-7)};
     traceSegment(a,b,2,3.5,.88);endCut();
     return {stray:{a,b}};
    }
    if(distance2>42*42)carvePrev=null;
    else endCut();
    return {};
   }
   ({k,i}=hit);
  }
  const line=lines[k],q=line?.[i];
  if(!q)return {};
  const before=remaining;
  const prev=k===lock&&carvePrev!==null&&Math.abs(i-carvePrev)<22?carvePrev:i;
  // 每个采样点约 3 个纹理像素。让刀沿线覆盖短短一段，补齐两侧小断口。
  let lo=Math.max(0,Math.min(i,prev)-4),hi=Math.min(line.length-1,Math.max(i,prev)+4);
  for(let j=lo-1;j>=0&&j>=lo-9;j--)if(line[j].done){lo=j;break;}
  for(let j=hi+1;j<line.length&&j<=hi+9;j++)if(line[j].done){hi=j;break;}
  if(lo<=7)lo=0;
  if(hi>=line.length-8)hi=line.length-1;
  for(let j=lo;j<=hi;j++)mark(k,j);
  const changed=remaining<before;
  if(changed&&lineLeft[k]<=Math.min(14,Math.ceil(line.length*.08))){
   for(let j=0;j<line.length;j++)mark(k,j);
  }
  if(!lineLeft[k])endCut();
  else{snapPoint=changed||(k===lock&&snapPoint)?q:null;lock=k;carvePrev=i;}
  const q1=line[Math.max(0,i-2)],q2=line[Math.min(line.length-1,i+2)];
  return {changed,point:q,tangent:{x:q2.x-q1.x,y:q2.y-q1.y}};
 }
 function leaf({a,b}){
  const vx=b.x-a.x,vy=b.y-a.y,len=Math.hypot(vx,vy)||1,nx=-vy/len,ny=vx/len;
  for(const side of [-1,1]){let q=a;for(let i=1;i<=30;i++){const t=i/30,s=Math.sin(t*Math.PI)*len*.37*side;const p={x:a.x+vx*t+nx*s,y:a.y+vy*t+ny*s};traceSegment(q,p,2,3,.88);q=p;}}
  for(const t of [.3,.51,.7])for(const side of [-1,1]){const x=a.x+vx*t,y=a.y+vy*t;traceSegment({x,y},{x:x+vx*.12+nx*len*.21*side,y:y+vy*.12+ny*len*.21*side},2,1.45,.68);}
 }
 function stamp(p,k){
  dirty=true;const R=[18,17,17,18,18,25,40][k];paint(p.x,p.y,R,(i,s,x,y)=>{
   let z=0;
   if(k===0){z=clamp((.74-Math.max(Math.abs(x),Math.abs(y)))*8)*(.6+.32*Math.sin(44*x+39*y)**2*Math.sin(42*y-35*x)**2);}
   if(k===1)z=clamp((1-Math.max(Math.abs(x)*1.19,Math.abs(y)*3.5))*4)*.88;
   if(k===2)z=clamp((1-s)*1.5)*(.24+.65*Math.sin(33*x)**4*Math.sin(32*y+.9)**4);
   if(k===3)z=clamp((1-Math.abs(y)-Math.abs(x)*2.4)*4)*(.59+.37*Math.cos(26*x)**2);
   if(k===4){const shape=Math.hypot(x*(1.24-.52*y),y*1.22);z=clamp(1-Math.abs(shape-.64)*8)*.94;}
   if(k===5)z=clamp((1-Math.max(Math.abs(x)*1.2,Math.abs(y-.35*x*x)*2.2))*3)*(.68+.24*(y+.5));
   if(k===6){
    // 五瓣梅花印：瓣缘压深，瓣心浅，五粒花药围着花蕊。
    const radius=Math.sqrt(s),angle=Math.atan2(x,-y)*5;
    const local=Math.atan2(Math.sin(angle),Math.cos(angle))/5;
    const u=radius*Math.sin(local),v=radius*Math.cos(local);
    const edge=Math.hypot(u/(.21+.21*v),(v-.53)/.43);
    const petal=clamp((1-edge)*10)*(.18+.74*clamp((edge-.57)*3.5));
    const pistil=clamp((.155-radius)*32)*.89;
    const dots=clamp((.071-Math.hypot(u,v-.25))*31)*.95;
    const vein=clamp(1-Math.abs(u)*35)*clamp((.62-v)*5)*.42;
    z=Math.max(petal,pistil,dots,vein);
   }
   data[i+2]=Math.max(data[i+2],Math.round(255*z));
  });
 }
 function pigment(p,col,r,weight){
  const ox=p.x,oy=p.y;
  paint(ox,oy,r,(i,s,x,y,px,py)=>{
   const depth=data[i+2]/255;
   const indexA=Math.round(oy+(py-oy)*.35)*W+Math.round(ox+(px-ox)*.35);
   const indexB=Math.round(oy+(py-oy)*.68)*W+Math.round(ox+(px-ox)*.68);
   const barrier=data[indexA*4+2]>130||data[indexB*4+2]>130;
   const a=(1-s)**1.9*weight*(1-.68*depth)*(barrier?.28:1);if(a<.009)return;
   const old=ink[i+3]/255,sum=old+(1-old)*a,blend=a/Math.max(.001,old+a);
   for(let k=0;k<3;k++)ink[i+k]=Math.round(ink[i+k]*(1-blend)+col[k]*blend);
   ink[i+3]=Math.min(213,Math.round(sum*255));
  });inkDirty=true;
 }
 function dye(p,color,bloom){washColor=null;const n=parseInt(color.slice(1),16),col=[n>>16,(n>>8)&255,n&255];pigment(p,col,41,.40);if(bloom){if(blooms.length>23)blooms.shift();blooms.push({p,col,age:0,stage:0});}}
 function tintMotif(color,t=1){
  if(!washMask)return;
  t=clamp(t);
  if(color!==washColor||t<washPosition){
   washColor=color;washPosition=0;blooms.length=0;
  }
  if(t===washPosition)return;
  const n=parseInt(color.slice(1),16);
  const red=n>>16,green=(n>>8)&255,blue=n&255;
  // 仅重算本帧经过的窄带；选色变化时从上一层染料平滑过渡。
  const width=64,travel=W+width+56;
  for(let y=0;y<H;y++){
   const shift=28+19*Math.sin(.031*y)+8*Math.sin(.097*y);
   const start=travel*washPosition-width-shift,end=travel*t-shift;
   const right=Math.min(W,Math.ceil(end));
   for(let x=Math.max(0,Math.floor(start));x<right;x++){
    const j=y*W+x,amount=washMask[j];
    if(!amount)continue;
    const i=j*4,alpha=Math.round(amount*(1-.79*data[i+2]/255));
    const f=clamp((end-x)/width);
    const a=f*f*(3-2*f);
    const shade=1+.075*Math.sin(.027*x+.021*y)+.043*Math.sin(.079*y-.035*x);
    const k=ink[i+3]?a:1;
    ink[i]=Math.round(ink[i]*(1-k)+Math.min(255,red*shade)*k);
    ink[i+1]=Math.round(ink[i+1]*(1-k)+Math.min(255,green*shade)*k);
    ink[i+2]=Math.round(ink[i+2]*(1-k)+Math.min(255,blue*shade)*k);
    ink[i+3]=Math.round(ink[i+3]*(1-a)+alpha*a);
   }
  }
  washPosition=t;inkDirty=true;
 }
 function update(dt){
  if(guideDirty){drawGuides();guideDirty=false;}
  for(let i=blooms.length-1;i>=0;i--){const b=blooms[i];b.age+=dt;if(b.age>(b.stage+1)*.16){pigment(b.p,b.col,45+b.stage*9,.11);if(++b.stage===3)blooms.splice(i,1);}}
  for(const chan of [0,3]){let now=chan===0?wetFade:oilFade;if(now>=0&&now<1){now=Math.min(now+dt*1.05,1);const min=Math.round((chan===0?204:255)*now);for(let p=chan;p<data.length;p+=4){if(data[p]<min)data[p]=min;}dirty=true;if(chan===0)wetFade=now;else oilFade=now;}}
  if(dirty){workMap.needsUpdate=true;dirty=false;}if(inkDirty){dyeMap.needsUpdate=true;inkDirty=false;}
 }
 function point(p){return root.localToWorld(new T.Vector3((p.x/W-.5)*SW,0,(p.y/H-.5)*SD));}
 function show(t,turn){showcase.value=t;root.position.set(.07,y0+1.32*t,z0+.43*t);root.rotation.order='YXZ';root.rotation.set(1.16*t,-.084*(1-t)+turn,-.016*t);root.updateMatrixWorld();}
 reset(true);
 return {root,face,reset,setMotif,carve,carveProgress,nextGuide,endCut,leaf,stamp,dye,tintMotif,spread,update,point,show,look,side,back,guideIndex:()=>lines,
  glow(p,a){if(p)contactUV.value.set(p.x/W,p.y/H);lampGlow.value=a;},
  wet(){return wetCount/(W*H);},oil(){return oilCount/(W*H);},complete(){return lines.length>0&&remaining===0;},
  settleWet(){if(wetFade<0)wetFade=0;},settleOil(){if(oilFade<0)oilFade=0;},
  tint(c){look.material.color.set(c);side.color.copy(look.material.color).multiplyScalar(.66);back.color.copy(look.material.color).multiplyScalar(.78);}};
}
