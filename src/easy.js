// Short, interruptible demonstrations. Advance the real work maps on the simulation clock.
import { W, H } from './leather.js';

const smooth = v => v * v * (3 - 2 * v);
function sweep(sheet, channel) {
  const count = 84;
  let drawn = 0, tip;
  return fraction => {
    const target = Math.ceil(fraction * count);
    while (drawn < target) {
      const row = Math.floor(drawn / 28);
      const offset = smooth((drawn % 28) / 27);
      tip = {x: W * (.065 + .87 * (row % 2 ? 1-offset : offset)), y: H * ((row+.5)/3)};
      sheet.spread(channel, tip.x, tip.y, 160);
      drawn++;
    }
    if (fraction === 1) {
      if (channel === 0) sheet.settleWet();
      else sheet.settleOil();
    }
    return tip;
  };
}

function trace(sheet, onCut) {
  const points = [];
  sheet.guideIndex().forEach((line, k) => {
    for (let i = 0; i < line.length; i += 3) points.push({k, i, p:line[i]});
    points.push({k, i:line.length-1, p:line.at(-1)});
  });
  let drawn = 0, tip;
  return fraction => {
    const target = Math.ceil(fraction * points.length);
    let changed = false;
    while (drawn < target) {
      const {k, i, p} = points[drawn++];
      if (i === 0) sheet.endCut();
      if (sheet.carve(p, k, i).changed) changed = true;
      tip = p;
    }
    if (changed) onCut();
    if (fraction === 1) sheet.endCut();
    return tip;
  };
}

export function startGesture(sheet, step, {color, reduced, onCut}) {
  const time = {1:1.25, 3:3.4, 4:.65, 5:.8, 6:1.12}[step];
  const duration = reduced ? (step === 4 ? .42 : .16) : time;
  let progress = 0;
  let draw;
  switch (step) {
    case 1: draw = sweep(sheet, 0); break;
    case 3: draw = trace(sheet, onCut); break;
    case 4: draw = () => null; break; // The normal hammer animation handles the strike.
    case 5: draw = t => { sheet.tintMotif(color, t); return null; }; break;
    case 6: draw = sweep(sheet, 3); break;
    default: throw new Error('Unexpected gesture');
  }
  return {
    advance(dt) {
      progress = Math.min(1, progress + dt / duration);
      const tip = draw(progress);
      return {tip: reduced ? null : tip, progress, done: progress === 1};
    }
  };
}
