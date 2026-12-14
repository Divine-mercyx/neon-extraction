import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import * as SkeletonUtils from 'three/examples/jsm/utils/SkeletonUtils.js';

/**
 * The rigged operative: Quaternius's CC0 mannequin (see public/models/CREDITS.md), cloned per player with its own
 * materials, an AnimationMixer and two animation layers. The lower body (hips and legs) plays locomotion; the upper
 * body plays the weapon pose, reload, hit flinches and the ability gesture, with additive aim-up/aim-down poses
 * blended in by the view pitch. Every clip is split once into an upper and a lower half so the two layers never
 * fight over a bone.
 */

export interface OperativeAsset { scene: THREE.Object3D; lower: Map<string, THREE.AnimationClip>; upper: Map<string, THREE.AnimationClip>; aimUp: THREE.AnimationClip; aimDown: THREE.AnimationClip }

const UPPER = /spine002|spine003|neck|head|shoulder|upper_arm|forearm|hand|f_index|f_middle|f_ring|f_pinky|thumb/;

function split(clip: THREE.AnimationClip, upper: boolean): THREE.AnimationClip {
  const tracks = clip.tracks.filter((t) => UPPER.test(t.name.slice(0, t.name.lastIndexOf('.'))) === upper);
  return new THREE.AnimationClip(clip.name, clip.duration, tracks);
}

export async function loadOperative(url: string): Promise<OperativeAsset> {
  const loader = new GLTFLoader();
  loader.setMeshoptDecoder(MeshoptDecoder);
  const gltf = await loader.loadAsync(url);
  const lower = new Map<string, THREE.AnimationClip>();
  const upper = new Map<string, THREE.AnimationClip>();
  for (const c of gltf.animations) { lower.set(c.name, split(c, false)); upper.set(c.name, split(c, true)); }
  const neutral = upper.get('Pistol_Aim_Neutral')!;
  const additive = (name: string) => THREE.AnimationUtils.makeClipAdditive(upper.get(name)!.clone(), 0, neutral, 30);
  return { scene: gltf.scene, lower, upper, aimUp: additive('Pistol_Aim_Up'), aimDown: additive('Pistol_Aim_Down') };
}

export interface RigState {
  speed: number; mode: 'ground' | 'air' | 'slide' | 'grapple'; grounded: boolean; alive: boolean;
  pitch: number; reloading: boolean; anchor: THREE.Vector3 | null;
}

/** Skin choices from the profile; all cosmetic. */
export const SKINS: Record<string, { label: string; color: number; metalness: number; roughness: number }> = {
  standard: { label: 'Standard issue', color: 0x4a5566, metalness: 0.45, roughness: 0.42 },
  chrome: { label: 'Chrome', color: 0x9aa3ad, metalness: 1, roughness: 0.18 },
  carbon: { label: 'Carbon weave', color: 0x22252c, metalness: 0.35, roughness: 0.5 },
  ash: { label: 'Ash', color: 0x8a8f99, metalness: 0.2, roughness: 0.75 },
  sand: { label: 'Dune', color: 0x8a7350, metalness: 0.25, roughness: 0.7 },
};

export class OperativeRig {
  readonly object: THREE.Object3D;
  readonly hand: THREE.Bone;
  readonly head: THREE.Bone;
  readonly bones = new Map<string, THREE.Bone>();
  readonly materials: THREE.MeshStandardMaterial[] = [];
  private readonly mixer: THREE.AnimationMixer;
  private lowerAction: THREE.AnimationAction | null = null;
  private upperAction: THREE.AnimationAction | null = null;
  private oneShot: THREE.AnimationAction | null = null;
  private oneShotLeft = 0;
  private readonly aimUp: THREE.AnimationAction;
  private readonly aimDown: THREE.AnimationAction;
  private readonly actions = new Map<string, THREE.AnimationAction>();
  private kick = 0;
  private landing = 0;
  private wasGrounded = true;
  private readonly armL: THREE.Bone | undefined;

  constructor(private readonly asset: OperativeAsset, accent: number, skin = 'standard') {
    this.object = SkeletonUtils.clone(asset.scene);
    const s = SKINS[skin] ?? SKINS.standard!;
    const body = new THREE.MeshStandardMaterial({ color: s.color, metalness: s.metalness, roughness: s.roughness });
    const seams = new THREE.MeshStandardMaterial({ color: 0x050608, emissive: accent, emissiveIntensity: 0.7, roughness: 0.4, metalness: 0.2 });
    this.object.traverse((o) => {
      const m = o as THREE.SkinnedMesh;
      if (m.isMesh) {
        const name = (m.material as THREE.Material).name;
        m.material = name === 'M_Joints' ? seams : body;
        m.castShadow = true;
        m.receiveShadow = true;
        m.frustumCulled = false; // skinned bounds don't follow the animation
      }
      if ((o as THREE.Bone).isBone) this.bones.set(o.name, o as THREE.Bone);
    });
    this.materials.push(body, seams);
    // The source faces +z; operatives look down -z.
    this.object.rotation.y = Math.PI;
    this.hand = this.bones.get('DEF-handR')!;
    this.head = this.bones.get('DEF-head')!;
    this.armL = this.bones.get('DEF-upper_armL');
    this.mixer = new THREE.AnimationMixer(this.object);
    this.aimUp = this.mixer.clipAction(asset.aimUp);
    this.aimDown = this.mixer.clipAction(asset.aimDown);
    for (const a of [this.aimUp, this.aimDown]) { a.blendMode = THREE.AdditiveAnimationBlendMode; a.setEffectiveWeight(0); a.play(); }
    this.play('lower', 'Idle_Loop');
    this.play('upper', 'Pistol_Idle_Loop');
  }

