// Section: factory
export const integrationNotes = `Apply material to an Author-owned mesh with nondegenerate UV0 over the working face. Fragment-only relief: no extra subdivision or world sampling bounds. Bind via inputs.workMap or inputs.textures.workMap, optionally inputs.dyeMap or inputs.textures.dyeMap. workMap is linear RGBA data with zero blank channels (including alpha), no premultiplication, clamp edges; dyeMap is straight-alpha color (tag sRGB for authored sRGB). Both sample raw UV0; align orientation at upload. Use result.setTextures(workMap,dyeMap) for replacement, texture.needsUpdate for brush uploads. Controls are result.controls uniform entries; material.color is the editable base tint. Enable receiveShadow on host as appropriate. No design is supplied by default.`;
export function create(THREE, inputs={}) {
 const u={work:{value:null},dye:{value:null},useWork:{value:false},useDye:{value:false}};
 for(const [key,val] of Object.entries({grainScale:320,grainStrength:1,depthStrength:1,guideStrength:1,wetStrength:1,oilStrength:1,dyeStrength:1})) u[key]={value:Number.isFinite(inputs[key])?inputs[key]:val};
 const material=new THREE.MeshStandardMaterial({color:inputs.baseTint??0xa86d42,roughness:0.69,metalness:0,envMap:inputs.environmentMap??null,envMapIntensity:0.42});
 material.name='Working leather';
 function setTextures(work,dye){u.work.value=work??null;u.dye.value=dye??null;u.useWork.value=!!work;u.useDye.value=!!dye;}
 setTextures(inputs.workMap??inputs.textures?.workMap,inputs.dyeMap??inputs.textures?.dyeMap);
 material.customProgramCacheKey=()=> 'working-leather-v1';
 material.onBeforeCompile=s=>{
 Object.assign(s.uniforms,u);
 s.vertexShader='varying vec2 leatherUv;\n'+s.vertexShader.replace('#include <uv_vertex>','#include <uv_vertex>\n leatherUv=uv;');
 s.fragmentShader=leatherFunctions+s.fragmentShader
 .replace('#include <color_fragment>', '#include <color_fragment>\n'+leatherColor)
 .replace('#include <roughnessmap_fragment>','#include <roughnessmap_fragment>\n roughnessFactor=clamp(roughnessFactor+0.065*(peb-0.5)-0.24*wet-0.19*oil-0.07*rim+0.06*core,0.30,0.95);')
 .replace('#include <normal_fragment_maps>','#include <normal_fragment_maps>\n'+leatherNormal);
 };
 return {group:new THREE.Group(),material,controls:u,setTextures,update(){},dispose(){material.dispose();}};
}


