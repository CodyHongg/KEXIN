"""Render 细纹, an original score for 刻·心. Requires NumPy and FFmpeg with libmp3lame.

Run python3 tools/compose_workshop.py to rebuild the bundled loop and its metadata.
Set the FFMPEG environment variable if ffmpeg is outside PATH. No samples are used.
"""
import hashlib
import json
import os
from pathlib import Path
import subprocess

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
FILE = ROOT / 'assets/audio/guqin/slow-grain.mp3'
FFMPEG = os.environ.get('FFMPEG', 'ffmpeg')
SR, DURATION = 24000, 84
N = SR * DURATION
TAU = 2 * np.pi

# Each breath of six seconds carries an open bass voicing and free melodic gestures.
# Pluck events: seconds into phrase, MIDI key, intensity, optional slide in semitones.
PHRASES = (
    ((41,48,57), ((.24,53,.72),(.83,60,.72),(1.95,69,.79),(3.47,67,.60,-.7),(4.08,65,.73))),
    ((43,50,57), ((.16,50,.48),(.46,57,.65),(1.82,62,.62),(3.58,60,.75,-1.4),(5.01,57,.48))),
    ((38,45,53), ((.03,50,.66),(.42,53,.63),(1.62,57,.69),(2.01,65,.78),(3.93,62,.67),(4.57,60,.39))),
    ((36,43,53), ((.20,48,.59),(1.25,55,.54),(2.82,67,.67,-.9),(3.92,60,.55))),
    ((41,48,57), ((.21,53,.58),(.91,60,.67),(1.47,65,.61),(2.40,69,.75,-.6),(4.36,72,.58),(5.21,67,.38))),
    ((45,52,60), ((.31,57,.61),(.69,60,.56),(1.90,64,.64),(3.09,69,.65),(4.42,67,.58,-1.2))),
    ((38,45,53), ((.15,50,.63),(.84,65,.72),(1.50,62,.48),(2.74,57,.58),(4.02,53,.54),(4.86,60,.44))),
    ((43,50,57), ((.42,55,.57),(1.65,62,.64),(3.25,67,.49),(3.72,69,.68,-1.7),(5.35,62,.41))),
    ((46,53,60), ((.08,46,.66),(.62,53,.54),(1.70,60,.65),(2.57,65,.51),(3.62,74,.64),(4.41,72,.56),(5.02,69,.46))),
    ((41,48,57), ((.16,53,.58),(.54,57,.46),(.96,60,.62),(2.20,69,.68,-1.0),(3.22,67,.57),(4.72,65,.62))),
    ((38,45,53), ((.27,50,.58),(1.42,57,.56),(2.12,62,.73,-1.3),(4.34,60,.57),(5.10,57,.44))),
    ((36,43,55), ((.14,48,.58),(.52,55,.41),(1.84,67,.64),(2.75,64,.51),(3.16,62,.43),(4.08,60,.60))),
    ((41,48,57), ((.28,53,.61),(.87,60,.66),(1.82,69,.68),(3.18,67,.51,-.5),(3.86,65,.68),(5.14,57,.40))),
    ((36,43,53), ((.14,48,.5),(1.52,55,.57),(2.70,62,.53),(3.39,60,.64,-1.0),(4.24,53,.37))),
)


def frequency(key):
    return 440 * 2 ** ((key - 69) / 12)


def db(value):
    return 20 * np.log10(max(1e-12, float(value)))


def rms(x):
    return np.sqrt(np.mean(x * x))


def clip01(v):
    return np.clip(v, 0, 1)


def place(bus, signal, when, pan):
    """Wrap all tails into the next bar so the loop plays without a cut."""
    start = round(when * SR) % N
    cut = min(len(signal), N - start)
    for ch, gain in enumerate((np.sqrt(1-pan), np.sqrt(1+pan))):
        bus[ch, start:start+cut] += gain * signal[:cut]
        bus[ch, :len(signal)-cut] += gain * signal[cut:]


def pluck(rng, key, velocity, slide=0):
    # A mobile bridge and silk-string-like inharmonic string. Finger pressure falls
    # just after the pluck, then adds a little delayed vibrato on sustained notes.
    t = np.arange(5 * SR) / SR
    f = frequency(key) * 2 ** (rng.uniform(-.025, .025) / 12)
    press = .13 * np.exp(-t / .04) + slide * np.exp(-(t/.155)**2)
    press += (.035 if slide else .016) * np.sin(TAU * rng.uniform(4,5.1) * t) * clip01((t-.33)/.55)
    phase = TAU * f / SR * np.cumsum(np.exp2(press / 12))
    wave = np.zeros_like(t)
    pos = rng.uniform(.132,.219)
    decay = rng.uniform(.83,1.23) * (234/f)**.29
    for k in range(1, min(17, int(6400 / f) + 1)):
        stiff = k * np.sqrt(1 + .000066 * k*k)
        strength = np.sin(k*np.pi*pos) / (np.sin(np.pi*pos) * k**1.65)
        # Shorter, brighter attack and paired bridge modes sharing the sustain.
        amplitude = np.exp(-t * (1+.37*(k-1)) / decay)
        amplitude *= .78 + .22 * np.cos(TAU * .54 * np.sqrt(k) * t)
        wave += strength * amplitude * np.sin(stiff * phase + rng.uniform(-.31,.31))
    # A tiny percussive wooden response with softly filtered pick friction.
    friction = np.convolve(rng.standard_normal(len(t)), np.hanning(13)/5, 'same')
    transient = friction * .051
    for mode, level in ((136,.061),(243,.053),(416,.04),(857,.028)):
        transient += level * np.sin(TAU * mode * t)
    wave += transient * np.exp(-t/.044)
    envelope = (1-np.exp(-t/.005)) * clip01((5-t)/.45)
    return velocity * envelope * wave * np.clip((260/f)**.20,.76,1.08)


