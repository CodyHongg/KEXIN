import {t} from '../../runtime/i18n.js';
// 工坊界面制作期间使用的可操作备用层；正式界面就绪后不会挂载此层。
const el=(tag,className,text)=>{const node=document.createElement(tag);if(className)node.className=className;if(text)node.textContent=text;return node;};
export function mountHandworkFallback(handlers){
 const root=el('div','craft-standby');root.dataset.hmUi='handwork-fallback';document.body.append(root);
 let phase='cover',data={},field,confirm,breathing,keydown=false;
 const svgNs='http://www.w3.org/2000/svg';
 function button(label,fn){const b=el('button','craft-button',label);b.type='button';b.addEventListener('click',fn);return b;}
 function show(){
  root.replaceChildren();field=confirm=breathing=null;root.dataset.craftPhase=phase;
  if(phase==='cover'){
   const card=el('section','craft-cover');card.append(el('div','craft-seal',t('ui.seal')),el('h1','craft-title',t('game.title')),el('p','',t('ui.subtitle')));
   const start=button(t('ui.start'),handlers.start);start.id='hm-game-start';start.disabled=!data.ready;
   card.append(start);if(!data.ready)card.append(el('small','',t('loading.main')));root.append(card);return;
  }
  if(phase==='craft'){
   const top=el('header','craft-prompt',data.prompt);top.setAttribute('aria-live','polite');root.append(top);
   const bar=el('div','craft-bar');
   if(data.step===1){const breath=el('div','craft-breath');breath.setAttribute('aria-label',t('ui.breathe'));breathing=el('i');breath.append(breathing);root.append(breath);}
   for(const [i,c] of (data.choices??[]).entries()){
    const b=button('',()=>handlers.choose(i));b.classList.add('craft-choice');b.setAttribute('aria-pressed',i===data.selected?'true':'false');b.setAttribute('aria-keyshortcuts',String(i+1));
    if(c.paths){const svg=document.createElementNS(svgNs,'svg');svg.setAttribute('viewBox','65 90 875 465');svg.setAttribute('aria-hidden','true');for(const d of c.paths){const p=document.createElementNS(svgNs,'path');p.setAttribute('d',d);svg.append(p);}b.append(svg);}
    else if(c.color&&data.step===5){const dot=el('i','craft-swatch');dot.style.background=c.color;b.append(dot);}
    else{const icon=el('span','craft-glyph',c.symbol??'');if(c.color)icon.style.color=c.color;b.append(icon);}
    b.append(el('span','',c.label));bar.append(b);
   }
   if(data.stray){const note=button(t('action.leaf'),handlers.leaf);note.classList.add('craft-leaf');bar.append(note);}
   else if(data.nextLabel){const b=button(data.nextLabel,handlers.next);b.classList.add('craft-next');b.disabled=!data.nextEnabled;bar.append(b);}
   root.append(bar);return;
  }
  const card=el('section','craft-end');root.append(card);
  if(phase==='naming'){
   card.append(el('h2','',t('ui.name')));const row=el('div','craft-name-row');field=el('input');field.type='text';field.value=data.workName??'';field.setAttribute('aria-label',t('ui.nameField'));field.placeholder=t('ui.game_ui.placeholder');field.maxLength=28;
   field.addEventListener('compositionstart',()=>keydown=true);field.addEventListener('compositionend',()=>{keydown=false;handlers.name(field.value);});field.addEventListener('input',()=>{if(!keydown)handlers.name(field.value);});field.addEventListener('keydown',e=>{if(e.key==='Enter'&&!e.isComposing&&!keydown)handlers.confirm(field.value);});
   confirm=button(t('ui.confirm'),()=>handlers.confirm(field.value));confirm.disabled=!field.value.trim();row.append(field,confirm);card.append(row);
  }else{
   card.append(el('small','',t('ui.finished')),el('h2','craft-work-name',data.workName));const row=el('div','craft-name-row');row.append(button(t('ui.retry'),handlers.retry),button(t('ui.home'),handlers.home));card.append(row);
  }
 }
 show();return {setPhase(value){if(value===phase)return;phase=value;show();},getPhase(){return phase;},setState(patch){const changed=Object.keys(patch);data={...data,...patch};if(phase==='naming'&&changed.every(k=>k==='workName')){if(confirm)confirm.disabled=!data.workName.trim();return;}show();},setBreath(p){if(breathing){breathing.style.transform=`scale(${.52+p*.48})`;breathing.style.opacity=.56+p*.44;}},setLoading(){return false;},setAssets(){}};
}
