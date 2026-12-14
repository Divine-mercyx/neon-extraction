import type RAPIER_NS from '@dimforge/rapier3d-compat';
import * as THREE from 'three';

import { boxRotation, type GameMap } from '@neon/shared';

/**
 * Death ragdolls. When an operative is eliminated their skeleton is handed to Rapier: eleven capsules (pelvis,
 * chest, head, upper and lower arms and legs) joined by ball joints, starting from the pose they died in, moving
 * with the body's velocity and pushed by the killing shot. Each frame the bodies drive the bones. The ragdoll world
 * is purely cosmetic and local to this browser; it holds the map's solid boxes so bodies fall onto roofs and
 * walkways, and steps only while a ragdoll is settling.
 */

type R = typeof RAPIER_NS;

const PARTS: { bone: string; parent: string | null; radius: number; length: number }[] = [
  { bone: 'DEF-hips', parent: null, radius: 0.13, length: 0.22 },
  { bone: 'DEF-spine002', parent: 'DEF-hips', radius: 0.15, length: 0.3 },
  { bone: 'DEF-head', parent: 'DEF-spine002', radius: 0.11, length: 0.14 },
  { bone: 'DEF-upper_armL', parent: 'DEF-spine002', radius: 0.055, length: 0.26 },
  { bone: 'DEF-forearmL', parent: 'DEF-upper_armL', radius: 0.05, length: 0.26 },
  { bone: 'DEF-upper_armR', parent: 'DEF-spine002', radius: 0.055, length: 0.26 },
  { bone: 'DEF-forearmR', parent: 'DEF-upper_armR', radius: 0.05, length: 0.26 },
  { bone: 'DEF-thighL', parent: 'DEF-hips', radius: 0.075, length: 0.4 },
  { bone: 'DEF-shinL', parent: 'DEF-thighL', radius: 0.06, length: 0.4 },
  { bone: 'DEF-thighR', parent: 'DEF-hips', radius: 0.075, length: 0.4 },
  { bone: 'DEF-shinR', parent: 'DEF-thighR', radius: 0.06, length: 0.4 },
];
const WORLD = 0x0001_ffff;
const PART = 0x0002_0001; // parts touch the world only, never each other

interface Part { bone: THREE.Bone; body: RAPIER_NS.RigidBody }

export class Ragdoll {
  constructor(readonly parts: Part[], readonly joints: RAPIER_NS.ImpulseJoint[]) {}
  age = 0;
}

export class RagdollWorld {
  private readonly world: RAPIER_NS.World;
  private readonly active = new Set<Ragdoll>();
  private acc = 0;

  constructor(private readonly R: R, map: GameMap) {
    this.world = new R.World({ x: 0, y: -9.81, z: 0 });
    const fixed = this.world.createRigidBody(R.RigidBodyDesc.fixed());
    for (const b of map.boxes) {
      this.world.createCollider(R.ColliderDesc.cuboid(b.half.x, b.half.y, b.half.z).setTranslation(b.center.x, b.center.y, b.center.z)
        .setRotation(boxRotation(b.rot)).setCollisionGroups(WORLD).setFriction(0.9), fixed);
    }
  }

  /** Take over a skeleton. `bones` must hold every PARTS bone; returns null if the rig lacks one. */
  spawn(bones: Map<string, THREE.Bone>, velocity: THREE.Vector3, impulse: THREE.Vector3): Ragdoll | null {
    const R = this.R;
    const parts: Part[] = [];
    const byName = new Map<string, Part>();
    const p = new THREE.Vector3();
    const q = new THREE.Quaternion();
    for (const def of PARTS) {
      const bone = bones.get(def.bone);
      if (!bone) return null;
      bone.updateWorldMatrix(true, false);
      bone.matrixWorld.decompose(p, q, new THREE.Vector3());
      const body = this.world.createRigidBody(R.RigidBodyDesc.dynamic().setTranslation(p.x, p.y, p.z).setRotation(q)
        .setLinvel(velocity.x, velocity.y, velocity.z).setLinearDamping(0.15).setAngularDamping(1.2).setCanSleep(true));
      const half = Math.max(0.01, def.length / 2 - def.radius);
      this.world.createCollider(R.ColliderDesc.capsule(half, def.radius).setTranslation(0, def.length / 2, 0)
        .setDensity(def.bone === 'DEF-hips' || def.bone === 'DEF-spine002' ? 1400 : 1000).setFriction(0.9).setCollisionGroups(PART), body);
      const part = { bone, body };
      parts.push(part);
      byName.set(def.bone, part);
    }
    const joints: RAPIER_NS.ImpulseJoint[] = [];
    for (const def of PARTS) {
      if (!def.parent) continue;
      const child = byName.get(def.bone)!;
      const parent = byName.get(def.parent)!;
      // Anchor at the child bone's origin, expressed in both bodies' frames.
      const at = child.body.translation();
      const pr = parent.body.rotation();
      const pt = parent.body.translation();
      const inParent = new THREE.Vector3(at.x - pt.x, at.y - pt.y, at.z - pt.z).applyQuaternion(new THREE.Quaternion(pr.x, pr.y, pr.z, pr.w).invert());
      joints.push(this.world.createImpulseJoint(R.JointData.spherical(inParent, { x: 0, y: 0, z: 0 }), parent.body, child.body, true));
    }
    const chest = byName.get('DEF-spine002')!.body;
    chest.applyImpulse(impulse, true);
    byName.get('DEF-hips')!.body.applyImpulse(impulse.clone().multiplyScalar(0.4), true);
    const doll = new Ragdoll(parts, joints);
    this.active.add(doll);
    return doll;
  }

  remove(doll: Ragdoll) {
    if (!this.active.delete(doll)) return;
    for (const p of doll.parts) this.world.removeRigidBody(p.body);
  }

  get count() { return this.active.size; }

  /** Debug: each active ragdoll's age, hip height and how far its parts have spread (should stay body-sized). */
  probe() {
    return [...this.active].map((d) => {
      const ps = d.parts.map((p) => p.body.translation());
      const hip = ps[0]!;
      const spread = Math.max(...ps.map((q) => Math.hypot(q.x - hip.x, q.y - hip.y, q.z - hip.z)));
      return { age: Number(d.age.toFixed(1)), hipY: Number(hip.y.toFixed(2)), spread: Number(spread.toFixed(2)) };
    });
  }

  step(dt: number) {
    if (!this.active.size) return;
    this.acc = Math.min(this.acc + dt, 0.1);
    while (this.acc >= 1 / 60) { this.world.step(); this.acc -= 1 / 60; }
    for (const d of this.active) d.age += dt;
  }

  /** Copy body transforms onto the bones (parents first, so each local transform is relative to a posed parent). */
  pose(doll: Ragdoll) {
    const world = new THREE.Matrix4();
    const inv = new THREE.Matrix4();
    for (const { bone, body } of doll.parts) {
      const t = body.translation();
      const r = body.rotation();
      world.compose(new THREE.Vector3(t.x, t.y, t.z), new THREE.Quaternion(r.x, r.y, r.z, r.w), new THREE.Vector3(1, 1, 1));
      bone.parent!.updateWorldMatrix(true, false);
      inv.copy(bone.parent!.matrixWorld).invert();
      inv.multiply(world).decompose(bone.position, bone.quaternion, new THREE.Vector3());
      bone.updateMatrixWorld(true);
    }
  }
}
