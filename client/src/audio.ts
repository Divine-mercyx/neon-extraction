import * as THREE from 'three';

import type { WeaponId } from '@neon/shared';

/**
 * Spatial sound, synthesised with the Web Audio API (no audio files). Every world sound goes through its own
 * PannerNode with HRTF panning, so with headphones a shot or a footstep can be placed above, behind or to one side.
 * Distance does three things, as it does outdoors: the level falls off, a low-pass filter takes the crack out of
 * far gunfire, and more of the sound goes to a shared reverb, so a fight three blocks away is a muffled thud with
 * a long tail. Close shots under a roof or between tight walls get a short, bright slap-back echo instead.
 */

interface ShotVoice { crack: number; body: number; boom: number; decay: number; gain: number }
const SHOTS: Record<WeaponId, ShotVoice> = {
  kestrel: { crack: 2600, body: 900, boom: 85, decay: 0.16, gain: 0.9 },
  vektor: { crack: 3400, body: 1300, boom: 110, decay: 0.1, gain: 0.7 },
  breacher: { crack: 1500, body: 500, boom: 60, decay: 0.32, gain: 1.15 },
  rail: { crack: 5200, body: 2200, boom: 45, decay: 0.55, gain: 1.0 },
  thumper: { crack: 700, body: 260, boom: 55, decay: 0.2, gain: 0.8 },
};

const MAX_VOICES = 28;

export class SoundSystem {
  private ctx: AudioContext | null = null;
  private master!: GainNode;
  private reverb!: ConvolverNode;
  private reverbIn!: GainNode;
  private noise!: AudioBuffer;
  private voices = 0;
  private muted = false;
  private volume = 0.8;
  readonly listenerPos = new THREE.Vector3();