// Section: glsl
const leatherFunctions=`
varying vec2 leatherUv;
uniform sampler2D work,dye;
uniform bool useWork,useDye;
uniform float grainScale,grainStrength,depthStrength,guideStrength,wetStrength,oilStrength,dyeStrength;
vec2 lhash(vec2 p){ vec3 q=fract(p.xyx*vec3(.1031,.1030,.0973)); q+=dot(q,q.yzx+33.33); return fract((q.xx+q.yz)*q.zy); }
float leatherPebble(vec2 uv){
 vec2 p=uv*max(1.,grainScale)*vec2(1.,.88); vec2 i=floor(p), f=fract(p); float a=8.,b=8.;
 for(int y=-1;y<=1;y++) for(int x=-1;x<=1;x++){
 vec2 o=vec2(float(x),float(y)); vec2 d=o+.13+.74*lhash(i+o)-f; float r=dot(d,d); b=min(b,max(a,r));a=min(a,r);
 }
 float g=smoothstep(0.,.39,b-a)*(.93-.23*min(a,1.));
 float aa=1.-smoothstep(.34,1.25,max(length(dFdx(p)),length(dFdy(p))));
 return mix(.55,g,aa);
}
`;
const leatherColor=`
 vec4 state=vec4(0.); vec2 cutSlope=vec2(0.); float shoulder=0.;
 float ds=clamp(depthStrength,0.,4.);
 if(useWork){
  vec2 p=clamp(leatherUv,0.,1.); vec2 t=1./vec2(textureSize(work,0));
  state=texture2D(work,p);
  float l=texture2D(work,clamp(p-vec2(t.x,0.),0.,1.)).b;
  float r=texture2D(work,clamp(p+vec2(t.x,0.),0.,1.)).b;
  float b=texture2D(work,clamp(p-vec2(0.,t.y),0.,1.)).b;
  float h=texture2D(work,clamp(p+vec2(0.,t.y),0.,1.)).b;
  shoulder=max(0., max(max(l,r),max(b,h))-state.b);
  // Discrete slope of a depressed floor with a narrow rolled lip.
  float ll=texture2D(work,clamp(p-vec2(2.*t.x,0.),0.,1.)).b;
  float rr=texture2D(work,clamp(p+vec2(2.*t.x,0.),0.,1.)).b;
  float bb=texture2D(work,clamp(p-vec2(0.,2.*t.y),0.,1.)).b;
  float hh=texture2D(work,clamp(p+vec2(0.,2.*t.y),0.,1.)).b;
  vec2 lip=max(vec2(0.),max(state.bb,vec2(rr,hh))-vec2(r,h))
          -max(vec2(0.),max(state.bb,vec2(ll,bb))-vec2(l,b));
  cutSlope=ds*(-1.9*vec2(r-l,h-b)+.42*lip);
 }
 float wet=clamp(state.r*wetStrength,0.,1.), oil=clamp(state.a*oilStrength,0.,1.);
 float core=clamp(state.b*ds,0.,1.);
 float rim=clamp(shoulder*ds,0.,1.);
 float peb=leatherPebble(leatherUv);
 // Soft hide tone variation survives minification without a printed pattern.
 vec2 m=leatherUv*vec2(12.,10.); vec2 mi=floor(m), mf=fract(m);
 mf=mf*mf*(3.-2.*mf);
 float mottling=mix(mix(lhash(mi).x,lhash(mi+vec2(1,0)).x,mf.x),
                    mix(lhash(mi+vec2(0,1)).x,lhash(mi+vec2(1,1)).x,mf.x),mf.y)-.5;
 diffuseColor.rgb*=1.+mottling*vec3(.15,.19,.22);
 float grain=clamp(grainStrength,0.,3.)*(1.-.57*core)*(1.-.32*wet);
 if(useDye){vec4 ink=texture2D(dye,clamp(leatherUv,0.,1.));diffuseColor.rgb=mix(diffuseColor.rgb,ink.rgb,clamp(ink.a*dyeStrength,0.,1.));}
 diffuseColor.rgb*= (1.+(peb-.55)*.19*grain)*(1.-.22*wet)*(1.-.28*oil);
 diffuseColor.rgb*=1.-.19*clamp(state.g*guideStrength,0.,1.)*(1.-core);
 diffuseColor.rgb*=mix(vec3(1.),vec3(.30,.24,.19),smoothstep(0.,1.,core));
 diffuseColor.rgb*=1.+rim*vec3(.58,.35,.14);
`;
const leatherNormal=`
 vec3 ldX=dFdx(-vViewPosition),ldY=dFdy(-vViewPosition);
 vec2 luX=dFdx(leatherUv),luY=dFdy(leatherUv);
 vec3 lx=cross(ldY,normal),ly=cross(normal,ldX);
 vec3 lt=lx*luX.x+ly*luY.x,lb=lx*luX.y+ly*luY.y;
 float normUV=max(dot(lt,lt),dot(lb,lb));
 float det=dot(ldX,lx);
 vec3 grainSlope=(lx*dFdx(peb)+ly*dFdy(peb))*sign(det)/max(length(lx)*length(luX*grainScale)+length(ly)*length(luY*grainScale),1e-12);
 vec3 wall=(lt*cutSlope.x+lb*cutSlope.y)*inversesqrt(max(normUV,1e-24))*sign(det);
 normal=normalize(normal-wall-.55*grain*grainSlope);
`;