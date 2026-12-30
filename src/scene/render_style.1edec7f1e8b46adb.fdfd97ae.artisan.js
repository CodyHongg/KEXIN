// Section: recipe
export const lookDev={lights:{exposure:1.08,sun:{color:0xffb873,intensity:2.5,position:[-5,4,5]},hemi:{sky:0xa2b7eb,ground:0xa46e57,intensity:0.97}},sky:{zenithColor:0x252e51,horizonColor:0x434964},atmosphere:{enabled:false,color:0x434964,distance:{enabled:false,mode:'linear',near:16,far:72,density:0.01,maxOpacity:0.2},height:{enabled:false,base:0,falloff:0.25,density:0},sky:{horizonFade:24},sun:{enabled:false,color:0xffbd79,strength:0,exponent:8},volumetric:{enabled:false,strength:0,density:0,anisotropy:0,maxDistance:40,noise:0}},renderer:{ao:{enabled:true,level:'high',intensity:0.38,contact:true,contactIntensity:0.48},bloom:{enabled:true,threshold:1.65,strength:0.13},colorGrade:{lShift:-0.012,contrast:1.07,saturation:1.07,shadowLift:0.012,warmth:0.002,tint:0.002}},npr:{outline:{enabled:false,color:0x261b18,thickness:1,depthThreshold:0.3,normalThreshold:0.8,opacity:0},paperGrain:{enabled:false,strength:0,scale:1,warmTint:0},vignette:{enabled:true,strength:0.12,softness:0.82,color:0x201618}}};
export const renderSettings={background:lookDev.sky.horizonColor,exposure:lookDev.lights.exposure,ambient:lookDev.lights.hemi,sun:lookDev.lights.sun,fog:{color:lookDev.atmosphere.color,near:16,far:72}};
export const integrationNotes=['applyLookDev sets the shared world lighting, dusk sky, atmosphere and renderer controls. Keep the installed AgX/output path and leave UI outside world postprocessing.','Author: orient the key from front-left in the opening view. If using a shadowed local lantern key, reduce the directional proxy rather than stacking two full keys. Balance a cool window fill against the warm bench pool. Keep interior air clear; rescale fog distances if enabling exterior haze. Tune shadow-map softness at room scale and retain localized contact shadows. Verify grade, vignette and emissive headroom in the actual opening capture; the outdoor diagnostic only tests shared response. Use HM_MATERIAL_EMISSIVE for the small lantern and distant practicals; keep broad workpiece lighting below bloom.','Author retains geometry, bevels, regions, masks, texture and material authoring, including the secondary reference’s pebbles, cuts and stamp impressions. The patch supports the supplied default lit/blend signatures and leaves other templates, including sky, unchanged.'];

// Section: patch
export function patchBaseFragment(source,kind){
 if(typeof source!=='string'||!['lit','blend','blend-surface'].includes(kind))return source;
 const clean=source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g,m=>m.replace(/[^\r\n]/g,' '));
 if(/\bhmWorkshopShoulder\b/.test(clean))return source;
 const lit=kind==='lit';
 const tokens=Array.from(clean.matchAll(/^[ \t]*#(?:\\\r?\n|[^\r\n])*|[A-Za-z_]\w*|(?:\d+\.\d*|\.\d+|\d+)(?:[eE][+-]?\d+)?|[^\s]/gm));
 const signature=lit?'vec3 color = diffuseAmb * ambient + diffuseDir * direct + specTotal + envSpec ;':'vec3 color = albedo * ( ambient + direct ) + specTotal ;';
 const terms=signature.split(' ');
 const matches=tokens.filter((_,i)=>terms.every((term,j)=>tokens[i+j]?.[0]===term));
 if(matches.length!==1)return source;
 const m=matches[0];
 const response=lit?'vec3 hmWorkshopDiffuse = diffuseAmb * ambient * vec3(1.12, 0.98, 0.91) + diffuseDir * direct;\n  vec3 hmWorkshopSpec = (specTotal + envSpec * mix(0.62, 0.92, hmMetalMask)) * mix(0.58, 0.98, hmMetalMask);':'vec3 hmWorkshopDiffuse = albedo * (ambient * vec3(1.12, 0.98, 0.91) + direct);\n  vec3 hmWorkshopSpec = specTotal * 0.58;';
 const body=`${response}\n  float hmWorkshopShoulder = dot(hmWorkshopSpec, vec3(0.2126, 0.7152, 0.0722));\n  vec3 color = hmWorkshopDiffuse + hmWorkshopSpec / (1.0 + 0.21 * max(hmWorkshopShoulder - 0.22, 0.0));`;
 // Preserve comments and hooks even if interleaved with the expression.
 const idx=tokens.indexOf(m); const spans=tokens.slice(idx,idx+terms.length); let out=source;
 for(let i=spans.length-1;i>=0;i--){const t=spans[i];out=out.slice(0,t.index)+(i===0?body:'')+out.slice(t.index+t[0].length);}
 return out;
}

// Section: host
export function create(THREE,inputs={}){
 const material=new THREE.ShaderMaterial({lights:true,uniforms:THREE.UniformsUtils.merge([THREE.UniformsLib.lights,{baseColor:{value:new THREE.Color(0xa6633c)}}]),vertexShader:`varying vec3 vn; varying vec3 vp;
 void main(){vec4 p=modelViewMatrix*vec4(position,1.0);vp=p.xyz;vn=normalMatrix*normal;gl_Position=projectionMatrix*p;}`,
 fragmentShader:patchBaseFragment(`#include <common>
#include <lights_pars_begin>
uniform vec3 baseColor;
varying vec3 vn; varying vec3 vp;
void main(){
 vec3 n=normalize(vn), v=normalize(-vp);
 vec3 ambient=ambientLightColor/PI;
 vec3 direct=vec3(0.0), specTotal=vec3(0.0),envSpec=vec3(0.0);
 float hmMetalMask=0.0;
 #if NUM_HEMI_LIGHTS > 0
 for(int i=0;i<NUM_HEMI_LIGHTS;i++)ambient+=mix(hemisphereLights[i].groundColor,hemisphereLights[i].skyColor,0.5+0.5*dot(n,hemisphereLights[i].direction))/PI;
 #endif
 #if NUM_DIR_LIGHTS > 0
 for(int i=0;i<NUM_DIR_LIGHTS;i++){
 vec3 l=directionalLights[i].direction;
 vec3 rad=directionalLights[i].color*max(dot(n,l),0.0);
 direct+=0.96*rad/PI;
 vec3 hs=l+v;
 specTotal+=0.035*rad*pow(max(dot(n,hs/max(length(hs),0.0001)),0.0),24.0);
 }
 #endif
 vec3 diffuseAmb=baseColor,diffuseDir=baseColor;
 vec3 color = diffuseAmb * ambient + diffuseDir * direct + specTotal + envSpec;
 gl_FragColor=vec4(color,1.0);
 #include <tonemapping_fragment>
 #include <colorspace_fragment>
}`,'lit')});
 return {group:new THREE.Group(),material,update(){},dispose(){material.dispose();}};
}