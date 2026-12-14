import * as THREE from 'three';

import { FEET_OFFSET, FLAG_ALIVE, FLAG_CARRIER, FLAG_CLOAK, FLAG_RELOADING, FLAG_REVEALED, FLAG_SHIELD, type MoveMode, type SquadId, type Vec3, type WeaponId } from '@neon/shared';

import { OperativeRig, type OperativeAsset } from './operative';
import type { Ragdoll, RagdollWorld } from './ragdoll';
import { buildWeapon, type WeaponModel } from './weapons';

/** What the avatar needs to pose itself; built from the predicted local player or an interpolated remote one. */
export interface AvatarPose {
  speed: number; mode: MoveMode; grounded: boolean; anchor: Vec3 | null;
  pitch?: number; weapon?: WeaponId; thumperOut?: boolean; vel?: Vec3;
}

export const SQUAD_COLORS: Record<SquadId, number> = { alpha: 0x19e6ff, bravo: 0xff2bd6, charlie: 0xffd23f, delta: 0x39ff88 };

const WEAPONS: WeaponId[] = ['kestrel', 'vektor', 'breacher', 'rail', 'thumper'];
// The weapon sits in the right hand bone: its barrel (-z) turned to run along the fingers (+y of the bone).
const GRIP_POS = new THREE.Vector3(0, 0.06, 0.02);
const GRIP_ROT = new THREE.Euler(Math.PI / 2, 0, 0);

/**
 * One operative on screen. With the rigged model loaded (the normal case) it is a skinned, animated mannequin in
 * squad colours holding the current weapon; it flinches when hit and turns into a ragdoll when eliminated. If the
 * model fails to load, a simple figure built from primitives stands in. Either way it carries the Aegis shield, the
 * Data Core over the carrier, the friendly chevron and health bar, and the grapple rope.
 */
export class Avatar {
  readonly root = new THREE.Group();
  private readonly body = new THREE.Group();
  private readonly rig: OperativeRig | null;
  private readonly guns = new Map<WeaponId, WeaponModel>();
  private gun: WeaponModel | null = null;
  private readonly rope: THREE.Line;
  private readonly materials: THREE.Material[] = [];
  private readonly shield: THREE.Mesh;
  private readonly core: THREE.Mesh;
  private readonly marker: THREE.Mesh;
  private readonly bar: THREE.Group;
  private readonly barFill: THREE.Sprite;
  private readonly holo: { sprite: THREE.Sprite; ctx: CanvasRenderingContext2D; tex: THREE.CanvasTexture; text: string } | null;
  // Fallback figure.
  private readonly legs: THREE.Object3D[] = [];
  private readonly arms: THREE.Object3D[] = [];
  private phase = 0;
  private lean = 0;
  private fall = 0;

  private opacity = 1;
  private spin = 0;
  private alive = true;
  private reloading = false;
  private doll: Ragdoll | null = null;
  private killDir = new THREE.Vector3();
  private killForce = 0;
  private vel = new THREE.Vector3();
  private lastYaw = 0;
  private sway = 0;

