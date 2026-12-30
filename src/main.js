import * as T from 'three';
import {createWorld} from './world.js';
import {addLights} from './lights.js';
import {createGameCamera} from './game-camera.js';
import {startGesture} from './easy.js';
import {frameWorkshop} from './framing.js';
import {createGameLoop} from './game-loop.js';
import {createSceneRenderer,applyLookDev} from '../runtime/scene-renderer.js';
import {createGameLoading} from '../runtime/game-loading.js';
import {assets} from '../runtime/asset-runtime.js';
import {audio} from '../runtime/audio-runtime.js';
import {t} from '../runtime/i18n.js';
import {mountUi} from './ui/game_ui.js';
import {mountHandworkFallback} from './ui/handwork-fallback.js';
import {uiAssets,uiKitReady,uiLoadingAssets} from './ui/game_ui.assets.js';
import {lookDev} from './scene/render_style.1edec7f1e8b46adb.fdfd97ae.artisan.js';
import {SHADING_STYLE} from './shaders/shading-settings.js';
import {buildWorkshop} from './workshop.js';
import {createLeather,W,H} from './leather.js';
import {motifPaths} from './motifs.js';
import {updateEffects,spawnEffect} from './effects.js';

const canvas=document.querySelector('#game');canvas.tabIndex=0;canvas.setAttribute('aria-label',t('access.sheet'));
const world=createWorld(canvas), {scene,camera,renderer,atmosphere}=world;
const lights=addLights(scene),{sun,hemi,lamp,windowFill}=lights;
const view=createSceneRenderer(renderer,scene,camera,{profile:SHADING_STYLE.profile});
applyLookDev(lookDev,{renderer,scene,view,atmosphere,sun,hemi,worldScale:1});
sun.intensity=1.24;sun.position.set(-4.1,6.78,3.04);hemi.intensity=.64;
view.setColorGrade({lShift:-.028,contrast:.97,saturation:1.04,warmth:-.006,shadowLift:.013});
const cam=createGameCamera(world,{getSubject:()=>({position:[0,1.02,.26]}),getGroundHeight:()=>0,getObstacles:()=>[],initialPhase:'cover'});
cam.tune({yaw:Math.PI,pitch:-.39,height:2.16,distance:4.5,fov:42});
let cameraFinal=false;
const reducedMotion=matchMedia('(prefers-reduced-motion: reduce)');
function frame(final=cameraFinal,duration=0){
 cameraFinal=final;
 frameWorkshop(cam,camera,canvas,{phase,step,final,easy,surface:workshop?.restSurface??.989,duration:reducedMotion.matches?0:duration});
}
function resize(){
 const r=canvas.getBoundingClientRect();
 if(r.width<=0||r.height<=0)return;
 cancel();
 cam.resize(r.width,r.height);
 frame();
}
const prompts=[t('step.mood'),t('step.wet'),t('step.motif'),t('step.carve'),t('step.stamp'),t('step.dye'),t('step.oil')];
const weather=[t('mood.sun'),t('mood.cloud'),t('mood.rain'),t('mood.wind'),t('mood.star')];
const themes=[
 [0xa36c3e,0xffd6a9,0x99afd9,1.24,17], [0x8f735d,0xe6cfb6,0xabbad6,1.14,15],
 [0x965935,0xf2c8a5,0x739bec,1.18,14], [0xb77e55,0xffd2a5,0x98b1d4,1.29,17], [0x884737,0xf7c19b,0x817ee1,1.12,20]];