  private action(layer: 'lower' | 'upper', name: string): THREE.AnimationAction {
    const key = `${layer}:${name}`;
    let a = this.actions.get(key);
    if (!a) {
      a = this.mixer.clipAction((layer === 'lower' ? this.asset.lower : this.asset.upper).get(name)!);
      this.actions.set(key, a);
    }
    return a;
  }

  private play(layer: 'lower' | 'upper', name: string, fade = 0.18, once = false) {
    const next = this.action(layer, name);
    const cur = layer === 'lower' ? this.lowerAction : this.upperAction;
    if (cur === next) return next;
    next.reset();
    next.setLoop(once ? THREE.LoopOnce : THREE.LoopRepeat, Infinity);
    next.clampWhenFinished = once;
    next.setEffectiveWeight(1);
    next.play();
    if (cur) { next.crossFadeFrom(cur, fade, false); }
    else next.fadeIn(fade);
    if (layer === 'lower') this.lowerAction = next; else this.upperAction = next;
    return next;
  }

  /** A short upper-body gesture over the current pose: a flinch, the ability cast. */
  gesture(name: 'Hit_Chest' | 'Hit_Head' | 'Spell_Simple_Shoot' | 'Interact') {
    if (this.oneShot) this.oneShot.stop();
    const a = this.action('upper', name);
    a.reset();
    a.setLoop(THREE.LoopOnce, 1);
    a.setEffectiveWeight(1);
    a.fadeIn(0.05);
    a.play();
    this.oneShot = a;
    this.oneShotLeft = Math.min(a.getClip().duration, name === 'Interact' ? 1 : 0.5);
  }

  /** Recoil: the shoulders and arms snap back and settle. */
  fire(strength = 1) { this.kick = Math.min(1.5, this.kick + strength); }

  update(s: RigState, dt: number) {
    // Lower body.
    let lower = 'Idle_Loop';
    let rate = 1;
    if (!s.alive) lower = 'Death01';
    else if (s.mode === 'grapple') lower = 'Jump_Loop';
    else if (s.mode === 'slide') { lower = 'Crouch_Idle_Loop'; }
    else if (!s.grounded) lower = 'Jump_Loop';
    else if (this.landing > 0) lower = 'Jump_Land';
    else if (s.speed > 5.6) { lower = 'Sprint_Loop'; rate = THREE.MathUtils.clamp(s.speed / 7.5, 0.8, 1.4); }
    else if (s.speed > 2.4) { lower = 'Jog_Fwd_Loop'; rate = THREE.MathUtils.clamp(s.speed / 4.6, 0.7, 1.3); }
    else if (s.speed > 0.3) { lower = 'Walk_Loop'; rate = THREE.MathUtils.clamp(s.speed / 1.8, 0.6, 1.4); }
    if (s.grounded && !this.wasGrounded && s.alive && s.mode === 'ground' && s.speed < 2.4) this.landing = 0.35;
    this.wasGrounded = s.grounded;
    this.landing = Math.max(0, this.landing - dt);
    this.play('lower', lower, s.alive ? 0.18 : 0.1, !s.alive || lower === 'Jump_Land')!.timeScale = rate;

    // Upper body: the gun pose, except while sprinting, sliding, airborne on a rope or dead.
    let upper = 'Pistol_Idle_Loop';
    if (!s.alive) upper = 'Death01';
    else if (s.reloading) upper = 'Pistol_Reload';
    else if (lower === 'Sprint_Loop' || s.mode === 'grapple') upper = lower;
    const u = this.play('upper', upper, s.alive ? 0.2 : 0.1, !s.alive);
    u.timeScale = upper === lower ? rate : 1;
    const aiming = s.alive && upper === 'Pistol_Idle_Loop';
    const up = aiming ? THREE.MathUtils.clamp(s.pitch / (Math.PI / 2), 0, 1) : 0;
    const down = aiming ? THREE.MathUtils.clamp(-s.pitch / (Math.PI / 2), 0, 1) : 0;
    this.aimUp.setEffectiveWeight(up);
    this.aimDown.setEffectiveWeight(down);

    if (this.oneShot) {
      this.oneShotLeft -= dt;
      if (this.oneShotLeft <= 0 || !s.alive) { this.oneShot.fadeOut(0.12); this.oneShot = null; }
    }
    this.mixer.update(dt);

    // Procedural layers on top of the clips: recoil and the grapple arm reaching for the anchor.
    if (s.alive && this.kick > 0.001) {
      const k = this.kick;
      this.bones.get('DEF-spine003')?.rotateX(-0.06 * k);
      this.bones.get('DEF-upper_armR')?.rotateX(-0.12 * k);
      this.kick *= Math.exp(-dt * 18);
    }
    if (s.alive && s.mode === 'grapple' && s.anchor && this.armL) {
      // Point the left upper arm (its +y runs down the bone) at the anchor.
      const shoulder = this.armL.getWorldPosition(new THREE.Vector3());
      const dir = s.anchor.clone().sub(shoulder).normalize();
      const parentQ = this.armL.parent!.getWorldQuaternion(new THREE.Quaternion());
      const local = dir.applyQuaternion(parentQ.invert());
      this.armL.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), local);
    }
  }
}