  constructor(squad: SquadId, asset: OperativeAsset | null, private readonly ragdolls: RagdollWorld | null = null, skin = 'standard', self = false) {
    const accent = new THREE.MeshStandardMaterial({ color: 0x050505, emissive: SQUAD_COLORS[squad], emissiveIntensity: 4 });
    this.materials.push(accent);
    if (asset) {
      this.rig = new OperativeRig(asset, SQUAD_COLORS[squad], skin);
      this.body.add(this.rig.object);
      this.materials.push(...this.rig.materials);
      // A visor band and a pack, so the mannequin reads as kitted out.
      const visor = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.05, 0.08), accent);
      visor.position.set(0, 0.11, 0.1);
      this.rig.head.add(visor);
      const pack = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.34, 0.14), new THREE.MeshStandardMaterial({ color: 0x15181d, roughness: 0.6, metalness: 0.4 }));
      pack.position.set(0, 0.12, -0.17);
      this.rig.bones.get('DEF-spine003')?.add(pack);
      this.materials.push(pack.material as THREE.Material);
      for (const id of WEAPONS) {
        const w = buildWeapon(id, accent);
        w.group.position.copy(GRIP_POS);
        w.group.rotation.copy(GRIP_ROT);
        w.group.visible = false;
        this.rig.hand.add(w.group);
        this.guns.set(id, w);
      }
      this.setWeapon('kestrel');
    } else {
      this.rig = null;
      this.buildFallback(accent);
    }
    this.body.traverse((o) => { if ((o as THREE.Mesh).isMesh) { o.castShadow = true; o.receiveShadow = true; } });
    this.root.add(this.body);

    // Aegis shield: a curved, translucent barrier in front of the Enforcer.
    const shieldGeo = new THREE.CylinderGeometry(1.4, 1.4, 2.3, 24, 1, true, -0.55, 1.1);
    this.shield = new THREE.Mesh(shieldGeo, new THREE.MeshBasicMaterial({ color: 0x7fe9ff, transparent: true, opacity: 0.28, side: THREE.DoubleSide, depthWrite: false, blending: THREE.AdditiveBlending }));
    this.shield.rotation.y = Math.PI; // the open arc faces -z, where the operative looks
    this.shield.position.set(0, 1.15, 0.3);
    this.shield.visible = false;
    this.root.add(this.shield);
    // The Data Core rides above the carrier's pack.
    this.core = new THREE.Mesh(new THREE.OctahedronGeometry(0.22), new THREE.MeshBasicMaterial({ color: 0xffd23f }));
    this.core.position.set(0, 2.3, 0);
    this.core.visible = false;
    this.root.add(this.core);
    // A squad-coloured chevron and a health bar over teammates' heads.
    this.marker = new THREE.Mesh(new THREE.ConeGeometry(0.11, 0.2, 4), new THREE.MeshBasicMaterial({ color: SQUAD_COLORS[squad], depthTest: false, transparent: true, opacity: 0.85 }));
    this.marker.rotation.x = Math.PI;
    this.marker.position.y = 2.32;
    this.marker.renderOrder = 10;
    this.marker.visible = false;
    this.root.add(this.marker);
    this.bar = new THREE.Group();
    this.bar.position.y = 2.08;
    const back = new THREE.Sprite(new THREE.SpriteMaterial({ color: 0x05070a, transparent: true, opacity: 0.6, depthTest: false }));
    back.scale.set(0.62, 0.07, 1);
    this.barFill = new THREE.Sprite(new THREE.SpriteMaterial({ color: SQUAD_COLORS[squad], depthTest: false }));
    this.barFill.center.set(0, 0.5);
    this.barFill.position.x = -0.3;
    this.barFill.scale.set(0.6, 0.045, 1);
    back.renderOrder = 10;
    this.barFill.renderOrder = 11;
    this.bar.add(back, this.barFill);
    this.bar.visible = false;
    this.root.add(this.bar);
    // Our own ammo, projected as a small hologram over the weapon's receiver.
    this.holo = self && this.rig ? this.makeHolo() : null;

    this.rope = new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]), new THREE.LineBasicMaterial({ color: SQUAD_COLORS[squad] }));
    this.rope.frustumCulled = false;
    this.rope.visible = false;
  }

  dispose(scene: THREE.Object3D) {
    if (this.doll) this.ragdolls?.remove(this.doll);
    scene.remove(this.root, this.rope);
  }

  get grappleLine() { return this.rope; }
  get rigged() { return !!this.rig; }

  private makeHolo() {
    const canvas = document.createElement('canvas');
    canvas.width = 128;
    canvas.height = 48;
    const ctx = canvas.getContext('2d')!;
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending }));
    sprite.scale.set(0.2, 0.075, 1);
    sprite.position.set(0, 0.2, -0.1);
    return { sprite, ctx, tex, text: '' };
  }

  /** Our ammo on the holographic sight (local player only). */
  setAmmo(text: string, low: boolean) {
    const h = this.holo;
    if (!h || h.text === text + low) return;
    h.text = text + low;
    h.ctx.clearRect(0, 0, 128, 48);
    h.ctx.font = '700 30px ui-monospace, monospace';
    h.ctx.textAlign = 'center';
    h.ctx.textBaseline = 'middle';
    h.ctx.fillStyle = low ? '#ff3355' : '#19e6ff';
    h.ctx.shadowColor = h.ctx.fillStyle;
    h.ctx.shadowBlur = 8;
    h.ctx.fillText(text, 64, 25);
    h.tex.needsUpdate = true;
  }

  setWeapon(id: WeaponId) {
    const next = this.guns.get(id) ?? null;
    if (next === this.gun) return;
    if (this.gun) this.gun.group.visible = false;
    this.gun = next;
    if (next) {
      next.group.visible = true;
      if (this.holo) next.group.add(this.holo.sprite);
    }
  }

  /** World position of the muzzle and of the ejection port (for casings), if the weapon is drawn. */
  muzzle(out: THREE.Vector3): boolean {
    if (!this.gun || !this.alive) return false;
    this.gun.muzzle.getWorldPosition(out);
    return true;
  }

  ejector(out: THREE.Vector3): boolean {
    if (!this.gun || !this.alive) return false;
    this.gun.ejector.getWorldPosition(out);
    return true;
  }

  /** This operative fired: recoil through the shoulders. */
  fire(w: WeaponId) { this.rig?.fire(w === 'rail' || w === 'breacher' || w === 'thumper' ? 1.2 : 0.45); }

  /** This operative was hit from `from`: a flinch, and the direction a killing blow will throw them. */
  hurt(from: Vec3, amount: number, head = false) {
    const at = this.root.position;
    this.killDir.set(at.x - from.x, 0, at.z - from.z).normalize();
    this.killForce = Math.min(70, 18 + amount * 0.9);
    if (this.alive) this.rig?.gesture(head ? 'Hit_Head' : 'Hit_Chest');
  }

  /** The class ability went off. */
  cast() { this.rig?.gesture('Spell_Simple_Shoot'); }

  /**
   * Combat state from the snapshot flags: ragdoll (or falling over) when eliminated, the shield, the cloak (a faint
   * shimmer, or fully drawn while revealed), the Data Core, and the friendly markers.
   */
  status(flags: number, dt: number, friendly: boolean, self = false, hp = 0, maxHp = 100) {
    const alive = (flags & FLAG_ALIVE) !== 0;
    this.reloading = (flags & FLAG_RELOADING) !== 0;
    if (alive !== this.alive) {
      this.alive = alive;
      if (!alive) this.die();
      else if (this.doll) { this.ragdolls?.remove(this.doll); this.doll = null; }
    }
    if (!this.rig) {
      this.fall += ((alive ? 0 : 1) - this.fall) * Math.min(1, dt * 6);
      this.root.rotation.x = -this.fall * Math.PI * 0.48;
    }
    this.shield.visible = alive && (flags & FLAG_SHIELD) !== 0;
    const cloaked = alive && (flags & FLAG_CLOAK) !== 0 && (flags & FLAG_REVEALED) === 0;
    const want = cloaked ? (friendly ? 0.35 : 0.08) : 1;
    this.opacity += (want - this.opacity) * Math.min(1, dt * 8);
    const transparent = this.opacity < 0.99;
    for (const m of this.materials) {
      if (m.transparent !== transparent) { m.transparent = transparent; m.needsUpdate = true; }
      m.opacity = this.opacity;
    }
    if (this.gun) this.gun.group.visible = this.opacity > 0.5;
    this.core.visible = alive && (flags & FLAG_CARRIER) !== 0;
    this.spin += dt * 3;
    this.core.rotation.y = this.spin;
    this.marker.visible = friendly && alive && !self;
    this.bar.visible = friendly && alive && !self && maxHp > 0;
    if (this.bar.visible) this.barFill.scale.x = 0.6 * THREE.MathUtils.clamp(hp / maxHp, 0, 1);
  }

  private die() {
    if (!this.rig || !this.ragdolls) return;
    const impulse = this.killDir.clone().multiplyScalar(this.killForce || 20).add(new THREE.Vector3(0, 6, 0));
    this.root.updateMatrixWorld(true);
    this.doll = this.ragdolls.spawn(this.rig.bones, this.vel, impulse);
  }

  /** Pose the avatar. `pos` is the capsule centre to draw at. */
  update(c: AvatarPose, pos: THREE.Vector3, yaw: number, dt: number) {
    if (!this.doll) {
      this.root.position.set(pos.x, pos.y - FEET_OFFSET, pos.z);
      this.root.rotation.y = yaw;
    }
    if (c.vel) this.vel.set(c.vel.x, c.vel.y, c.vel.z);
    if (c.weapon) this.setWeapon(c.thumperOut ? 'thumper' : c.weapon);

    if (this.rig) {
      if (this.doll) this.ragdolls!.pose(this.doll);
      else {
        this.rig.update({ speed: c.speed, mode: c.mode, grounded: c.grounded, alive: this.alive, pitch: c.pitch ?? 0, reloading: this.reloading,
          anchor: c.anchor ? new THREE.Vector3(c.anchor.x, c.anchor.y, c.anchor.z) : null }, dt);
      }
      // Weapon sway: the gun lags a little behind fast turns.
      if (this.gun && dt > 0) {
        let dy = yaw - this.lastYaw;
        dy = Math.atan2(Math.sin(dy), Math.cos(dy));
        this.sway += (THREE.MathUtils.clamp(dy / dt, -6, 6) * 0.035 - this.sway) * Math.min(1, dt * 12);
        this.gun.group.rotation.set(GRIP_ROT.x, GRIP_ROT.y, GRIP_ROT.z + this.sway);
      }
      this.lastYaw = yaw;
    } else this.poseFallback(c, dt);

    if (c.mode === 'grapple' && c.anchor && this.alive) {
      const a = c.anchor;
      const hand = this.rig ? this.rig.bones.get('DEF-handL')!.getWorldPosition(new THREE.Vector3()) : new THREE.Vector3(-0.3, 1.6, 0).applyEuler(this.root.rotation).add(this.root.position);
      (this.rope.geometry as THREE.BufferGeometry).setFromPoints([hand, new THREE.Vector3(a.x, a.y, a.z)]);
      this.rope.visible = true;
    } else this.rope.visible = false;
  }

  // ---- fallback figure (used only if the rigged model failed to load) ----

  private buildFallback(accent: THREE.Material) {
    const armour = new THREE.MeshStandardMaterial({ color: 0x1c2129, roughness: 0.55, metalness: 0.6 });
    const cloth = new THREE.MeshStandardMaterial({ color: 0x2a2f38, roughness: 0.9 });
    this.materials.push(armour, cloth);
    const torso = new THREE.Mesh(new THREE.CapsuleGeometry(0.24, 0.42, 6, 12), armour);
    torso.position.y = 1.18;
    torso.scale.set(1.15, 1, 0.8);
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.16, 20, 16), armour);
    head.position.y = 1.62;
    const visor = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.06, 0.1), accent);
    visor.position.set(0, 1.64, -0.12);
    this.body.add(torso, head, visor);
    for (const side of [-1, 1]) {
      const hip = new THREE.Group();
      hip.position.set(0.11 * side, 0.88, 0);
      const leg = new THREE.Mesh(new THREE.CapsuleGeometry(0.08, 0.76, 4, 10), cloth);
      leg.position.y = -0.44;
      hip.add(leg);
      this.legs.push(hip);
      const shoulder = new THREE.Group();
      shoulder.position.set(0.3 * side, 1.4, 0);
      const arm = new THREE.Mesh(new THREE.CapsuleGeometry(0.065, 0.42, 4, 10), cloth);
      arm.position.y = -0.24;
      shoulder.add(arm);
      shoulder.rotation.x = -0.9;
      this.arms.push(shoulder);
      this.body.add(hip, shoulder);
    }
  }

  private poseFallback(c: AvatarPose, dt: number) {
    const moving = c.grounded && c.mode === 'ground' && c.speed > 0.3;
    this.phase += dt * (moving ? c.speed * 1.9 : 0);
    const swing = moving ? Math.min(0.9, c.speed * 0.12) : 0;
    const air = !c.grounded && c.mode !== 'grapple';
    this.legs[0]!.rotation.x = air ? -0.5 : Math.sin(this.phase) * swing;
    this.legs[1]!.rotation.x = air ? 0.3 : -Math.sin(this.phase) * swing;
    const targetLean = c.mode === 'slide' ? -0.9 : c.mode === 'grapple' ? -0.25 : 0;
    this.lean += (targetLean - this.lean) * Math.min(1, dt * 10);
    this.body.rotation.x = this.lean;
    this.body.position.y = c.mode === 'slide' ? -0.45 : 0;
    this.arms[0]!.rotation.x = c.mode === 'grapple' ? -2.6 : -0.9;
  }
}