const motifNames=[t('motif.cloud'),t('motif.vine'),t('motif.knot')];
const tips=[t('tip.fine'),t('tip.flat'),t('tip.stipple'),t('tip.flute'),t('tip.drop'),t('tip.broad')];
const dyes=[t('dye.rose'),t('dye.ochre'),t('dye.gold'),t('dye.indigo'),t('dye.pine'),t('dye.tea')];
const colors=['#a4454b','#aa552e','#c79634','#3d5377','#426b58','#775039'];
const choices=[weather.map((label,i)=>({label,icon:['☀','☁','☂','≈','✧'][i],symbol:['☀','☁','☂','≈','✧'][i],color:['#e5ab64','#bfb2a5','#82a9d2','#c1c897','#afa4dc'][i]})),[],motifNames.map((label,i)=>({label,icon:['cloud_motif','vine_motif','knot_motif'][i],paths:motifPaths[i],symbol:['☁','❧','◇'][i]})),[],tips.map((label,i)=>({label,icon:['▧','▰','⠿','◈','♧','◒'][i],symbol:['▧','▰','⠿','◈','♧','◒'][i]})),dyes.map((label,i)=>({label,color:colors[i],icon:'●'})),[]];
const continuation=['',t('action.motif'),'',t('action.stamp'),t('action.dye'),t('action.oil'),''];
const ray=new T.Raycaster(), ndc=new T.Vector2();
let workshop,sheet,ready=false,queued=false,phase='cover',step=0,mood=0,moodSet=false,punch=0,pigment=0,enabled=false,stray=null,name='',elapsed=0,breathAt=0,stampAt=0,finishAt=-1,display=0,angle=0;
let owner=null,using=null,last=null,hover=null,aim=0,pressed=false,hit=null,syncGlow=0,pendingUi=false,keyMode=false,keyHeld=false,keyLine=0,keyProgress=0;
let rainAudio, musicAudio, motif=null, muted=false;
let easy=true, gesture=null, tip=null;
const quickColors=[0,2,3,4].map(index=>choices[5][index]);
const easyPrompts=[prompts[0],t('easy.wet'),prompts[2],t('easy.carve'),t('easy.stamp'),t('easy.dye'),t('easy.oil')];
const busyPrompts={1:t('easy.wetting'),3:t('easy.carving'),4:t('easy.stamping')};
function availableChoices(){
 if(!easy)return choices[step];
 if(step===4)return [];
 if(step===5)return quickColors;
 return choices[step];
}
function playMusic(){
 if(musicAudio?.status==='playing'||muted||phase==='cover')return;
 audio.startLoop('guqin',{volume:.48,fadeInMs:850,fadeOutMs:360}).then(handle=>{
  if(handle.status==='stopped'||phase==='cover')return;
  musicAudio=handle;
  if(document.hidden)handle.pause();
  else if(handle.status==='paused'&&!muted)handle.resume().catch(()=>{});
 });
}
const mix=new T.Color(), cool=new T.Color();
const COVERAGE=.85;
function updateWeather(){
 const rainy=!moodSet||mood===2;
 workshop.rain.visible=rainy;
 workshop.glass.material.uniforms.rainIntensity.value=rainy ? .68 : 0;
 if(!moodSet||!rainy||phase==='cover'){
  audio.stopLoop('rain');
  rainAudio=null;
 }else{
  audio.startLoop('rain',{volume:.18,fadeInMs:650,fadeOutMs:310}).then(handle=>{
   if(handle.status==='stopped')return;
   rainAudio=handle;
   if(document.hidden)handle.pause();
  });
 }
}
const keys=new Set(), cursor={x:W/2,y:H/2};
const pointerTag=new T.Mesh(new T.RingGeometry(.017,.024,24),new T.MeshBasicMaterial({color:0xffdeb2,transparent:true,opacity:.73,depthWrite:false}));pointerTag.rotation.x=-Math.PI/2;pointerTag.visible=false;scene.add(pointerTag);
// A pulsing ring points at the next uncut gap, without drawing it for the player.
const guideTag=new T.Mesh(new T.RingGeometry(.045,.056,32),
 new T.MeshBasicMaterial({color:0xffebaf,transparent:true,depthWrite:false}));
guideTag.rotation.x=-Math.PI/2;
guideTag.visible=false;
scene.add(guideTag);
window.addEventListener('resize',resize);
resize();

