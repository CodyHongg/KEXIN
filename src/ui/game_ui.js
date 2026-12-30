import { locale, t } from '../../runtime/i18n.js';
import { setIconArt, setSurfaceArt } from '../../runtime/ui-art.js';
export const uiPhases = ['cover','craft','naming','finished'];
export const uiDefaultState = { ready:true,prompt:'沿着纹样，慢慢刻下去。',step:3,choices:[{label:'晴',icon:'☀',color:'#c18c50'}],selected:0,nextLabel:'敲打',nextEnabled:true,stray:false,breath:.5,workName:'雨夜听风' };
const glyphs={leaf:'M4 21c5-4 7-8 10-15m-8 12C3 11 6 8 10 6c1 4 0 8-4 12Zm4-4C10 7 15 4 20 2c0 6-4 10-10 12Zm-3 5c4-5 8-6 14-7-2 5-7 8-14 7Z',home:'M2 11 12 2l10 9h-4v10h-5v-7h-3v7H6V11Z',retry:'M5 8a8 8 0 1 1-1 7m0-13v7h7',heart:'M12 21 3 12C-2 5 7 1 12 7c5-6 14-2 9 5Z',tool:'m3 21 3 1 8-10-2-2Zm10-12 2 2 7-8-2-2Z',grain:'M3 10 10 3m-7 13L16 3M3 22 22 3M9 22 22 9m-7 13 7-7'};
const icon = (name='leaf') => `<svg aria-hidden="true" viewBox="0 0 24 24" class="ku-icon ku-${name}"><path d="${glyphs[name]}"/></svg>`;
const corners = '<span class="ku-rim" aria-hidden="true"><i></i><i></i><i></i><i></i></span>';
const unit = x=>Math.max(0,Math.min(1,Number(x)||0));
export function mountUi(root, options={}) {
 const {handlers={},assets={}}=options;
 const init=options.initialState??options.state??{};
 let state={...uiDefaultState,workName:'',revealing:false,...init}, phase='cover', loading={phase:'ready'}, urls={}, dead=false;
 const host=document.createElement('div'); host.setAttribute('data-hm-ui','game_ui');
 // Keep the recovery button explicit: a stray cut pauses drawing until it is decorated.
 const recoveryLabel = {
  zh: '化作叶纹，继续刻线', en: 'Turn into a leaf and continue', ja: '葉にして続ける',
  ko: '잎으로 바꾸고 계속', ar: 'حوّل العلامة إلى ورقة وتابع', fr: 'En faire une feuille et continuer',
  de: 'Als Blatt verzieren und weiter', es: 'Convertir en hoja y seguir'
 }[locale] || t('action.leaf');
 host.innerHTML=`
 <section class="ku-cover" data-page="cover">
  <div class="ku-cover-core">
   <header class="ku-panel ku-cover-plate">${corners}
    <div class="ku-content">
     <h1 class="ku-brand-line"><span>${t('ui.game_ui.title')}</span><span class="ku-seal">${t('ui.game_ui.seal')}</span></h1>
     <p class="ku-tag">${t('ui.game_ui.tag')}</p>
    </div>
   </header>
   <div class="ku-start-slot">
    <button type="button" id="hm-game-start" class="ku-btn ku-primary" data-hm-action="start-game">${icon()}<span>${t('easy.start')}</span>${icon()}</button>
    <button type="button" class="ku-btn ku-manual" data-hm-action="manual">${icon('tool')}<span>${t('easy.manual')}</span></button>
    <div class="ku-loading" role="status" hidden><span class="ku-status"></span><span class="ku-percent"></span><progress max="1" value="0"></progress></div>
   </div>
  </div>
 </section>
 <section class="ku-craft" data-page="craft">
  <header class="ku-craft-head">
   <button type="button" class="ku-btn ku-leave" data-hm-action="leave" aria-label="${t('ui.game_ui.home')}" title="${t('ui.game_ui.home')}">${icon('home')}</button>
   <button type="button" class="ku-btn ku-sound" data-hm-action="sound" aria-pressed="true" aria-label="${t('action.sound')}" title="${t('action.sound')}">
    <svg class="ku-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 9h4l6-5v16l-6-5H3z"/><g fill="none" stroke-width="1.7" stroke-linecap="round"><path class="sound-on" d="M16 8q4 4 0 8M19 5q7 7 0 14"/><path class="sound-off" d="M16 9l6 6m-6 0 6-6"/></g></svg>
   </button>
   <h2 aria-live="polite"></h2>
   <div class="ku-progress" hidden>
    <span class="ku-breath" aria-hidden="true" hidden><i></i>${icon()}</span>
    <span class="ku-tool-step"></span><progress max="100" value="0"></progress><span class="ku-count"></span>
   </div>
  </header>
  <dialog class="ku-exit" aria-labelledby="ku-exit-label">
    <p id="ku-exit-label">${t('action.leave')}</p>
    <div class="ku-buttons">
     <button type="button" class="ku-btn ku-primary" data-hm-action="stay" autofocus>${t('action.continue')}</button>
     <button type="button" class="ku-btn" data-hm-action="discard">${t('ui.game_ui.home')}</button>
    </div>
   </dialog>
   <div class="ku-craft-tools">
   <div class="ku-panel ku-choices-card">${corners}<div class="ku-caption ku-step-label"></div><div class="ku-choices"></div></div>
   <div class="ku-panel ku-leaf-card">${corners}
    <button type="button" class="ku-btn ku-primary ku-leaf-action" data-hm-action="leaf" title="${t('ui.game_ui.leaf')}">${icon()}<span>${recoveryLabel}</span></button>
   </div>
   <div class="ku-panel ku-next-card">${corners}
    <button type="button" class="ku-btn ku-primary ku-next" data-hm-action="next"><span></span><span aria-hidden="true">&#8594;</span></button>
   </div>
  </div>
  <button type="button" class="ku-btn ku-primary ku-skip" data-hm-action="skip" hidden><span>${t('action.skip')}</span><span aria-hidden="true">&#8594;</span></button>
 </section>
 <section class="ku-name-page" data-page="naming"><form class="ku-panel ku-naming" aria-labelledby="ku-name-title">${corners}<div class="ku-sprig" aria-hidden="true"></div><div class="ku-content"><h2 id="ku-name-title">${t('ui.game_ui.naming')}</h2><div class="ku-rule">${icon()}</div><label class="ku-input-wrap"> <input type="text" maxlength="28" enterkeyhint="done" aria-label="${t('ui.game_ui.work')}" placeholder="${t('ui.game_ui.placeholder')}" autocomplete="off">${icon()}</label><div class="ku-palette" id="ku-palette" hidden></div><div class="ku-buttons"><button type="button" class="ku-btn ku-keys" aria-controls="ku-palette" aria-expanded="false">${t('ui.game_ui.keys')}</button><button class="ku-btn ku-primary" type="submit" data-hm-action="confirm">${t('ui.game_ui.confirm')}</button></div></div></form></section>
 <section class="ku-finish-page" data-page="finished"><article class="ku-panel ku-finish">${corners}<div class="ku-content"><h2>${t('ui.game_ui.finished')}</h2><div class="ku-name-row"><span>${t('ui.game_ui.work')}</span><button type="button" class="ku-btn ku-rename" data-hm-action="rename" title="${t('ui.name')}"><span class="ku-work-name"></span><svg viewBox="0 0 24 24" class="ku-icon" aria-hidden="true"><path d="M4 16L16 4l4 4L8 20l-5 1zM13 7l4 4"/></svg></button></div><div class="ku-result-grid"><div class="ku-sample" aria-hidden="true"></div><ul class="ku-inscriptions"><li>${icon()}<span>${t('ui.game_ui.pattern')}</span></li><li>${icon('tool')}<span>${t('ui.game_ui.handmade')}</span></li><li>${icon('grain')}<span>${t('ui.game_ui.material')}</span></li><li>${icon('heart')}<span>${t('ui.game_ui.quiet')}</span></li></ul></div><p class="ku-note">${t('ui.game_ui.line1')}<br>${t('ui.game_ui.line2')}</p><div class="ku-buttons"><button type="button" class="ku-btn ku-primary" data-hm-action="retry">${icon('retry')}${t('ui.game_ui.retry')}</button><button type="button" class="ku-btn" data-hm-action="home">${icon('home')}${t('ui.game_ui.home')}</button></div></div></article></section>`;
 root.append(host);
 const q=s=>host.querySelector(s), pages=[...host.querySelectorAll('[data-page]')], controller=new AbortController();
 const on=(el,type,fn)=>el.addEventListener(type,fn,{signal:controller.signal});
 const action=id=>q(`[data-hm-action="${id}"]`);
 const input=q('input'), palette=q('.ku-palette'), keys=q('.ku-keys'), choicebox=q('.ku-choices'), next=action('next');
 const sound=action('sound'),head=q('.ku-craft-head');
 const setSound=on=>sound.setAttribute('aria-pressed',String(on));
 const choiceNodes=[];
 const progress=q('.ku-progress'), meter=q('.ku-progress progress'), count=q('.ku-count'), submit=action('confirm');
 let composing=false, lastPercent=-1;
 const steps=[t('ui.game_ui.weather'),t('ui.game_ui.wet'),t('ui.game_ui.pattern'),t('ui.game_ui.carve'),t('ui.game_ui.hammer'),t('ui.game_ui.dye'),t('ui.game_ui.oil')];
 const toggleKeys=open=>{palette.hidden=!open; keys.setAttribute('aria-expanded',String(open)); keys.textContent=open?t('ui.game_ui.closeKeys'):t('ui.game_ui.keys');};
 function renderPhase(){
  const busy=loading.phase==='loading'||loading.phase==='failed'; const view=busy?'cover':phase;
  host.dataset.phase=view;
  pages.forEach(el=>el.hidden=el.dataset.page!==view);
  action('start-game').hidden=busy; action('start-game').disabled=busy||!state.ready;
  action('manual').hidden=busy;
  action('manual').disabled=busy||!state.ready;
  // Keep one accessible mute button on the workbench and on the completed piece.
  const soundParent=view==='craft'&&!state.revealing?head:host;
  if(sound.parentNode!==soundParent)soundParent.appendChild(sound);
  sound.hidden=view==='cover';
  q('.ku-loading').hidden=!busy;
  if(busy){const p=unit(loading.progress??(loading.total?loading.completed/loading.total:0));q('.ku-loading progress').value=p;q('.ku-percent').textContent=t('ui.game_ui.percent',{value:Math.round(p*100)});q('.ku-status').textContent=loading.phase==='failed'?t('ui.game_ui.failed'):(loading.stage||t('ui.game_ui.loading'));}
 }
 function setPhase(value) {
  if(dead||!uiPhases.includes(value)||value===phase)return;
  toggleKeys(false);
  composing=false;
  phase=value;
  renderPhase();
  if(value==='craft'){
   setProgress(0);
   if(state.revealing)setState({revealing:false});
  }
  if(value==='naming'){
   syncViewport();
   q('form').scrollTop=0;
   if(!window.matchMedia?.('(pointer: coarse)').matches)input.focus({preventScroll:true});
  }
 }
 function setProgress(value) {
  // The completion action should never look available at 99.5%.
  const percent=Math.floor(unit(value)*100);
  if(dead||lastPercent===percent)return;
  lastPercent=percent;
  meter.value=percent;
  count.textContent=t('ui.game_ui.percent',{value:percent});
 }
 function setLoading(value){if(dead)return;loading=typeof value==='number'?{phase:value>=1?'ready':'loading',progress:value}:(value??{phase:'idle'});renderPhase();}
 function renderName(){
  const name=String(state.workName??'');
  submit.disabled=composing||!name.trim();
  if(!composing&&input.value!==name)input.value=name;
  const label=name.trim()||t('ui.game_ui.untitled');
  if(q('.ku-work-name').textContent!==label)q('.ku-work-name').textContent=label;
 }
 function setState(patch={}){
  if(dead)return;
  if('workName' in patch && Object.keys(patch).length===1){
   state.workName=patch.workName;
   renderName();
   return;
  }
  if('step' in patch && patch.step!==state.step){
   state.revealing=false;
   setProgress(0);
  }
  state={...state,...patch};
  host.dataset.step=state.step;
  host.dataset.easy=String(!!state.easy);
  setSound(!state.muted);
  action('skip').firstElementChild.textContent=t(state.easy?'easy.skip':'action.skip');
  if(phase==='finished'&&state.motif){
   q('.ku-inscriptions li span').textContent=state.motif.label;
   const sample=q('.ku-sample');
   const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
   svg.setAttribute('viewBox','0 0 1000 640');
   for(const d of state.motif.paths){
    const path=document.createElementNS(svg.namespaceURI,'path');
    path.setAttribute('d',d);svg.append(path);
   }
   sample.replaceChildren(svg);
  }
  action('skip').hidden=!state.revealing;
  q('.ku-craft-head').hidden=q('.ku-craft-tools').hidden=!!state.revealing;
  progress.hidden=![1,3,6].includes(state.step);
  meter.setAttribute('aria-label',steps[state.step]??'');
  if('progress' in patch||lastPercent<0)setProgress(patch.progress??0);

  const prompt=state.prompt===uiDefaultState.prompt?t('ui.game_ui.prompt'):(state.prompt??'');
  const heading=q('.ku-craft-head h2');
  if(heading.textContent!==prompt)heading.textContent=prompt;
  q('.ku-step-label').textContent=steps[state.step]??'';
  q('.ku-tool-step').textContent=steps[state.step]??'';

  const list=Array.isArray(state.choices)?state.choices:[];
  list.forEach((choice,i)=>{
   if(!choiceNodes[i]){const el=document.createElement('button');el.type='button';el.className='ku-btn ku-choice';el.dataset.hmAction='choose';el.dataset.index=i;el.setAttribute('aria-keyshortcuts',String(i+1));el.innerHTML='<span class="ku-choice-icon" aria-hidden="true"></span><span></span>';choicebox.append(el);choiceNodes[i]=el;}
   const el=choiceNodes[i];el.hidden=false;el.setAttribute('aria-pressed',String(state.selected===i));
   const [symbol,label]=el.children;const v=String(choice?.icon??'');
   if(choice?.paths?.length){if(symbol.dataset.motif!==v){const ns='http://www.w3.org/2000/svg';const svg=document.createElementNS(ns,'svg');svg.setAttribute('viewBox','65 90 875 465');svg.setAttribute('width','34');svg.setAttribute('height','25');svg.setAttribute('fill','none');svg.setAttribute('stroke','currentColor');svg.setAttribute('stroke-width','17');svg.setAttribute('stroke-linecap','round');for(const d of choice.paths){const p=document.createElementNS(ns,'path');p.setAttribute('d',d);svg.append(p);}symbol.replaceChildren(svg);symbol.dataset.motif=v;}}
   else{delete symbol.dataset.motif;if(symbol.textContent!==v||symbol.firstElementChild)symbol.textContent=v;}
   const labelValue=choice?.label===uiDefaultState.choices[0].label?t('ui.game_ui.sun'):String(choice?.label??'');if(label.textContent!==labelValue)label.textContent=labelValue;
   symbol.style.color=choice?.color??'';
  });
  for(let i=list.length;i<choiceNodes.length;i++)choiceNodes[i].hidden=true;
  q('.ku-choices-card').hidden=!list.length;
  choicebox.style.setProperty('--choices',list.length);
  next.firstElementChild.textContent=state.nextLabel===uiDefaultState.nextLabel?t('ui.game_ui.next'):(state.nextLabel??'');q('.ku-next-card').hidden=!state.nextLabel||state.stray||(state.step===3&&!state.nextEnabled);
  next.disabled=!state.nextEnabled||state.stray;
  q('.ku-leaf-card').hidden=!state.stray;
  const breath=q('.ku-breath');breath.hidden=state.step!==1;breath.classList.toggle('ku-auto',state.breath==null);breath.style.setProperty('--breath',unit(state.breath));
  renderName();
  renderPhase();
 }
 function setAssets(value={}){
  if(dead)return; urls=value?.urls??value??{};
  host.querySelectorAll('.ku-panel,.ku-btn,.ku-start-slot').forEach(el=>{if(urls['walnut-grain'])setSurfaceArt(el,{image:urls['walnut-grain'],size:'155px',color:el.classList.contains('ku-primary')?'#592a1c':'#2a1c13',blend:'soft-light'});else {el.style.removeProperty('background-image');delete el.dataset.hmSurface;}});
  const sprig=q('.ku-sprig');if(urls['tooled-sprig']){sprig.replaceChildren();setIconArt(sprig,{image:urls['tooled-sprig']});}else{sprig.replaceChildren();sprig.style.removeProperty('background-image');delete sprig.dataset.hmIcon;}

 }
 // Use the visual viewport when a mobile keyboard obscures the bottom of the page.
 function syncViewport(){
  const viewport=window.visualViewport;
  if(!viewport||phase!=='naming'||viewport.scale!==1)return;
  const page=q('.ku-name-page');
  page.style.height=viewport.height+'px';
  page.style.top=viewport.offsetTop+'px';
  page.classList.toggle('ku-keyboard-open',viewport.height<window.innerHeight*.82);
 }
 if(window.visualViewport){
  on(window.visualViewport,'resize',syncViewport);
  on(window.visualViewport,'scroll',syncViewport);
 }
 function nameChanged(value,e){
  if(phase!=='naming'||composing)return;
  if(value.length>input.maxLength)value=value.slice(0,input.maxLength).replace(/[\uD800-\uDBFF]$/, '');
  setState({workName:value});
  handlers.name?.(value,e);
 }
 const words=t('ui.game_ui.characters').split('|').map(word=>word.trim()).filter(Boolean);
 const joinWords=!['zh','ja','ko'].includes(locale);
 for(const word of words){
  const b=document.createElement('button');
  b.type='button';b.className='ku-btn';b.textContent=word;
  on(b,'click',e=>{
   const gap=joinWords&&input.value.trimEnd()?' ':'';
   nameChanged(input.value.trimEnd()+gap+word,e);
  });
  palette.append(b);
 }
 const del=document.createElement('button');
 del.type='button';del.className='ku-btn ku-del';del.textContent=t('ui.game_ui.delete');
 on(del,'click',e=>nameChanged(Array.from(input.value).slice(0,-1).join(''),e));palette.append(del);
 const buttons=Array.from(palette.children);
 on(keys,'click',()=>toggleKeys(palette.hidden));
 on(q('form'),'keydown',e=>{
  if(e.isComposing||composing||e.keyCode===229||e.altKey||e.ctrlKey||e.metaKey)return;
  if(e.key==='Escape'&&!palette.hidden){
   e.preventDefault();toggleKeys(false);input.focus();return;
  }
  if((e.target===input||e.target===keys)&&e.key==='ArrowDown'){
   e.preventDefault();toggleKeys(true);buttons[0].focus();return;
  }
  const i=buttons.indexOf(e.target);
  if(i<0||!['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(e.key))return;
  e.preventDefault();
  const style=getComputedStyle(palette), columns=style.gridTemplateColumns.split(' ').length;
  const right=style.direction==='rtl'?-1:1;
  const delta={ArrowLeft:-right,ArrowRight:right,ArrowUp:-columns,ArrowDown:columns}[e.key];
  buttons[(i+delta+buttons.length)%buttons.length].focus();
 });
 on(input,'compositionstart',()=>{composing=true;submit.disabled=true;});
 on(input,'compositionend',e=>{composing=false;nameChanged(input.value,e);});
 on(input,'input',e=>{if(!e.isComposing)nameChanged(input.value,e);});
 on(q('form'),'submit',e=>{
  e.preventDefault();
  if(phase!=='naming'||composing||!input.value.trim())return;
  if(handlers.confirm)handlers.confirm(input.value,e);
  else setPhase('finished');
 });
 const exit=q('.ku-exit');
 on(action('leave'),'click',()=>{
  if(phase!=='craft'||state.revealing)return;
  handlers.cancel?.();
  if(state.step===0)handlers.home?.();
  else exit.showModal();
 });
 on(action('stay'),'click',()=>exit.close());
 on(action('discard'),'click',()=>{exit.close();handlers.home?.();});
 on(exit,'close',()=>{if(phase==='craft')document.getElementById('game')?.focus({preventScroll:true});});
 on(action('sound'),'click',()=>handlers.toggleSound?.());
 on(action('skip'),'click',e=>{if(phase==='craft'&&state.revealing)handlers.skip?.(e);});
 on(choicebox,'click',e=>{const b=e.target.closest('button');if(b&&choicebox.contains(b))handlers.choose?.(Number(b.dataset.index),e);});
 on(next,'click',e=>{if(state.nextEnabled)handlers.next?.(e);});on(action('leaf'),'click',e=>handlers.leaf?.(e));
 on(action('start-game'),'click',e=>{if(handlers.start)handlers.start(e);else setPhase('craft');});
 on(action('manual'),'click',()=>handlers.manual?.());
 on(action('rename'),'click',()=>handlers.rename?.());
 on(action('retry'),'click',e=>{if(handlers.retry)handlers.retry(e);else setPhase('craft');});
 on(action('home'),'click',e=>{if(handlers.home)handlers.home(e);else setPhase('cover');});
 setState();setAssets(assets);
 return {setSound,exitOpen:()=>exit.open,setPhase,setState,setProgress,setAssets,setLoading,setBreath(value){const breath=q('.ku-breath');breath.classList.remove('ku-auto');breath.style.setProperty('--breath',unit(value));},getPhase:()=>phase,destroy(){if(dead)return;dead=true;controller.abort();host.remove();}};
}
