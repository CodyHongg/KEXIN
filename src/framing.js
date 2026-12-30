import { MathUtils } from 'three';
import { SW, SD } from './leather.js';

// Fit the projected leather, including its wider near edge, inside the space between the controls.
// Use an asymmetric lens so picking still uses the same projection as the visible scene.
export function frameWorkshop(cam, camera, canvas, { phase, step, surface, final, easy, duration = 0 }) {
  const { width:w, height:h } = canvas.getBoundingClientRect();
  if (!w || !h) return;
  const aspect = w/h, portrait = w<=h;
  const y = surface + .028;
  camera.clearViewOffset();
  if (phase==='cover' || (!final && step===0)) {
    const lens = portrait ? .555/aspect : Math.max(.37,.67/aspect);
    cam.focus({
      position:portrait ? [0,3.38,4.48] : [0,3.18,4.50],
      lookAt:portrait ? [0,1.43,.12] : [0,1.30,0],
      fov:MathUtils.radToDeg(2*Math.atan(lens)), duration
    });
    return;
  }
  let position, lookAt, scale, shiftX=0, shiftY=0;
  if (final) {
    // The portrait card occupies the bottom third, the landscape card the right two fifths.
    const showing = phase==='craft';
    const depth = 4.1, rise = .94, dist = Math.hypot(depth,rise);
    const availableWidth = showing ? .91 : portrait ? .92 : .545;
    const availableHeight = showing ? .78 : portrait ? .51 : .78;
    scale = Math.min(w*availableWidth/(SW+.23),h*availableHeight/(SD+.17))*dist;
    if (!showing) {
      if (portrait) shiftY=-.12*h;
      else shiftX=-.20*w;
    }
    lookAt=[.07,y+1.32,.65];
    position=[.07,lookAt[1]+rise,lookAt[2]+depth];
  } else {
    // Keep the eye under the beams and align the projected horizontal axis with the long edge.
    const rise=3.69-y, depth=portrait ? .79 : 1.31, dist=Math.hypot(depth,rise);
    lookAt=[.07,y,.22];
    position=[.07+depth*Math.sin(-.084),3.69,.22+depth*Math.cos(-.084)];
    const near=dist-depth*SD/(2*dist), far=dist+depth*SD/(2*dist);
    const bottom=SD*rise/(2*dist*near), top=SD*rise/(2*dist*far);
    const hasChoices=step===2||step===5||(!easy&&step===4);
    const widthRatio=portrait ? .936 : hasChoices ? .633 : step===1 ? .805 : .92;
    const above=Math.max(h*.20,Math.min(82,h*.25)), below=portrait ? Math.min(155,h*.30) : .055*h;
    scale=Math.min(w*widthRatio*near/SW,(h-above-below)/(top+bottom));
    shiftX=!portrait && hasChoices ? .01*w : 0;
    shiftY=(above-below)/2 - scale*(bottom-top)/2;
  }
  camera.setViewOffset(w,h,-shiftX,-shiftY,w,h);
  cam.focus({position,lookAt,fov:MathUtils.radToDeg(2*Math.atan(h/(2*scale))),duration});
}