function setPhase(next){
 phase=next;
 ui.setPhase(next);
 cam.setPhase(next==='craft'?'play':next==='naming'?'cutscene':next==='finished'?'result':'cover');
 if(next!=='craft')cancel();
 frame();
}
function sync(){
 pendingUi=false;
 const manualPrompt=enabled&&step===1?t('step.wet.ready'):enabled&&step===3?t('step.carve.ready'):prompts[step];
 const prompt=gesture&&busyPrompts[step]?busyPrompts[step]:step===5&&enabled?t('easy.preview'):easyPrompts[step];
 ui.setState({
  ready,step,motif,muted,easy,
  prompt:easy?prompt:manualPrompt,choices:availableChoices(),
  selected:step===4?punch:step===5?pigment:step===0&&moodSet?mood:-1,
  nextLabel:easy?(step===5&&enabled?t('easy.finish'):''):continuation[step],
  nextEnabled:enabled,stray:!!stray,workName:name,
  revealing:phase==='craft'&&finishAt>=0
 });
}
function beginGesture(p){
 cancel();
 if(step===4){
  // Keep the full flower on the leather, even when the player taps near a corner.
  const point={x:T.MathUtils.clamp(p.x,46,W-46),y:T.MathUtils.clamp(p.y,46,H-46)};
  hit={at:sheet.point(point),point,which:4,flower:true,age:0,applied:false};
 }
 gesture=startGesture(sheet,step,{
  color:quickColors[pigment]?.color,
  reduced:reducedMotion.matches,
  onCut(){if(!muted)void audio.play('cut',{volume:.17,cooldownMs:340,maxInstances:1});}
 });
 sync();
}
function updateGesture(dt){
 if(!gesture||ui.exitOpen?.()||document.hidden)return;
 const state=gesture.advance(dt);
 tip=state.tip;
 if(step===1||step===3||step===6)ui.setProgress?.(state.progress);
 if(!state.done)return;
 gesture=tip=null;
 if(step===6)reveal();
 else if(step===5)sync();
 else setStep(step+1);
}
function reveal(){
 finishAt=elapsed;
 cancel();
 frame(true,easy?1.15:1.65);
 sync();
 if(reducedMotion.matches)showWork();
}
function setStep(n){
 cancel();
 gesture=tip=null;
 if(easy&&n===5)pigment=-1;
 step=n;enabled=false;stray=null;keyLine=keyProgress=0;
 cursor.x=W/2;cursor.y=H/2;
 if(n===1)breathAt=elapsed;
 if(n===4)stampAt=elapsed+1.2;
 frame();
 sync();
 if([1,3,4,5,6].includes(n))canvas.focus({preventScroll:true});
}
function cancel(){
 const id=owner;
 owner=null;
 if(id!==null&&canvas.hasPointerCapture(id))canvas.releasePointerCapture(id);
 pressed=keyHeld=keyMode=false;
 last=using=hover=null;
 keys.clear();
 sheet?.endCut();
}
function start(manual=false){
 if(phase!=='cover')return;
 easy=manual!==true;
 if(!ready){queued=true;return;}
 startFresh();
}
function resetWork(demo){
 cancel();
 mood=pigment=punch=step=display=angle=aim=syncGlow=0;
 enabled=moodSet=cameraFinal=false;
 gesture=tip=motif=null;hit=stray=null;finishAt=-1;name='';
 sheet.reset(demo);
 sheet.show(0,0);
 sheet.update(0);
 updateWeather();
}
function startFresh(){
 if(!ready||!['cover','finished'].includes(phase))return;
 resetWork(false);
 canvas.setAttribute('aria-label',t(easy?'easy.access':'access.sheet'));
 setPhase('craft');
 setStep(0);
 playMusic();
 document.documentElement.dataset.hmGameplayReady='true';
}
function home(){
 if(!ready||phase==='cover')return;
 audio.stopLoop('guqin');
 musicAudio=null;
 resetWork(true);
 setPhase('cover');
 sync();
 delete document.documentElement.dataset.hmGameplayReady;
}
function choose(value){
 const index=Number(value?.index??value?.value??value);
 if(!Number.isInteger(index)||!availableChoices()[index]||phase!=='craft'||owner!==null||ui.exitOpen?.())return;
 if(step===0){mood=index;moodSet=true;updateWeather();setStep(1);}
 else if(step===2){motif=choices[2][index];sheet.setMotif(index);setStep(3);}
 else{
  cancel();
  if(step===4)punch=index;
  if(step===5){
   pigment=index;
   if(easy){enabled=true;beginGesture();}
  }
  sync();
  canvas.focus({preventScroll:true});
 }
}
function next(){
 if(phase!=='craft'||!enabled||stray||owner!==null||ui.exitOpen?.())return;
 if(easy){
  if(step===5){
   if(gesture)sheet.tintMotif(quickColors[pigment].color,1);
   setStep(6);
   beginGesture();
  }
  return;
 }
 if(step===4){
  if(hit&&!hit.applied)impact(hit);
  hit=null;
 }
 if([1,3,4,5].includes(step))setStep(step+1);
}
function leaf(){
 if(!stray||phase!=='craft'||step!==3)return;
 sheet.leaf(stray);
 stray=null;
 cancel();
 sync();
 canvas.focus({preventScroll:true});
}
function setName(value){
 if(phase!=='naming')return;
 name=String(value?.target?.value??value?.value??value??'').replace(/[\r\n]/g,'').slice(0,28).replace(/[\uD800-\uDBFF]$/,'');
}
function confirm(value){
 if(phase!=='naming')return;
 if(typeof value==='string')setName(value);
 if(!name.trim())return;
 name=name.trim();
 setPhase('finished');
 sync();
}
function showWork(){
 if(phase!=='craft'||finishAt<0)return;
 // A skip must leave exactly the same transform and camera as a completed turn.
 display=1;angle=2*Math.PI;
 sheet.show(display,angle);
 if(easy){
  name=[weather[mood],motif.label].join(' · ').slice(0,28);
  setPhase('finished');
 }else setPhase('naming');
 sync();
}
window.__startGame=start;
function rename(){
 if(phase!=='finished')return;
 setPhase('naming');
 sync();
 const input=document.querySelector('[data-hm-ui] input');
 input?.select();
}
function toggleSound(){
 muted=!muted;
 try{audio.setVolumes({master:muted?0:1});}catch{/* Audio is optional. */}
 if(!muted)playMusic();
 if(phase==='craft')canvas.focus({preventScroll:true});
 ui.setSound?.(!muted);
}
const handlers={start:()=>start(false),manual:()=>start(true),rename,choose,next,leaf,name:setName,confirm,retry:startFresh,home,skip:showWork,cancel,toggleSound};
const ui=uiKitReady?mountUi(document.body,{handlers,assets:uiAssets,initialState:{ready:false}}):mountHandworkFallback(handlers);
ui.setPhase('cover');
document.documentElement.classList.toggle('workshop-standby',!uiKitReady);