  /** Browsers only allow audio after a user gesture: call from the click that deploys. */
  start() {
    if (this.ctx) { void this.ctx.resume(); return; }
    const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AC) return;
    const ctx = new AC();
    this.ctx = ctx;
    this.master = ctx.createGain();
    this.master.gain.value = this.muted ? 0 : this.volume;
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -14;
    comp.ratio.value = 6;
    this.master.connect(comp).connect(ctx.destination);
    // White noise, reused by every percussive sound.
    this.noise = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
    const d = this.noise.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
    // City reverb: a 2.4 s decaying noise impulse with a few early reflections off buildings.
    const len = Math.floor(ctx.sampleRate * 2.4);
    const ir = ctx.createBuffer(2, len, ctx.sampleRate);
    for (let ch = 0; ch < 2; ch++) {
      const b = ir.getChannelData(ch);
      for (let i = 0; i < len; i++) b[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 3.2) * 0.6;
      for (const ms of [37, 61, 103, 149]) { const i = Math.floor((ms + ch * 7) * ctx.sampleRate / 1000); b[i] = (b[i] ?? 0) + 0.5; }
    }
    this.reverb = ctx.createConvolver();
    this.reverb.buffer = ir;
    this.reverbIn = ctx.createGain();
    this.reverbIn.gain.value = 0.9;
    this.reverbIn.connect(this.reverb).connect(this.master);
  }

  get running() { return !!this.ctx && this.ctx.state === 'running'; }

  setMuted(m: boolean) { this.muted = m; if (this.ctx) this.master.gain.value = m ? 0 : this.volume; }
  setVolume(v: number) { this.volume = v; if (this.ctx && !this.muted) this.master.gain.value = v; }
  get isMuted() { return this.muted; }

  /** Place the listener at the camera, facing where it looks. */
  listen(cam: THREE.Camera) {
    cam.getWorldPosition(this.listenerPos);
    const ctx = this.ctx;
    if (!ctx) return;
    const l = ctx.listener;
    const f = new THREE.Vector3(0, 0, -1).applyQuaternion(cam.quaternion);
    const u = new THREE.Vector3(0, 1, 0).applyQuaternion(cam.quaternion);
    const p = this.listenerPos;
    if (l.positionX) {
      const t = ctx.currentTime;
      l.positionX.setValueAtTime(p.x, t); l.positionY.setValueAtTime(p.y, t); l.positionZ.setValueAtTime(p.z, t);
      l.forwardX.setValueAtTime(f.x, t); l.forwardY.setValueAtTime(f.y, t); l.forwardZ.setValueAtTime(f.z, t);
      l.upX.setValueAtTime(u.x, t); l.upY.setValueAtTime(u.y, t); l.upZ.setValueAtTime(u.z, t);
    } else {
      l.setPosition(p.x, p.y, p.z);
      l.setOrientation(f.x, f.y, f.z, u.x, u.y, u.z);
    }
  }

  /**
   * An output chain at a point in the world: source → [low-pass by distance] → HRTF panner → master, with a
   * reverb send that grows with distance. Returns null when too many sounds are already playing or it's out of
   * earshot.
   */
  private spot(at: THREE.Vector3 | { x: number; y: number; z: number }, range: number, dur: number, echo = 0): AudioNode | null {
    const ctx = this.ctx;
    if (!ctx || ctx.state !== 'running') return null;
    const dist = this.listenerPos.distanceTo(at as THREE.Vector3);
    if (dist > range || this.voices >= MAX_VOICES) return null;
    this.voices++;
    setTimeout(() => this.voices--, (dur + 0.1) * 1000);
    const near = Math.min(1, dist / range);
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 18000 * Math.pow(1 - near, 2.4) + 500;
    lp.Q.value = 0.3;
    const pan = ctx.createPanner();
    pan.panningModel = 'HRTF';
    pan.distanceModel = 'inverse';
    pan.refDistance = 4;
    pan.rolloffFactor = 1.1;
    pan.maxDistance = range;
    pan.positionX.value = at.x; pan.positionY.value = at.y; pan.positionZ.value = at.z;
    lp.connect(pan).connect(this.master);
    const send = ctx.createGain();
    send.gain.value = 0.15 + near * 0.9;
    lp.connect(send).connect(this.reverbIn);
    if (echo > 0) {
      // Slap-back off nearby hard surfaces.
      const dl = ctx.createDelay(0.2);
      dl.delayTime.value = 0.045 + Math.random() * 0.02;
      const eg = ctx.createGain();
      eg.gain.value = 0.45 * echo;
      lp.connect(dl).connect(eg).connect(pan);
    }
    return lp;
  }

  private burst(out: AudioNode, t: number, type: BiquadFilterType, freq: number, q: number, gain: number, decay: number, attack = 0.001) {
    const ctx = this.ctx!;
    const src = ctx.createBufferSource();
    src.buffer = this.noise;
    src.playbackRate.value = 0.8 + Math.random() * 0.4;
    const f = ctx.createBiquadFilter();
    f.type = type;
    f.frequency.value = freq;
    f.Q.value = q;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(gain, t + attack);
    g.gain.exponentialRampToValueAtTime(0.0008, t + decay);
    src.connect(f).connect(g).connect(out);
    src.start(t, Math.random() * 0.5);
    src.stop(t + decay + 0.05);
  }

  private tone(out: AudioNode, t: number, type: OscillatorType, f0: number, f1: number, gain: number, decay: number) {
    const ctx = this.ctx!;
    const o = ctx.createOscillator();
    o.type = type;
    o.frequency.setValueAtTime(f0, t);
    o.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + decay);
    const g = ctx.createGain();
    g.gain.setValueAtTime(gain, t);
    g.gain.exponentialRampToValueAtTime(0.0008, t + decay);
    o.connect(g).connect(out);
    o.start(t);
    o.stop(t + decay + 0.05);
  }

  /** A shot. `enclosed` (0..1) is how boxed-in the shooter is, for the slap-back echo. */
  shot(w: WeaponId, at: { x: number; y: number; z: number }, suppressed = false, enclosed = 0) {
    const v = SHOTS[w];
    const out = this.spot(at, suppressed ? 70 : 400, v.decay + 0.4, enclosed);
    if (!out) return;
    const t = this.ctx!.currentTime;
    if (suppressed) {
      this.burst(out, t, 'bandpass', 1100, 1.2, 0.5, 0.09);
      this.tone(out, t, 'sine', 140, 60, 0.25, 0.08);
      return;
    }
    this.burst(out, t, 'highpass', v.crack, 0.7, v.gain, v.decay * 0.35);
    this.burst(out, t, 'bandpass', v.body, 0.9, v.gain * 0.9, v.decay);
    this.tone(out, t, 'sine', v.boom * 2.2, v.boom, v.gain * 0.9, v.decay * 1.2);
    if (w === 'rail') this.tone(out, t, 'sawtooth', 2400, 180, 0.18, 0.5);
    if (w === 'breacher') this.burst(out, t + 0.33, 'bandpass', 2500, 3, 0.25, 0.05); // the pump
  }

  /** The Rail Lance spinning up. */
  charge(at: { x: number; y: number; z: number }) {
    const out = this.spot(at, 60, 0.6);
    if (!out) return;
    this.tone(out, this.ctx!.currentTime, 'sawtooth', 200, 1800, 0.07, 0.55);
  }

  footstep(at: { x: number; y: number; z: number }, heavy: number) {
    const out = this.spot(at, 38, 0.15);
    if (!out) return;
    const t = this.ctx!.currentTime;
    this.burst(out, t, 'bandpass', 380 + Math.random() * 200, 1.4, 0.22 + heavy * 0.25, 0.07);
    this.burst(out, t + 0.012, 'highpass', 3200, 0.8, 0.05 + heavy * 0.05, 0.03);
  }

  land(at: { x: number; y: number; z: number }) {
    const out = this.spot(at, 45, 0.3);
    if (!out) return;
    const t = this.ctx!.currentTime;
    this.burst(out, t, 'lowpass', 500, 0.7, 0.6, 0.2);
  }

  /** Grapple fired: the hook's zip out and the clank when it bites. */
  grapple(at: { x: number; y: number; z: number }, anchor: { x: number; y: number; z: number }) {
    const out = this.spot(at, 60, 0.4);
    if (out) {
      const t = this.ctx!.currentTime;
      this.burst(out, t, 'bandpass', 2400, 4, 0.35, 0.22, 0.02);
      this.tone(out, t, 'triangle', 900, 2200, 0.08, 0.2);
    }
    const bite = this.spot(anchor, 60, 0.3);
    if (bite) {
      const t = this.ctx!.currentTime + 0.12;
      this.tone(bite, t, 'square', 1250, 700, 0.12, 0.09);
      this.burst(bite, t, 'highpass', 4000, 1, 0.2, 0.05);
    }
  }

  explosion(at: { x: number; y: number; z: number }) {
    const out = this.spot(at, 500, 1.6, 0.5);
    if (!out) return;
    const t = this.ctx!.currentTime;
    this.burst(out, t, 'lowpass', 900, 0.6, 1.6, 1.2);
    this.burst(out, t, 'highpass', 1800, 0.5, 0.6, 0.25);
    this.tone(out, t, 'sine', 90, 30, 1.3, 1.1);
  }

  impact(at: { x: number; y: number; z: number }, flesh: boolean) {
    const out = this.spot(at, 40, 0.12);
    if (!out) return;
    const t = this.ctx!.currentTime;
    if (flesh) this.burst(out, t, 'lowpass', 700, 1, 0.4, 0.08);
    else this.burst(out, t, 'bandpass', 3800 + Math.random() * 2000, 6, 0.25, 0.06);
  }

  pulse(at: { x: number; y: number; z: number }) {
    const out = this.spot(at, 120, 1.2);
    if (!out) return;
    const t = this.ctx!.currentTime;
    this.tone(out, t, 'sine', 180, 1400, 0.4, 0.9);
    this.tone(out, t, 'square', 60, 50, 0.12, 0.6);
  }

  /** Ability tones on the operative (shield up, cloak on). */
  ability(at: { x: number; y: number; z: number }, kind: 'shield' | 'cloak') {
    const out = this.spot(at, 60, 0.6);
    if (!out) return;
    const t = this.ctx!.currentTime;
    if (kind === 'shield') { this.tone(out, t, 'sawtooth', 120, 440, 0.12, 0.45); this.burst(out, t, 'bandpass', 1600, 2, 0.15, 0.4, 0.05); }
    else this.tone(out, t, 'sine', 1800, 300, 0.12, 0.5);
  }

  /** Non-spatial cues for this player: our hits landing, a kill, taking damage. */
  ui(kind: 'hit' | 'kill' | 'hurt' | 'deny') {
    const ctx = this.ctx;
    if (!ctx || ctx.state !== 'running') return;
    const t = ctx.currentTime;
    const g = ctx.createGain();
    g.gain.value = 0.5;
    g.connect(this.master);
    if (kind === 'hit') this.tone(g, t, 'square', 2100, 1900, 0.08, 0.05);
    else if (kind === 'kill') { this.tone(g, t, 'square', 1500, 1500, 0.1, 0.08); this.tone(g, t + 0.07, 'square', 2200, 2200, 0.1, 0.12); }
    else if (kind === 'hurt') { this.burst(g, t, 'lowpass', 300, 1, 0.9, 0.18); this.tone(g, t, 'sine', 70, 40, 0.6, 0.2); }
    else this.tone(g, t, 'square', 220, 200, 0.06, 0.12);
  }
}
