// Browser regression helper. Run only on a new test game after its Start button becomes enabled.
// These exercises use UI events and the real camera projection, with a fixed simulation timestep.
function createPlaythrough(){
 const q=s=>document.querySelector(s);
 const ui=q('[data-hm-ui]'), canvas=q('#game');
 const game=window.__HM_GAME_LOOP__, scene=window.__HM_SCENE__();
 const action=id=>q('[data-hm-action="'+id+'"]');
 const check=(value,why)=>{if(!value)throw new Error(why)};
 const visible=e=>!!e?.getClientRects().length;
 let face,camera,paths=[];
 scene.traverse(o=>{if(o.material?.name==='Working leather')face=o});
 check(face,'Missing work surface');
 const before=face.onBeforeRender;
 face.onBeforeRender=function(renderer,scene,eye,...args){
  if(eye.isPerspectiveCamera)camera=eye;
  return before.apply(this,arguments);
 };
 game.render();
 face.onBeforeRender=before;
 check(camera,'Missing camera');
 function state(){
  return {phase:ui.dataset.phase,step:+ui.dataset.step,progress:q('.ku-progress progress').value,
   next:visible(action('next'))&&!action('next').disabled,stray:visible(action('leaf')),
   reveal:visible(action('skip')),name:q('input').value};
 }
 function tick(ms=34){
  game.pause();
  try{game.advance(ms)}finally{game.resume()}
 }
 function expectStep(s){check(state().phase==='craft'&&state().step===s,JSON.stringify(state())+' expected '+s)}
 function click(btn){
  check(visible(btn)&&!btn.disabled,'Unavailable action '+btn?.dataset.hmAction+' '+JSON.stringify(state()));
  btn.click();
 }
 function choose(i){
  const btn=q('.ku-choice[data-index="'+i+'"]');
  if(state().step===2){
   paths=[...btn.querySelectorAll('path')].flatMap(p=>p.getAttribute('d').split(/\s(?=M)/)).map(d=>{
    const p=document.createElementNS('http://www.w3.org/2000/svg','path');
    p.setAttribute('d',d);
    const n=Math.ceil(p.getTotalLength()/9);
    return Array.from({length:n+1},(_,i)=>{
     const point=p.getPointAtLength(i/n*p.getTotalLength());
     return [point.x/1000,point.y/640];
    });
   });
  }
  click(btn);
 }
 function screen([u,v]){
  const r=canvas.getBoundingClientRect(),{width,height}=face.geometry.parameters;
  const ndc=face.localToWorld(face.position.clone().set((u-.5)*width,0,(v-.5)*height)).project(camera);
  return [r.x+(1+ndc.x)*.5*r.width,r.y+(1-ndc.y)*.5*r.height];
 }
 function pointer(kind,point,id=12){
  const [clientX,clientY]=screen(point);
  if(kind==='down')check(document.elementFromPoint(clientX,clientY)===canvas,'Blocked leather at '+clientX+','+clientY);
  canvas.dispatchEvent(new PointerEvent('pointer'+kind,{bubbles:true,cancelable:true,pointerId:id,pointerType:'touch',
   clientX,clientY,button:0,buttons:kind==='up'?0:1}));
 }
 function drag(points){
  pointer('down',points[0]);
  for(const point of points.slice(1))pointer('move',point);
  pointer('up',points.at(-1));
 }
 function cover(){
  for(let i=0;i<6&&state().phase==='craft'&&!state().reveal;i++){
   const y=(i+.5)/6;
   drag([[.051,y],[.949,y]]);
  }
  tick();
 }
 function wet(mood=2){
  if(state().phase==='cover')click(action('manual'));
  expectStep(0);choose(mood);expectStep(1);
  check(state().progress===0&&!state().next,'Stale progress after restart');
  pointer('down',[.5,.5]);pointer('cancel',[.5,.5]);
  tick();check(state().progress>0&&!state().next,'Wetting must require motion');
  const before=state().progress;
  drag([[.50,.50],[1.04,.5],[.24,.9],[.74,.9]]);
  tick();
  check(state().progress>before+10,'No new stroke after re-entering the sheet');
  const kept=state().progress;
  click(action('leave'));click(action('stay'));
  check(state().progress===kept,'Cancelling home lost progress');
  cover();check(state().progress===100,'Wetting failed');
  click(action('next'));expectStep(2);
 }
 function carve(motif=0,withStray=false){
  expectStep(2);choose(motif);expectStep(3);
  if(withStray){
   drag([paths[0][0],[.018,.025]]);tick();
   check(state().stray,'Stray detection failed');
   click(action('leaf'));check(!state().stray,'Did not recover');
  }
  for(const path of paths)drag(path);
  tick();
  check(state().next&&state().progress===100,'Carved '+state().progress+'%, stray='+state().stray);
 }
 function stamp(){
  click(action('next'));expectStep(4);
  check(!state().next,'Missing stamp lock');
  for(let i=0;i<6;i++){
   choose(i);drag([[.22+.11*i,.60]]);tick(112);
   scene.traverse(o=>check(o.matrixWorld.elements.every(Number.isFinite)&&o.position.toArray().every(Number.isFinite),'Invalid transform '+o.name));
  }
  drag([[.3,.3]]);drag([[.4,.3]]);
  click(action('next'));expectStep(5);
 }
 function dye(){
  for(let i=0;i<6;i++){
   choose(i);const x=.21+.102*i;
   drag([[x,.3],[x+.06,.4],[x+.085,.5]]);
  }
  tick();click(action('next'));expectStep(6);
 }
 function oil(skip=true){
  cover();
  if(state().phase!=='naming'){
   check(state().reveal,'Oil failed');
   if(skip)click(action('skip'));else tick(8750);
  }
  check(state().phase==='naming','Missing naming panel');
  check(!q('input').value&&action('confirm').disabled,'Invalid initial name state');
 }
 function name(){
  const input=q('input');
  input.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));
  input.value='雨';
  input.form.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));
  check(state().phase==='naming'&&action('confirm').disabled,'IME committed the form too early');
  input.value='';
  input.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true}));
  click(q('.ku-keys'));
  const key=q('.ku-palette button');
  click(key);
  check(input.value.length>0,'Palette did not insert a name');
  // English and other locales insert whole words. Delete removes one code point.
  for(const _ of Array.from(input.value)){
   const expected=Array.from(input.value).slice(0,-1).join('');
   click(q('.ku-del'));check(input.value===expected,'Delete must remove one character');
  }
  check(action('confirm').disabled,'Empty name');
  click(key);click(key);const name=q('input').value;
  click(action('confirm'));
  check(state().phase==='finished'&&q('.ku-work-name').textContent===name,'Name did not persist');
 }
 function run(){
  const results=[];
  for(let i=0;i<3;i++){
   wet([2,0,4][i]);carve(i,i===0);stamp();dye();oil(i!==1);name();
   results.push(state());
   click(action(i===2?'home':'retry'));
  }
  check(state().phase==='cover','Home failed');
  return results;
 }
 return {game,state,tick,drag,screen,click,action,choose,wet,cover,carve,stamp,dye,oil,name,run};
}
