// Section: factory
export const integrationNotes = `Use material on the Author's vertical pane, with +Y up and UVs increasing right/up as viewed along the chosen mesh axes. A single quad suffices; no displacement. Default DoubleSide, depth test on, depth writes off. Keep the courtyard behind it as real scene geometry; no scene-color copy or screen refraction. Keep lattice opaque and avoid duplicate overlapping panes. Use paneSize:[width,height] in scene units for consistent drop scale. Live uniforms: transparency, rainIntensity, paperDiffusion (0 by default; enable on its own material instance for separate paper panels), reflectionStrength. Optional environmentMap is a CubeTexture; optional planarReflection supplies texture, blurTexture and Matrix4 mapping world positions to homogeneous UV. Configure captures externally. Update with seconds. Terrain and render bounds are not needed.`;
export function create(THREE, inputs={}) {
 const number=(x,d)=>Number.isFinite(x)?x:d;
 const u=THREE.UniformsUtils.clone(THREE.UniformsLib.fog);
 const add=(k,v)=>{u[k]={value:v};};
 const p=inputs.planarReflection;
 const planar=p?.texture?.isTexture && !p.texture.isCubeTexture && p.matrix?.isMatrix4;
 const cube=inputs.environmentMap?.isCubeTexture;
 add('clock',0); add('transparency',number(inputs.transparency,.97)); add('rainIntensity',number(inputs.rainIntensity,.8)); add('paperDiffusion',number(inputs.paperDiffusion,0)); add('reflectionStrength',number(inputs.reflectionStrength,.68));
 add('paneSize',new THREE.Vector2(Math.max(.01,number(inputs.paneSize?.[0],1.35)),Math.max(.01,number(inputs.paneSize?.[1],1))));
 add('reflectionMatrix',planar?p.matrix:new THREE.Matrix4()); add('mirrorMap',planar?p.texture:null); add('blurMap',planar?p.blurTexture??p.texture:null); add('skyCube',cube?inputs.environmentMap:null); add('cubeFlip',inputs.environmentMap?.isRenderTargetTexture?1:-1);
 const material=new THREE.ShaderMaterial({name:'Rain window | dusk',uniforms:u,defines:{...(planar?{PLANAR:1}:{}),...(cube?{CUBE:1}:{})},vertexShader:vertex,fragmentShader:field+fragment,transparent:true,depthWrite:false,side:THREE.DoubleSide,forceSinglePass:true,fog:true,toneMapped:true});
 return {group:new THREE.Group(),material,update(dt){if(Number.isFinite(dt))u.clock.value=(u.clock.value+dt%1600+1600)%1600;},dispose(){material.dispose();}};
}
const vertex=`
#include <fog_pars_vertex>
varying vec3 wPos, wNormal;
varying vec2 paneUV;
void main(){
 paneUV=uv;
 wPos=(modelMatrix*vec4(position,1.)).xyz;
 wNormal=transpose(mat3(viewMatrix))*normalMatrix*normal;
 vec4 mvPosition=modelViewMatrix*vec4(position,1.);
 gl_Position=projectionMatrix*mvPosition;
 #include <fog_vertex>
}`;


// Section: field
const field=`
vec3 seeds(vec2 i){vec3 a=fract(vec3(i.xyx)*vec3(.1031,.1030,.0973));a+=dot(a,a.yxz+33.33);return fract((a.xxy+a.yzz)*a.zyx);}
vec4 drops(vec2 p,vec2 scale,float time,float rain,float trails){
 vec2 q=p*scale+vec2(0.,time); vec2 id=floor(q); vec2 f=fract(q);
 float aa=clamp(length(fwidth(q)),.001,.28);
 // Periodic row hashing keeps moving fields continuous across the clock wrap.
 vec3 r=seeds(vec2(id.x,mod(id.y,trails > .92 ? 1360. : (trails > .01 ? 2368. : 4096.))));
 float size=mix(.035,.145,r.z*r.z);
 float stretch=1.1+trails*1.65;
 vec2 center=vec2(mix(.23,.77,r.x),mix(.035+size*stretch,.47,r.y));
 vec2 d=f-center;
 float yy=d.y;
 d.x-=trails*(.043*sin(8.*yy+r.z*6.28)+.017*sin(20.*yy+r.x*7.))*smoothstep(.0,.47,yy);
 vec2 e=d/vec2(size,size*(1.1+trails*1.65));
 float dist=length(e);
 float head=1.-smoothstep(.75-aa/size*.45,1.+aa/size*.45,dist);
 float tail=(1.-smoothstep(size*.12,size*.34+aa*.5,abs(d.x)))*smoothstep(-.008,.055,yy)*(1.-smoothstep(.22,.49,yy))*trails;
 tail*=.48+.52*pow(.5+.5*sin(yy*38.+r.y*9.),2.);
 // A thin feeder meets the main wake, then vanishes into the bead.
 float sx=d.x-(r.x>.5?1.:-1.)*.145*smoothstep(.10,.41,yy);
 float feeder=(1.-smoothstep(size*.055,size*.19+aa*.55,abs(sx)))*smoothstep(.085,.19,yy)*(1.-smoothstep(.30,.46,yy));
 tail=max(tail,feeder*trails*.63*smoothstep(.47,.77,r.z));
 float occ=smoothstep(r.y-.19,r.y+.06,rain)* (1.-smoothstep(.065,.26,aa));
 vec2 slope=clamp(e,-1.,1.)*head*.31+vec2(clamp(d.x/max(size*.22,.001),-1.,1.)*.22,.015)*tail;
 return vec4(slope,head,tail)*occ;
}
`;


