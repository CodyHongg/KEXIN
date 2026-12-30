import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';
const local=path=>pathToFileURL(resolve(path)).href;
const T=await import(local('vendor/three/three.module.js'));
const {create:leatherShader}=await import(local('src/scene/working_leather.c0c70b41f7ce24d1.1d4d6a5e.artisan.js'));
const {sampleMotif}=await import(local('src/motifs.js'));
const assets={dataTextureOf(){return null},colorTextureOf(){return null}};
globalThis.document={createElementNS(){
 let pts, length;
 function add(x,y){let q=pts.at(-1);if(q)length+=Math.hypot(x-q.x,y-q.y);pts.push({x,y,t:length})}
 return {
  setAttribute(attr,d){
   assert.equal(attr,'d');pts=[];length=0;
   const tokens=d.match(/[A-Z]|\d+(?:\.\d+)?/g);const n=()=>+tokens.shift();
   while(tokens.length){
    const c=tokens.shift();const q=pts.at(-1);
    switch(c){
     case 'M':case 'L':add(n(),n());break;
     case 'H':add(n(),q.y);break;
     case 'V':add(q.x,n());break;
     case 'Q':{
      const a=n(),b=n(),x=n(),y=n();
      for(let j=1;j<=128;j++){const t=j/128,s=1-t;add(s*s*q.x+2*s*t*a+t*t*x,s*s*q.y+2*s*t*b+t*t*y)}
      break;}
     case 'C':{
      const a=n(),b=n(),u=n(),v=n(),x=n(),y=n();
      for(let j=1;j<=128;j++){const t=j/128,s=1-t;add(s**3*q.x+3*s*s*t*a+3*s*t*t*u+t**3*x,s**3*q.y+3*s*s*t*b+3*s*t*t*v+t**3*y)}
      break;}
     case 'Z':if(Math.hypot(q.x-pts[0].x,q.y-pts[0].y)>0)add(pts[0].x,pts[0].y);break;
     default:throw Error('unknown SVG token '+c);
    }
   }
  },
  getTotalLength(){return length},
  getPointAtLength(t){
   if(t<=0)return pts[0];
   if(t>=length)return pts.at(-1);
   const i=pts.findIndex(q=>q.t>=t),a=pts[i-1],b=pts[i],f=(t-a.t)/(b.t-a.t);return {x:a.x+f*(b.x-a.x),y:a.y+f*(b.y-a.y)};
  }
 }
}};
let code=readFileSync(process.argv[2]||'src/leather.js','utf8').replace(/^import .*$/gm,'').replaceAll('export ','');
const {createLeather,W,H}=Function('T','assets','leatherShader','sampleMotif',code+'\nreturn {createLeather,W,H};')(T,assets,leatherShader,sampleMotif);
const sheet=createLeather(new T.Scene(),null);
const shader={...T.ShaderLib.standard,uniforms:{}};
sheet.look.material.onBeforeCompile(shader);
const work=shader.uniforms.work.value.image.data;
const ink=shader.uniforms.dye.value.image.data;
if(sheet.nextGuide){
 assert.ok(shader.fragmentShader.includes('smoothstep(.04,.65,state.g)'));
 assert.ok(shader.fragmentShader.includes('vec4 state=vec4(0.)'));
 sheet.reset();
 assert.equal(sheet.carveProgress(),0);
 assert.equal(sheet.nextGuide(),null);
 assert.equal(sheet.complete(),false);
 assert.equal(work.some(v=>v),false);
 for(let c of [0,3]){
   for(let y=30;y<H;y+=80)for(let x=30;x<W;x+=80)sheet.spread(c,x,y,88);
   const frac=(c?sheet.oil():sheet.wet());
   assert.ok(frac>.98&&frac<=1);
   for(let i=0;i<5;i++)sheet.spread(c,30,30,88);
   assert.equal(c?sheet.oil():sheet.wet(),frac);
 }
 sheet.reset();sheet.setMotif(2);
 assert.deepEqual(sheet.carve({x:5,y:5}),{});
 assert.ok(sheet.carve(sheet.nextGuide()).changed);
 const stray=sheet.carve({x:10,y:10}).stray;assert.ok(stray);
 sheet.leaf(stray);
 for(let k=0;k<6;k++)sheet.stamp({x:50+80*k,y:25},k);
 sheet.dye({x:200,y:200},'#ac307f',true);sheet.update(.17);assert.ok(ink.some(v=>v>0));
 sheet.reset();assert.ok(!ink.some(v=>v));
}
const test=(idx,type,jitter=0)=>{
 sheet.reset();sheet.setMotif(idx);
 const lines=sheet.guideIndex();
 let strays=0,calls=0;
 function act(p,l=null,n=null){
  const before=sheet.carveProgress?.();const r=sheet.carve(p,l,n);calls++;
  if(sheet.carveProgress)assert.ok(sheet.carveProgress()>=before&&sheet.carveProgress()<=1);
  if(r.stray){sheet.leaf(r.stray);sheet.endCut();strays++}
 }
 const order=lines.map((_,i)=>i);
 if(type==='reverse')order.reverse();
 for(let k of order){
  const line=lines[k];let indices=line.map((_,i)=>i);
  if(type==='reverse')indices.reverse();
  const step=type==='keys'?12:type==='sparse'?9:1;
  for(let t=0;t<line.length;t+=step){
   const i=indices[t],p=line[i];
   if(type==='keys')act(p,k,i);
   else act({x:p.x+jitter*Math.sin(.12*t+17*k),y:p.y+jitter*Math.cos(.09*t+7*k)});
  }
  sheet.endCut();
 }
 sheet.update(.016);
 let leftover=lines.map(l=>l.filter(q=>!q.done).length),remaining=leftover.reduce((a,b)=>a+b,0);
 console.log(idx,type,jitter,'remaining',remaining,'strays',strays,'misses',leftover.join(','));
 if(sheet.carveProgress){
  assert.equal(sheet.complete(),remaining===0);
  assert.ok(Math.abs(sheet.carveProgress()-(1-remaining/lines.flat().length))<1e-8);
  if(!jitter)assert.ok(sheet.complete());
  assert.equal(strays,0);
  let fix=0;
  while(!sheet.complete()){
   const p=sheet.nextGuide();assert.ok(p);
   const before=sheet.carveProgress();
   act(p);sheet.endCut();assert.ok(sheet.carveProgress()>before);
   assert.ok(++fix<600);
  }
  sheet.update(.016);
  assert.equal(sheet.nextGuide(),null);
  assert.equal(sheet.carveProgress(),1);
  assert.equal(work.some((v,i)=>i%4===1&&v),false);
  for(const {x,y} of lines.flat())assert.ok(work[(Math.round(y)*W+Math.round(x))*4+2]>100);
 }
}
for(let idx=0;idx<3;idx++){
 for(let type of ['pointer','reverse','keys','sparse'])test(idx,type);
 for(let j of [8,15,24,35])test(idx,'pointer',j);
}
