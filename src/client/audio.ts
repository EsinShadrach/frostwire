// All sound is synthesized with WebAudio, so there are no audio files to load yet.

let ctx: AudioContext | undefined;
let noise: AudioBuffer | undefined;

export function initAudio() {
  if (ctx) {
    void ctx.resume();
    return;
  }
  try {
    ctx = new AudioContext();
    noise = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
    const d = noise.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  } catch {
    ctx = undefined;
  }
}

// Per-weapon: [noise cutoff Hz, decay s, thump Hz, volume]
const SHOT = [
  [2600, 0.13, 150, 0.5],
  [3400, 0.1, 190, 0.45],
  [1500, 0.3, 90, 0.75],
  [2000, 0.42, 70, 0.85],
];

/** dist in metres from the listener, pan in -1..1. */
export function shotSound(weapon: number, dist = 0, pan = 0) {
  if (!ctx || !noise) return;
  const [cut, decay, thump, vol] = SHOT[weapon] ?? SHOT[0];
  const t = ctx.currentTime;
  const level = vol / (1 + dist / 12);
  const out = ctx.createGain();
  out.gain.value = 1;
  const panner = ctx.createStereoPanner();
  panner.pan.value = Math.max(-1, Math.min(1, pan));
  out.connect(panner).connect(ctx.destination);

  const src = ctx.createBufferSource();
  src.buffer = noise;
  const lp = ctx.createBiquadFilter();
  lp.type = 'lowpass';
  lp.frequency.value = cut / (1 + dist / 40); // distant shots sound duller
  const g = ctx.createGain();
  g.gain.setValueAtTime(level, t);
  g.gain.exponentialRampToValueAtTime(0.001, t + decay);
  src.connect(lp).connect(g).connect(out);
  src.start(t, Math.random() * 0.5, decay + 0.05);

  const osc = ctx.createOscillator();
  osc.frequency.setValueAtTime(thump, t);
  osc.frequency.exponentialRampToValueAtTime(40, t + decay);
  const og = ctx.createGain();
  og.gain.setValueAtTime(level * 0.8, t);
  og.gain.exponentialRampToValueAtTime(0.001, t + decay);
  osc.connect(og).connect(out);
  osc.start(t);
  osc.stop(t + decay + 0.05);
}

export function blip(freq: number, dur = 0.08, vol = 0.15, type: OscillatorType = 'sine') {
  if (!ctx) return;
  const t = ctx.currentTime;
  const osc = ctx.createOscillator();
  osc.type = type;
  osc.frequency.value = freq;
  const g = ctx.createGain();
  g.gain.setValueAtTime(vol, t);
  g.gain.exponentialRampToValueAtTime(0.001, t + dur);
  osc.connect(g).connect(ctx.destination);
  osc.start(t);
  osc.stop(t + dur + 0.02);
}

/** A soft crunch of boot on snow. */
export function stepSound(vol = 0.5) {
  if (!ctx || !noise) return;
  const t = ctx.currentTime;
  const src = ctx.createBufferSource();
  src.buffer = noise;
  const bp = ctx.createBiquadFilter();
  bp.type = 'bandpass';
  bp.frequency.value = 900 + Math.random() * 500;
  bp.Q.value = 0.8;
  const g = ctx.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(0.09 * vol, t + 0.015);
  g.gain.exponentialRampToValueAtTime(0.001, t + 0.16);
  src.connect(bp).connect(g).connect(ctx.destination);
  src.start(t, Math.random() * 0.5, 0.2);
}

function noiseBurst(t: number, filter: BiquadFilterType, freq: number, q: number, vol: number, decay: number, dest: AudioNode) {
  const src = ctx!.createBufferSource();
  src.buffer = noise!;
  const f = ctx!.createBiquadFilter();
  f.type = filter;
  f.frequency.value = freq;
  f.Q.value = q;
  const g = ctx!.createGain();
  g.gain.setValueAtTime(vol, t);
  g.gain.exponentialRampToValueAtTime(0.001, t + decay);
  src.connect(f).connect(g).connect(dest);
  src.start(t, Math.random() * 0.5, decay + 0.05);
}

function tone(t: number, type: OscillatorType, f0: number, f1: number, vol: number, decay: number) {
  const o = ctx!.createOscillator();
  o.type = type;
  o.frequency.setValueAtTime(f0, t);
  o.frequency.exponentialRampToValueAtTime(f1, t + decay);
  const g = ctx!.createGain();
  g.gain.setValueAtTime(vol, t);
  g.gain.exponentialRampToValueAtTime(0.001, t + decay);
  o.connect(g).connect(ctx!.destination);
  o.start(t);
  o.stop(t + decay + 0.02);
}

/** You hit someone: a dull body thwack with a tick on top; headshots ring. */
export function hitSound(head: boolean) {
  if (!ctx || !noise) return;
  const t = ctx.currentTime;
  noiseBurst(t, 'lowpass', 900, 0.7, 0.35, 0.09, ctx.destination);
  tone(t, 'square', 2600, 2400, 0.05, 0.035);
  if (head) {
    tone(t + 0.01, 'sine', 3400, 3300, 0.12, 0.35);
    tone(t + 0.01, 'sine', 5100, 5000, 0.05, 0.25);
  }
}

/** You eliminated someone: a low rising two-note confirm. */
export function killSound() {
  if (!ctx) return;
  const t = ctx.currentTime;
  tone(t, 'triangle', 330, 320, 0.22, 0.18);
  tone(t + 0.11, 'triangle', 495, 490, 0.22, 0.32);
}

/** You were hit: a heavy thud and a sharp crack. */
export function hurtSound(heavy: boolean) {
  if (!ctx || !noise) return;
  const t = ctx.currentTime;
  tone(t, 'sine', 120, 45, heavy ? 0.6 : 0.45, 0.25);
  noiseBurst(t, 'bandpass', 1800, 1.2, 0.18, 0.07, ctx.destination);
}
