import * as THREE from 'three';

import { FEET_OFFSET, FLAG_ALIVE, FLAG_CARRIER, FLAG_CLOAK, FLAG_REVEALED, FLAG_SHIELD, type MoveMode, type SquadId, type Vec3 } from '@neon/shared';

/** What the avatar needs to pose itself; built from the predicted local player or an interpolated remote one. */
export interface AvatarPose { speed: number; mode: MoveMode; grounded: boolean; anchor: Vec3 | null }

/**
 * A stand-in operative built from shaped primitives: armoured torso, helmet with a glowing visor, jointed legs
 * and arms, a rifle and a squad-coloured shoulder light. Milestone 4 replaces this with rigged .glb models.
 */

export const SQUAD_COLORS: Record<SquadId, number> = { alpha: 0x19e6ff, bravo: 0xff2bd6, charlie: 0xffd23f, delta: 0x39ff88 };

export class Avatar {
  readonly root = new THREE.Group();
  private readonly body = new THREE.Group();
  private readonly legs: THREE.Object3D[] = [];
  private readonly arms: THREE.Object3D[] = [];
  private readonly rope: THREE.Line;
  private phase = 0;
  private lean = 0;
  private readonly materials: THREE.MeshStandardMaterial[] = [];
  private readonly shield: THREE.Mesh;
  private readonly core: THREE.Mesh;
  private readonly marker: THREE.Mesh;
  private fall = 0;
  private opacity = 1;
  private spin = 0;

  dispose(scene: THREE.Object3D) {
    scene.remove(this.root, this.rope);
  }