def harmonics(rng, key):
    # Quiet, slowly swelling sympathetic strings below the main plucks.
    t = np.arange(10*SR)/SR
    f = frequency(key)
    swell = np.sin(.5*np.pi*clip01(t/3.35))**2 * np.sin(.5*np.pi*clip01((10-t)/3.75))**2
    bend = .095*np.sin(TAU*rng.uniform(.11,.21)*t)
    phase = TAU * f * rng.uniform(.9987,1.0013)*t + bend + rng.uniform(-np.pi,np.pi)
    return swell * (np.sin(phase)+.26*np.sin(2*phase)+.089*np.sin(3*phase))


def room(signal, rng):
    # Early wooden reflections and a diffuse tail. Circular convolution preserves
    # the atmosphere across the loop point. Keep the low end nearly centred.
    t = np.arange(3*SR) / SR
    impulse = rng.normal(size=len(t)) * np.exp(-3.1*t) * clip01((t-.018)/.05)
    impulse = np.convolve(impulse, np.hanning(8), 'same')
    impulse -= np.convolve(impulse, np.hanning(121)/60, 'same')
    impulse *= .24 / np.linalg.norm(impulse)
    for ms, amp in ((15,.085),(23,.107),(37,-.064),(48,.066),(66,-.058),(97,.044)):
        impulse[round(ms*SR/1000)+int(rng.integers(-31,31))] += amp
    return np.fft.irfft(np.fft.rfft(signal) * np.fft.rfft(impulse,n=N),n=N)


def compose():
    rng = np.random.default_rng(14382)
    dry = np.zeros((2,N))
    bed = np.zeros_like(dry)
    for i,(chord,events) in enumerate(PHRASES):
        for j,key in enumerate(chord):
            for side in (-1,1):
                tone = harmonics(rng,key) * (.060,.040,.023)[j]
                place(bed,tone,6*i-2+.14*j,side*(.24+.16*j))
        for event in events:
            when,key,vel,*slide = event
            place(dry,pluck(rng,key,vel,*slide),6*i+when,(key-59)*.016+rng.uniform(-.075,.075))
    mic = dry.mean(axis=0)+.55*bed.mean(axis=0)
    for ch in range(2):
        dry[ch] += room(mic, rng)
    mix = np.tanh((dry+bed) * .98)
    mix -= mix.mean(axis=1,keepdims=True)
    # Choose a quiet zero crossing in the final rest for encoders padding the tail.
    search = mix[:, -int(SR*.40):]
    score = np.abs(search).sum(axis=0)[1:] + np.abs(np.diff(search,axis=1)).sum(axis=0)
    start = N-search.shape[1]+1+int(np.argmin(score))
    mix = np.roll(mix,-start,axis=1)
    mix *= min(10**(-24/20)/rms(mix), .80/np.max(np.abs(mix)))
    return mix.T.astype('<f4')


def main():
    pcm = compose()
    FILE.parent.mkdir(parents=True,exist_ok=True)
    command = [FFMPEG,'-v','error','-nostdin']
    subprocess.run(command + ['-y','-f','f32le','-ar',str(SR),'-ac','2','-i','-','-ar','48000',
        '-c:a','libmp3lame','-b:a','160k','-write_xing','1','-metadata','title=细纹',
        '-metadata','album=刻·心',str(FILE)],input=pcm.tobytes(),check=True)
    decoded = subprocess.check_output(command + ['-i',str(FILE),'-f','f32le','-ac','2','-ar','48000','-'])
    y = np.frombuffer(decoded,dtype='<f4').reshape(-1,2)
    assert len(y) == DURATION*48000
    peak = db(np.max(np.abs(y)))
    level = db(rms(y))
    boundary = db(np.max(np.abs(y[0]-y[-1])))
    print(f'{DURATION}s, peak {peak:.2f} dBFS, RMS {level:.2f} dBFS, seam {boundary:.2f} dBFS')
    assert peak < -2 and boundary < -44
    manifest_file = ROOT / 'audio-manifest.json'
    manifest = json.loads(manifest_file.read_text(encoding='utf-8'))
    slot = manifest['slots']['guqin']
    slot['description'] = '细纹 · original instrumental loop of synthesized silk-string plucks and soft sympathetic drones.'
    slot['generated'].update(status='ready',resource=FILE.relative_to(ROOT).as_posix(),
                             sha256=hashlib.sha256(FILE.read_bytes()).hexdigest())
    slot['processing'].update(activeRmsDbfs=round(level,3),samplePeakDbfs=round(peak,3),
                              gainDb=round(-24-level,3),trimStartSeconds=0)
    manifest_file.write_text(json.dumps(manifest,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')


if __name__ == '__main__':
    main()
