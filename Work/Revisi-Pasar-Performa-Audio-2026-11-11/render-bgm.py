"""Render the game's existing lounge chord progression to one locally playable loop."""
from array import array
from pathlib import Path
import math, subprocess, wave

root = Path(__file__).resolve().parents[2]
out = root / 'Artifacts/Revisi-Pasar-Performa-Audio-2026-11-11'
out.mkdir(parents=True, exist_ok=True)
rate, duration = 22050, 40
chords = [(261.63,329.63,392,493.88,587.33), (220,261.63,329.63,392,493.88),
          (293.66,349.23,440,523.25,659.25), (196,246.94,293.66,349.23,440,659.25),
          (164.81,246.94,329.63,392,493.88)]
samples = array('h')
for n in range(rate * duration):
    t = n / rate
    chord = chords[int(t / 4) % len(chords)]
    phase = t % 4
    pad = min(1, phase / .18) * min(1, (4-phase) / .4)
    value = .13 * pad * sum(math.sin(2*math.pi*f*t) for f in chord) / len(chord)
    beat = t % .5
    melody = chord[(int(t*2) * 3) % len(chord)]
    value += .16 * (1-math.exp(-beat*100)) * math.exp(-beat*8) * math.sin(2*math.pi*melody*t)
    value += .15 * (1-math.exp(-phase*80)) * math.exp(-phase*1.2) * math.sin(math.pi*chord[0]*t)
    value *= min(1, t/.08, (duration-t)/.08)
    samples.append(round(value * 32767))
assert max(abs(v) for v in samples) < 30000
assert math.sqrt(sum(v*v for v in samples)/len(samples))/32767 > .025
wav = out / 'lounge-original.wav'
with wave.open(str(wav), 'wb') as f:
    f.setnchannels(1); f.setsampwidth(2); f.setframerate(rate); f.writeframes(samples.tobytes())
target = root / 'android/app/src/main/assets/www/audio/lounge.m4a'
target.parent.mkdir(parents=True, exist_ok=True)
subprocess.run(['ffmpeg', '-hide_banner', '-loglevel', 'error', '-y', '-i', str(wav),
                '-af', 'loudnorm=I=-20:TP=-2:LRA=7', '-ar', str(rate), '-c:a', 'aac', '-b:a', '96k', '-movflags', '+faststart',
                '-metadata', 'title=Game Saham Lounge', '-metadata', 'comment=Original procedural game arrangement; no external recording',
                str(target)], check=True)
assert target.stat().st_size > 10000
print(f'{target.name}: {duration}s, {target.stat().st_size} bytes, original local arrangement')