  constructor(squad: SquadId) {
    const armour = new THREE.MeshStandardMaterial({ color: 0x1c2129, roughness: 0.55, metalness: 0.6 });
    const cloth = new THREE.MeshStandardMaterial({ color: 0x2a2f38, roughness: 0.9 });
    const accent = new THREE.MeshStandardMaterial({ color: 0x050505, emissive: SQUAD_COLORS[squad], emissiveIntensity: 4 });
    const gun = new THREE.MeshStandardMaterial({ color: 0x15181d, roughness: 0.35, metalness: 0.9 });

    const torso = new THREE.Mesh(new THREE.CapsuleGeometry(0.24, 0.42, 6, 12), armour);
    torso.position.y = 1.18;
    torso.scale.set(1.15, 1, 0.8);
    const vest = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.4, 0.34), cloth);
    vest.position.set(0, 1.2, 0.02);
    const pack = new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.42, 0.18), armour);
    pack.position.set(0, 1.22, 0.26);
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.16, 20, 16), armour);
    head.position.y = 1.62;
    const visor = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.06, 0.1), accent);
    visor.position.set(0, 1.64, -0.12);
    const shoulderLight = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.04, 0.12), accent);
    shoulderLight.position.set(0.24, 1.42, 0);
    this.body.add(torso, vest, pack, head, visor, shoulderLight);

    for (const side of [-1, 1]) {
      const hip = new THREE.Group();
      hip.position.set(0.11 * side, 0.88, 0);
      const thigh = new THREE.Mesh(new THREE.CapsuleGeometry(0.085, 0.36, 4, 10), cloth);
      thigh.position.y = -0.22;
      const shin = new THREE.Mesh(new THREE.CapsuleGeometry(0.075, 0.36, 4, 10), armour);
      shin.position.y = -0.62;
      const boot = new THREE.Mesh(new THREE.BoxGeometry(0.13, 0.09, 0.26), armour);
      boot.position.set(0, -0.84, -0.04);
      hip.add(thigh, shin, boot);
      this.legs.push(hip);
      this.body.add(hip);

      const shoulder = new THREE.Group();
      shoulder.position.set(0.3 * side, 1.4, 0);
      const arm = new THREE.Mesh(new THREE.CapsuleGeometry(0.065, 0.42, 4, 10), cloth);
      arm.position.y = -0.24;
      shoulder.add(arm);
      shoulder.rotation.x = -0.9;
      this.arms.push(shoulder);
      this.body.add(shoulder);
    }

    const rifle = new THREE.Group();
    const receiver = new THREE.Mesh(new THREE.BoxGeometry(0.07, 0.12, 0.5), gun);
    const barrel = new THREE.Mesh(new THREE.CylinderGeometry(0.018, 0.018, 0.38, 10), gun);
    barrel.rotation.x = Math.PI / 2;
    barrel.position.z = -0.42;
    const sight = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.04, 0.08), accent);
    sight.position.set(0, 0.09, -0.05);
    rifle.add(receiver, barrel, sight);
    rifle.position.set(0.18, 1.25, -0.32);
    this.body.add(rifle);

    this.body.traverse((o) => { if ((o as THREE.Mesh).isMesh) { o.castShadow = true; o.receiveShadow = true; } });
    this.root.add(this.body);
    this.materials.push(armour, cloth, accent, gun);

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
    // A small squad-coloured chevron over teammates' heads, so friends are easy to tell apart at a glance.
    this.marker = new THREE.Mesh(new THREE.ConeGeometry(0.14, 0.24, 4), new THREE.MeshBasicMaterial({ color: SQUAD_COLORS[squad], depthTest: false, transparent: true, opacity: 0.85 }));
    this.marker.rotation.x = Math.PI;
    this.marker.position.y = 2.15;
    this.marker.renderOrder = 10;
    this.marker.visible = false;
    this.root.add(this.marker);

    this.rope = new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]), new THREE.LineBasicMaterial({ color: SQUAD_COLORS[squad] }));
    this.rope.frustumCulled = false;
    this.rope.visible = false;
  }

  get grappleLine() { return this.rope; }

  /**
   * Combat state from the snapshot flags: lying down when eliminated, the shield, the cloak (a faint shimmer, or
   * fully drawn while revealed) and the Data Core.
   */
  status(flags: number, dt: number, friendly: boolean, self = false) {
    const alive = (flags & FLAG_ALIVE) !== 0;
    this.fall += ((alive ? 0 : 1) - this.fall) * Math.min(1, dt * 6);
    this.root.rotation.x = -this.fall * Math.PI * 0.48;
    this.shield.visible = alive && (flags & FLAG_SHIELD) !== 0;
    const cloaked = alive && (flags & FLAG_CLOAK) !== 0 && (flags & FLAG_REVEALED) === 0;
    const want = cloaked ? (friendly ? 0.35 : 0.08) : 1;
    this.opacity += (want - this.opacity) * Math.min(1, dt * 8);
    const transparent = this.opacity < 0.99;
    for (const m of this.materials) {
      if (m.transparent !== transparent) { m.transparent = transparent; m.needsUpdate = true; }
      m.opacity = this.opacity;
    }
    this.core.visible = alive && (flags & FLAG_CARRIER) !== 0;
    this.spin += dt * 3;
    this.core.rotation.y = this.spin;
    this.marker.visible = friendly && alive && !self;
  }

  /** Pose the avatar. `pos` is the capsule centre to draw at. */
  update(c: AvatarPose, pos: THREE.Vector3, yaw: number, dt: number) {
    this.root.position.set(pos.x, pos.y - FEET_OFFSET, pos.z);
    this.root.rotation.y = yaw;
    const speed = c.speed;
    const moving = c.grounded && c.mode === 'ground' && speed > 0.3;
    this.phase += dt * (moving ? speed * 1.9 : 0);
    const swing = moving ? Math.min(0.9, speed * 0.12) : 0;
    const air = !c.grounded && c.mode !== 'grapple';
    this.legs[0]!.rotation.x = air ? -0.5 : Math.sin(this.phase) * swing;
    this.legs[1]!.rotation.x = air ? 0.3 : -Math.sin(this.phase) * swing;
    const targetLean = c.mode === 'slide' ? -0.9 : c.mode === 'grapple' ? -0.25 : 0;
    this.lean += (targetLean - this.lean) * Math.min(1, dt * 10);
    this.body.rotation.x = this.lean;
    this.body.position.y = c.mode === 'slide' ? -0.45 : moving ? Math.abs(Math.sin(this.phase)) * 0.04 : 0;
    this.arms[0]!.rotation.x = c.mode === 'grapple' ? -2.6 : -0.9;

    if (c.mode === 'grapple' && c.anchor) {
      const a = c.anchor;
      const hand = new THREE.Vector3(-0.3, 1.6, 0).applyEuler(this.root.rotation).add(this.root.position);
      (this.rope.geometry as THREE.BufferGeometry).setFromPoints([hand, new THREE.Vector3(a.x, a.y, a.z)]);
      this.rope.visible = true;
    } else this.rope.visible = false;
  }
}
