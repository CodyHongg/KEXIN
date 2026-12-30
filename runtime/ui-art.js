// Contract: runtime/ui-art.d.ts.
// Source: URL or {url,columns,rows,index,crop:[x,y,width,height]}.
// Crop coordinates are fractions of the selected cell; inspect the delivered art first.
function source(value) {
  if (!value) return ['none','100% 100%','center'];
  const item = typeof value === 'string' ? {url:value} : value;
  if (typeof item.url !== 'string' || !item.url.trim()) throw new TypeError('UI art needs a URL');
  const columns=item.columns??1, rows=item.rows??1, index=item.index??0;
  if (![columns,rows,index].every(Number.isInteger) || columns<1 || rows<1 || columns>64 || rows>64 || index<0 || index>=columns*rows) throw new RangeError('Invalid UI atlas cell');
  const crop=item.crop??[0,0,1,1];
  if (!Array.isArray(crop) || crop.length!==4 || !crop.every(Number.isFinite)) throw new RangeError('Invalid UI art crop');
  const [x,y,w,h]=crop;
  if (x<0 || y<0 || w<=0 || h<=0 || x+w>1 || y+h>1) throw new RangeError('UI art crop must fit inside its cell');
  return ['url('+JSON.stringify(item.url)+')',columns/w*100+'% '+rows/h*100+'%',(columns===w?50:((index%columns)+x)*100/(columns-w))+'% '+(rows===h?50:(Math.floor(index/columns)+y)*100/(rows-h))+'%',x!==0 || y!==0 || w!==1 || h!==1];
}
const authoredPadding=new WeakMap();
function paddingProperties(style) {
  return Array.from(style).filter(name=>name==='padding' || name.startsWith('padding-'));
}
function contentLayout(element,inset) {
  if (inset===undefined) return;
  if (inset===null) {
    if (authoredPadding.has(element)) {
      for (const name of paddingProperties(element.style)) element.style.removeProperty(name);
      element.style.cssText+=';'+authoredPadding.get(element);
    }
    authoredPadding.delete(element); delete element.dataset.hmArtContent; return;
  }
  if (typeof inset!=='string' || !CSS.supports('padding',inset)) throw new TypeError('contentInset needs a CSS padding value');
  if (!authoredPadding.has(element)) {
    if (!element.style.getPropertyValue('padding') && paddingProperties(element.style).some(name=>!element.style.getPropertyValue(name))) throw new TypeError('Move mixed variable padding to CSS or use explicit side values before setting contentInset; the browser cannot serialize it safely');
    const original=document.createElement('span').style;
    original.cssText=element.style.cssText;
    const padding=new Set(paddingProperties(original));
    for (const name of Array.from(original)) if (!padding.has(name)) original.removeProperty(name);
    authoredPadding.set(element,original.cssText);
  }
  element.style.padding=inset; element.dataset.hmArtContent='safe';
}
function prepare(element,kind) {
  element.dataset.hmArt=kind;
  // Clear generic rectangles, without changing the hit area or focus outline.
  element.style.background='transparent'; element.style.borderColor='transparent'; element.style.borderImage='none';
  element.style.boxShadow='none';
  const position=getComputedStyle(element).position;
  if (!position || position==='static') element.style.position='relative';
  element.style.isolation='isolate';
}
export function setButtonArt(button,{normal,hover,pressed,disabled,contentInset,slice,width='1rem'}={}) {
  if (button.tagName!=='BUTTON') throw new TypeError('setButtonArt needs a native button');
  const states={normal:source(normal),hover:source(hover??normal),pressed:source(pressed??normal),disabled:source(disabled??normal)};
  if (slice!=null && Object.values(states).some(values=>values[3])) throw new TypeError('Nine-slice needs whole frame images; cropped sources stretch');
  contentLayout(button,contentInset); prepare(button,'button');
  for (const [state,values] of Object.entries(states)) for (let i=0;i<3;i++) button.style.setProperty('--hm-art-'+state+'-'+['image','size','position'][i],values[i]);
  button.dataset.hmArtSliced=slice==null?'false':'true';
  button.style.setProperty('--hm-art-button-slice',slice==null?'0':String(slice));
  button.style.setProperty('--hm-art-button-width',slice==null?'0px':String(width));
  return button;
}
// slice/width are explicit CSS border-image-slice/border-width values; prefer percentages
// (e.g. slice:'24%') so the frame survives resolution tiers. contentInset keeps text inside.
// Frame-only art needs a separately shaped inner fill; no solid fill is invented here.
export function setPanelArt(panel,{image,slice,width='1rem',contentInset}={}) {
  const values=source(image);
  if (slice!=null && values[3]) throw new TypeError('Nine-slice needs a whole frame image; cropped sources use stretch mode');
  contentLayout(panel,contentInset); prepare(panel,'panel');
  for (let i=0;i<3;i++) panel.style.setProperty('--hm-art-panel-'+['image','size','position'][i],values[i]);
  panel.style.setProperty('--hm-art-panel-slice',slice==null?'0':String(slice));
  panel.style.setProperty('--hm-art-panel-width',slice==null?'0px':String(width));
  panel.dataset.hmArtSliced=slice==null?'false':'true'; return panel;
}
// A seamless surface paints the element itself, so CSS keeps the shape, border, glow, text and
// every state while the opaque tile repeats underneath. Pass a whole tile, not an atlas cell.
// color needs a blend mode to show through an opaque tile; it defaults to multiply.
export function setSurfaceArt(element,{image,size='auto',color,blend}={}) {
  const item=typeof image==='string'?{url:image}:(image??{});
  if ((item.columns??1)>1 || (item.rows??1)>1 || item.crop) throw new TypeError('Surface art needs a whole seamless tile, not an atlas cell or crop');
  const url=source(image)[0];
  if (typeof size!=='string' || !CSS.supports('background-size',size)) throw new TypeError('Surface size needs a CSS background-size value');
  element.dataset.hmSurface='true';
  element.style.backgroundImage=url;
  element.style.backgroundRepeat='repeat';
  element.style.backgroundSize=size;
  element.style.backgroundPosition='center';
  if (color===undefined) element.style.removeProperty('background-color');
  else element.style.backgroundColor=String(color);
  if (blend===undefined) {
    if (color===undefined) element.style.removeProperty('background-blend-mode');
    else element.style.backgroundBlendMode='multiply';
  } else {
    if (typeof blend!=='string' || !CSS.supports('background-blend-mode',blend)) throw new TypeError('Surface blend needs a CSS background-blend-mode value');
    element.style.backgroundBlendMode=blend;
  }
  return element;
}
// Icon art keeps the source aspect: stretch never touches icons. Use a whole image or an atlas cell.
// tint recolours a monochrome cutout with any CSS colour, so tokens drive normal/hover/disabled states.
export function setIconArt(element,{image,tint}={}) {
  const values=source(image);
  const item=typeof image==='string'?{url:image}:(image??{});
  const atlas=(item.columns??1)>1 || (item.rows??1)>1;
  const cell=atlas || values[3];
  const hasImage=values[0]!=='none';
  element.dataset.hmIcon=hasImage?'true':'placeholder';
  element.style.setProperty('--hm-art-icon-image',values[0]);
  element.style.setProperty('--hm-art-icon-size',cell?values[1]:'contain');
  element.style.setProperty('--hm-art-icon-position',cell?values[2]:'center');
  if(!hasImage || tint===undefined) delete element.dataset.hmIconTint;
  else { element.dataset.hmIconTint='true'; element.style.setProperty('--hm-art-icon-color',String(tint)); }
  return element;
}