// Section: fragment
const fragment=`
#include <fog_pars_fragment>
varying vec3 wPos,wNormal;
varying vec2 paneUV;
uniform vec2 paneSize;
uniform float clock,transparency,rainIntensity,paperDiffusion,reflectionStrength,cubeFlip;
uniform mat4 reflectionMatrix;
uniform sampler2D mirrorMap,blurMap;
uniform samplerCube skyCube;
void main(){
 vec2 p=paneUV*paneSize;
 float rain=clamp(rainIntensity,0.,1.);
 vec4 a=drops(p,vec2(41.,42.),0.,rain,.0);
 vec4 b=drops(p+vec2(.073,.52),vec2(24.,9.),clock*.85,rain*.73,1.);
 vec4 c=drops(p+vec2(.45,.23),vec2(33.,14.),clock*1.48,rain*.59,.85);
 vec4 wet=(a+b+c)*smoothstep(0.,.12,rain);
 vec3 N=normalize(wNormal)*(gl_FrontFacing?1.:-1.);
 vec3 V=cameraPosition-wPos; V/=max(length(V),1e-5);
 vec3 dx=dFdx(wPos),dy=dFdy(wPos);
 vec2 ux=dFdx(p),uy=dFdy(p);
 vec3 T=cross(dy,N)*ux.x+cross(N,dx)*uy.x;
 vec3 B=cross(dy,N)*ux.y+cross(N,dx)*uy.y;
 float frame=inversesqrt(max(max(dot(T,T),dot(B,B)),1e-30));
 vec3 n=normalize(N+(T*wet.x+B*wet.y)*frame);
 vec3 R=reflect(-V,n);
 float paper=clamp(paperDiffusion,0.,1.);
 vec3 env=mix(vec3(.033,.049,.11),vec3(.115,.19,.36),smoothstep(-.43,.72,R.y));
 #ifdef CUBE
 env=textureCube(skyCube,vec3(cubeFlip*R.x,R.yz),paper*4.).rgb;
 #endif
 #ifdef PLANAR
 vec4 rp=reflectionMatrix*vec4(wPos,1.);
 vec2 raw=rp.xy/max(rp.w,1e-4);
 vec2 uvR=clamp(raw+wet.xy*.018,.002,.998);
 float border=min(min(raw.x,raw.y),min(1.-raw.x,1.-raw.y));
 env=mix(env,mix(texture2D(mirrorMap,uvR).rgb,texture2D(blurMap,uvR).rgb,.075+.85*paper),step(.0001,rp.w)*smoothstep(0.,.045,border));
 #endif
 float fr=pow(1.-clamp(dot(N,V),0.,1.),5.);
 float reflection=clamp(reflectionStrength,0.,2.)*(.029+.19*fr);
 float cool=clamp(-wet.x*.68+wet.y*.93,0.,.24)*2.8;
 float warm=clamp(wet.x*.97-wet.y*.45,0.,.23)*2.4;
 float lantern=.23+.77*exp(-14.*pow(paneUV.x-.74,2.)-8.*pow(paneUV.y-.44,2.));
 float glint=(cool*.30+warm*.23*lantern)*(1.-paper);
 float shadow=clamp(wet.z*.105+wet.w*.095,0.,.19);
 vec2 fp=p*vec2(142.,141.); float fiber=0.;
 if(paper>0.){
   vec3 h=seeds(floor(fp*vec2(.36,1.)));
   fiber=(1.-smoothstep(.04,.16+fwidth(fp.y),abs(fract(fp.y)-.24-h.y*.48)))*h.x*(1.-smoothstep(.35,1.3,fwidth(fp.y)));
 }
 float veil=(1.-clamp(transparency,0.,1.))*.82;
 float aPaper=paper*(.55+.13*fiber);
 float alpha=clamp(veil+reflection+shadow+glint+aPaper,0.,.97);
 vec3 surface=env*reflection+vec3(.035,.053,.10)*veil+vec3(.019,.028,.05)*shadow;
 surface+=(vec3(.34,.52,.93)*cool*.30+vec3(.82,.40,.145)*warm*.23*lantern)*(1.-paper);
 surface+=vec3(.50,.374,.25)*aPaper*(1.-.28*fiber);
 gl_FragColor=vec4(surface/max(alpha,1e-5),alpha);
 #include <tonemapping_fragment>
 #include <colorspace_fragment>
 #include <fog_fragment>
}
`;