function pointer(e){const r=canvas.getBoundingClientRect();ndc.set((e.clientX-r.left)/r.width*2-1,1-(e.clientY-r.top)/r.height*2);ray.setFromCamera(ndc,camera);const h=ray.intersectObject(sheet.face,false)[0];return h?{x:Math.min(W-1,h.uv.x*W),y:Math.min(H-1,h.uv.y*H)}:null;}
function allow(){return phase==='craft'&&!ui.exitOpen?.()&&finishAt<0&&(easy?!gesture&&[1,3,4].includes(step):[1,3,4,5,6].includes(step))&&!stray;}
function act(p,fresh=false){
 if(!p||!allow())return;
 if(step===4){if(fresh){if(hit&&!hit.applied)impact(hit);hit={point:p,at:sheet.point(p),which:punch,age:0,applied:false};}return;}
 const a=last||p;
 const dist=Math.hypot(p.x-a.x,p.y-a.y);const n=step===3&&keyMode?1:Math.max(1,Math.ceil(dist/(step===3?5:step===5?10:24)));
 if(last&&!fresh&&dist<1.2)return;
 for(let i=1;i<=n;i++){
  const f=i/n,q={x:a.x+(p.x-a.x)*f,y:a.y+(p.y-a.y)*f};
  if(step===1){sheet.spread(0,q.x,q.y,92);if(sheet.wet()>=COVERAGE&&!enabled){enabled=true;sheet.settleWet();pendingUi=true;}}
  if(step===3){const r=sheet.carve(q,keyMode?keyLine:null,keyMode?Math.round(keyProgress):null);if(r.stray){stray=r.stray;cancel();pendingUi=true;return;}if(r.point){using=r.point;if(r.tangent){let a=Math.atan2(r.tangent.x,r.tangent.y);while(a>Math.PI/2)a-=Math.PI;while(a<-Math.PI/2)a+=Math.PI;aim=T.MathUtils.clamp(a,-.7,.7)*.61;}}if(r.changed&&!muted)void audio.play('cut',{volume:.31,cooldownMs:170,maxInstances:1});if(sheet.complete()&&!enabled){enabled=true;pendingUi=true;}}
  if(step===5){sheet.dye(q,colors[pigment],i===n);if(!enabled){enabled=true;pendingUi=true;}}
  if(step===6){sheet.spread(3,q.x,q.y,88);if(sheet.oil()>=COVERAGE){sheet.settleOil();reveal();
   return;}}
 }
 if(step!==3){using=p;aim=dist>1?T.MathUtils.clamp((p.x-a.x)/120,-.37,.37):aim;}
 if(step===1&&dist>1){const b=.5+.5*Math.sin((elapsed-breathAt)*Math.PI/4-Math.PI/2);syncGlow=Math.max(syncGlow,(1-T.MathUtils.smoothstep(dist,8,62))*(.22+.60*b));}
 last=p;
}
function impact(event){if(event.applied)return;event.applied=true;sheet.stamp(event.point,event.flower?6:event.which);if(!muted)void audio.play('stamp',{volume:easy?.52:.70,cooldownMs:0,maxInstances:5,fadeOutMs:95});spawnEffect('leather_dust',scene,{at:[event.at.x,event.at.y+.016,event.at.z]});if(step===4&&!enabled&&!easy){enabled=true;pendingUi=true;}}
canvas.addEventListener('pointerdown',e=>{if(!allow()||owner!==null||e.button!==0)return;if(keyMode)cancel();const p=pointer(e);hover=p;if(!p){if(!easy&&step===4){const i=workshop.pickStamp(ray);if(i!==undefined)choose(i);}return;}if(easy){
 canvas.focus({preventScroll:true});
 beginGesture(p);
 e.preventDefault();
 return;
}owner=e.pointerId;pressed=true;last=null;using=p;if(e.isTrusted)canvas.setPointerCapture(e.pointerId);canvas.focus({preventScroll:true});act(p,true);e.preventDefault();});
canvas.addEventListener('pointermove',e=>{if(easy||!allow()||owner!==null&&owner!==e.pointerId)return;if(keyMode){if(!e.movementX&&!e.movementY&&owner===null)return;keys.clear();keyHeld=false;raiseKey();}keyMode=false;const list=owner!==null?e.getCoalescedEvents?.():null;for(const sample of list?.length?list:[e]){const p=pointer(sample);hover=p;if(!p){last=null;using=null;sheet.endCut();continue;}if(pressed&&owner!==null)act(p);if(!allow())break;}});
function lift(e){
 if(owner!==e.pointerId)return;
 if(e.type==='pointerup'&&last&&allow())act(pointer(e));
 owner=null;pressed=false;last=null;using=null;sheet.endCut();if(e.pointerType!=='mouse')hover=null;}
