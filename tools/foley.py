"""Generate the four workshop sound effects from noise and damped impulses."""
from pathlib import Path
import hashlib, json, math, random, struct, wave

root = Path(__file__).resolve().parents[1]
manifest = root / 'audio-manifest.json'
data = json.loads(manifest.read_text())
rate = 24000
rng = random.Random(93)
for key, seconds in [('rain', 6), ('cut', .19), ('stamp', .26), ('pulse', .32)]:
    path = root / 'assets/audio' / (key + '.wav')
    samples = bytearray()
    low = 0
    for i in range(int(seconds*rate)):
        t = i/rate
        noise = rng.uniform(-1, 1)
        low += .29*(noise-low)
        if key == 'rain':
            v = .49*low + .08*noise
        elif key == 'cut':
            v = (noise-low)*.24*math.sin(math.pi*t/seconds)**2
        else:
            f = 178 if key == 'stamp' else 92
            v = .53*math.sin(2*math.pi*f*t)*math.exp(-26*t) + .4*noise*math.exp(-135*t)
        samples.extend(struct.pack('<h', round(v*32767)))
    with wave.open(str(path), 'wb') as w:
        w.setparams((1,2,rate,0,'NONE',''))
        w.writeframes(samples)
    slot = data['slots'][key]
    slot.pop('processing',None)
    slot['generated'] = dict(status='ready',resource=path.relative_to(root).as_posix(),
                             sha256=hashlib.sha256(path.read_bytes()).hexdigest())
manifest.write_text(json.dumps(data,ensure_ascii=False,indent=2)+'\n')