for(const event of ['pointerup','pointercancel','lostpointercapture'])canvas.addEventListener(event,lift);
canvas.addEventListener('pointerleave',()=>{if(owner===null){hover=null;using=null;}});
function keyCursor(){const path=step===3?sheet.guideIndex()[keyLine]:null;return path?path[Math.round(keyProgress)]:{...cursor};}
function raiseKey(){pressed=false;last=null;using=null;sheet.endCut();}
window.addEventListener('keydown',e=>{
 if(ui.exitOpen?.()||e.defaultPrevented||e.isComposing||e.ctrlKey||e.metaKey||e.altKey)return;
 if(phase==='craft'&&finishAt>=0&&['Enter','Escape',' '].includes(e.key)&&!e.repeat){
  e.preventDefault();showWork();return;
 }
 if(phase==='cover'&&!e.repeat&&e.key==='Enter'&&e.target?.tagName!=='BUTTON'){e.preventDefault();start();return;}
 if(phase==='finished'&&!e.repeat&&e.target?.tagName!=='BUTTON'){if(e.key==='Enter'){e.preventDefault();startFresh();return;}if(e.key==='Escape'){e.preventDefault();home();return;}}
 if(phase!=='craft'||owner!==null||e.altKey||e.ctrlKey||e.metaKey||e.isComposing||/INPUT|TEXTAREA/.test(e.target?.tagName??''))return;
 if(!e.repeat&&/^[1-6]$/.test(e.key)&&availableChoices()[Number(e.key)-1]){e.preventDefault();choose(Number(e.key)-1);return;}
 if(e.key==='Enter'&&!e.repeat&&e.target?.tagName!=='BUTTON'){if(stray){e.preventDefault();leaf();return;}if(enabled&&!pressed){e.preventDefault();next();return;}}
 if(easy){
  if(e.target?.tagName!=='BUTTON'&&!e.repeat&&allow()&&[' ','Enter'].includes(e.key)){
   e.preventDefault();beginGesture({x:W*.85,y:H*.84});
  }
  return;
 }
 if(e.target?.tagName==='BUTTON'||!allow()||!['ArrowUp','ArrowDown','ArrowLeft','ArrowRight',' ','Enter','Escape'].includes(e.key))return;
 e.preventDefault();
 if(!keyMode&&step===3){
  const gap=sheet.nextGuide();
  if(gap){keyLine=gap.k;keyProgress=gap.i;}
 }
 keyMode=true;keys.add(e.key);
 if(step===3&&['ArrowUp','ArrowDown'].includes(e.key)&&!e.repeat){const lines=sheet.guideIndex();keyLine=(keyLine+(e.key==='ArrowDown'?1:-1)+lines.length)%lines.length;keyProgress=0;keyHeld=false;raiseKey();}
 hover=keyCursor();
 if(e.key==='Escape'){keyHeld=false;raiseKey();}
 if(e.key==='Enter'&&!e.repeat){if(step===4||step===5){last=null;using=hover;act(hover,true);raiseKey();}else{keyHeld=!keyHeld;if(keyHeld){pressed=true;using=hover;act(hover,true);}else raiseKey();}}
 if(e.key===' '&&!e.repeat){pressed=true;using=hover;act(hover,true);}
});
window.addEventListener('keyup',e=>{keys.delete(e.key);if(keyMode&&e.key===' '&&!keyHeld)raiseKey();});
canvas.addEventListener('blur',()=>{if(keyMode){keyMode=false;cancel();}});
window.addEventListener('blur',cancel);
document.addEventListener('visibilitychange',()=>{
 if(document.hidden){cancel();rainAudio?.pause();musicAudio?.pause();}
 else if(phase!=='cover'){
  rainAudio?.resume().catch(()=>{});
  if(!muted)playMusic();
 }
});

createGameLoop({systems:[],update(dt){
 elapsed+=dt;updateEffects(dt);if(!sheet)return;
 if(keyMode&&allow()){const dx=(+keys.has('ArrowRight')-+keys.has('ArrowLeft')),dy=(+keys.has('ArrowDown')-+keys.has('ArrowUp'));if(dx||dy){if(step===3){const line=sheet.guideIndex()[keyLine];keyProgress=T.MathUtils.clamp(keyProgress+dx*dt*122,0,line.length-1);}else{cursor.x=T.MathUtils.clamp(cursor.x+dx*dt*300,0,W-1);cursor.y=T.MathUtils.clamp(cursor.y+dy*dt*300,0,H-1);}hover=keyCursor();if(pressed)act(hover);}}
 if(!easy&&phase==='craft'&&step===4&&!ui.exitOpen?.()&&!muted&&!document.hidden&&elapsed>=stampAt){stampAt=elapsed+2.4;void audio.play('pulse',{volume:.17,cooldownMs:700,maxInstances:1});}
 if(gesture)updateGesture(dt);
 if(hit&&!ui.exitOpen?.()){hit.age+=dt;if(hit.age>=.108&&!hit.applied)impact(hit);if(hit.age>=.52)hit=null;}
 const theme=themes[mood];const a=1-Math.exp(-dt*2.6);mix.set(theme[1]);cool.set(theme[2]);sun.color.lerp(mix,a);windowFill.color.lerp(cool,a);hemi.color.lerp(cool,a*.47);
 sun.intensity=T.MathUtils.lerp(sun.intensity,theme[3],a);lamp.intensity=T.MathUtils.lerp(lamp.intensity,theme[4]+.56*Math.sin(elapsed*1.3)+(mood===3?1.4*Math.sin(elapsed*.91):0),a);windowFill.intensity=T.MathUtils.lerp(windowFill.intensity,[10,13,20,13,18][mood],a);
 const tint=mix.set(theme[0]);sheet.look.material.color.lerp(tint,a);sheet.side.color.copy(sheet.look.material.color).multiplyScalar(.68);
 if(finishAt>=0&&phase==='craft'){
  const age=elapsed-finishAt;
  display=T.MathUtils.smootherstep(age,0,easy?1.18:1.9);
  angle=easy?0:T.MathUtils.smootherstep(age,1.35,8.5)*2*Math.PI;
  if(age>(easy?1.3:8.6))showWork();
 }
 if(!easy&&phase==='craft'){
  if(step===1)ui.setProgress?.(sheet.wet()/COVERAGE);
  if(step===3)ui.setProgress?.(sheet.carveProgress());
  if(step===6)ui.setProgress?.(sheet.oil()/COVERAGE);
 }
 sheet.show(display,angle);if(step===1&&phase==='craft')ui.setBreath?.(.5-.5*Math.cos((elapsed-breathAt)*Math.PI/4));syncGlow*=Math.exp(-dt*(pressed?1.6:5));sheet.glow(hover?{x:hover.x,y:hover.y}:null,syncGlow);
 sheet.update(dt);workshop.update(dt);if(pendingUi)sync();
},afterUpdate(dt){
 cam.update(dt);if(!workshop)return;
 const p=easy?tip:allow()?(using??hover):null;
 const gap=!easy&&step===3&&allow()&&!pressed&&!keyMode?sheet.nextGuide():null;
 guideTag.visible=!!gap;
 if(gap){
  guideTag.position.copy(sheet.point(gap));
  guideTag.position.y+=.006;
  const wave=reducedMotion.matches?0:Math.sin(elapsed*3.5);
  guideTag.scale.setScalar(1.15+.18*wave);
  guideTag.material.opacity=.84-.15*wave;
 }
 workshop.tools(dt,phase==='craft'&&finishAt<0?step:-1,p?sheet.point(p):null,easy?!!tip:pressed,punch,hit,aim);
 pointerTag.visible=!!(p&&(pressed||keyMode)&&step!==4);if(pointerTag.visible){pointerTag.position.copy(sheet.point(p));pointerTag.position.y+=.006;}
},render(){view.render();}});

canvas.addEventListener('webglcontextlost',event=>{
 event.preventDefault();
 cancel();
 window.__HM_GAME_LOOP__?.pause();
 window.showWorkshopError('3D 画面暂时中断，正在恢复。若长时间未恢复，可重新加载，当前作品将清空。');
});
canvas.addEventListener('webglcontextrestored',()=>{
 document.getElementById('boot-message').hidden=true;
 window.__HM_GAME_LOOP__?.resume();
});

const loading=createGameLoading({ui,uiKitReady,loadingAssets:uiLoadingAssets,labels:{loading:t('loading.main'),preparing:t('loading.preparing'),failed:t('loading.failed')}});
await loading.run(async({report})=>{await assets.init();await assets.preload({onProgress:report});assets.setupLighting(scene,renderer,{adopt:true});workshop=await buildWorkshop(world);sheet=createLeather(scene,workshop.env,workshop.restSurface);sheet.update(0);await audio.init().catch(()=>{});});
ready=!!sheet;sync();if(queued&&ready)startFresh();
