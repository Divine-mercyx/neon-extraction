import * as THREE from 'three';

import type { CombatFx, Vec3, WeaponId } from '@neon/shared';

import type { Avatar } from './avatar';

/**
 * Short-lived combat effects: tracers, muzzle flashes, impact sparks, blasts and pulse rings. Everything is pooled
 * and drawn with additive, unlit materials so it reads at night and feeds the bloom pass.
 */
const TRACER_COLOR: Record<WeaponId, number> = { kestrel: 0xfff1b0, vektor: 0x9ff7ff, breacher: 0xffc27a, rail: 0xff4fe1, thumper: 0xffffff };

interface Live { obj: THREE.Object3D; age: number; life: number; tick: (k: number) => void }

export class CombatEffects {
  private readonly live: Live[] = [];
  private readonly tracerGeo = new THREE.BufferGeometry();
  private readonly flashGeo = new THREE.SphereGeometry(0.12, 8, 6);
  private readonly sparkGeo = new THREE.SphereGeometry(0.06, 6, 4);
  private readonly blastGeo = new THREE.SphereGeometry(1, 20, 14);
  private readonly ringGeo = new THREE.TorusGeometry(1, 0.06, 6, 48);
  private readonly light = new THREE.PointLight(0xffa040, 0, 30, 2);
  private readonly casingGeo = new THREE.CylinderGeometry(0.006, 0.006, 0.03, 6);
  private readonly brass = new THREE.MeshStandardMaterial({ color: 0xc9a14a, metalness: 1, roughness: 0.3 });
  private readonly shell = new THREE.MeshStandardMaterial({ color: 0xb02020, metalness: 0.3, roughness: 0.5 });
  private casings = 0;

  constructor(private readonly scene: THREE.Scene) {
    this.tracerGeo.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 0, 0, 1], 3));
    scene.add(this.light);
  }

  /** A round fired: tracer from the muzzle to where it stopped, a flash, and sparks if it struck something. */
  shot(from: Vec3, to: Vec3, w: WeaponId, hit: string, squadColor?: number) {
    const geo = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(from.x, from.y, from.z), new THREE.Vector3(to.x, to.y, to.z)]);
    const rail = w === 'rail';
    const mat = new THREE.LineBasicMaterial({ color: rail ? TRACER_COLOR.rail : squadColor ?? TRACER_COLOR[w], transparent: true, opacity: rail ? 1 : 0.85, blending: THREE.AdditiveBlending, depthWrite: false });
    const line = new THREE.Line(geo, mat);
    line.frustumCulled = false;
    this.add(line, rail ? 0.6 : 0.07, (k) => { mat.opacity = (rail ? 1 : 0.85) * (1 - k); }, () => geo.dispose());

    const flash = new THREE.Mesh(this.flashGeo, new THREE.MeshBasicMaterial({ color: 0xffd27a, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false }));
    flash.position.set(from.x, from.y, from.z);
    this.add(flash, 0.05, (k) => { flash.scale.setScalar(1 + k * 2); (flash.material as THREE.MeshBasicMaterial).opacity = 1 - k; });

    if (hit !== 'none') {
      const color = hit === 'body' || hit === 'head' ? 0xff3355 : hit === 'shield' ? 0x7fe9ff : hit === 'target' ? 0xffb030 : 0xfff0c0;
      for (let i = 0; i < (hit === 'head' ? 6 : 3); i++) {
        const s = new THREE.Mesh(this.sparkGeo, new THREE.MeshBasicMaterial({ color, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false }));
        const v = new THREE.Vector3(Math.random() - 0.5, Math.random() * 0.8, Math.random() - 0.5).multiplyScalar(4);
        s.position.set(to.x, to.y, to.z);
        const p0 = s.position.clone();
        this.add(s, 0.25, (k) => { s.position.copy(p0).addScaledVector(v, k * 0.25); (s.material as THREE.MeshBasicMaterial).opacity = 1 - k; });
      }
    }
  }

  boom(at: Vec3, r: number) {
    const m = new THREE.Mesh(this.blastGeo, new THREE.MeshBasicMaterial({ color: 0xff8a2a, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false }));
    m.position.set(at.x, at.y, at.z);
    this.add(m, 0.45, (k) => { m.scale.setScalar(0.3 + r * Math.sqrt(k)); (m.material as THREE.MeshBasicMaterial).opacity = 0.9 * (1 - k); });
    this.light.position.set(at.x, at.y + 1, at.z);
    this.light.intensity = 60;
  }

  pulse(at: Vec3, color: number, radius: number) {
    const m = new THREE.Mesh(this.ringGeo, new THREE.MeshBasicMaterial({ color, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false }));
    m.rotation.x = Math.PI / 2;
    m.position.set(at.x, at.y + 0.3, at.z);
    this.add(m, 0.9, (k) => { m.scale.setScalar(0.5 + radius * k); (m.material as THREE.MeshBasicMaterial).opacity = 1 - k; });
  }

  /**
   * A spent casing thrown out of the ejection port to the operative's right, spinning, then bouncing on the floor
   * they stand on and lying there a moment.
   */
  casing(av: Avatar, w: WeaponId) {
    if (this.casings > 60) return;
    const at = new THREE.Vector3();
    if (!av.ejector(at)) return;
    const yaw = av.root.rotation.y;
    const right = new THREE.Vector3(Math.cos(yaw), 0, -Math.sin(yaw));
    const v = right.multiplyScalar(1.6 + Math.random()).add(new THREE.Vector3(0, 2 + Math.random(), 0));
    const spin = new THREE.Vector3(Math.random() * 30, Math.random() * 30, Math.random() * 30);
    const m = new THREE.Mesh(this.casingGeo, w === 'breacher' ? this.shell : this.brass);
    if (w === 'breacher') m.scale.set(2.6, 1.8, 2.6);
    m.userData.shared = true;
    m.position.copy(at);
    const floor = av.root.position.y + 0.01;
    let last = 0;
    this.casings++;
    this.add(m, 1.6, (k) => {
      const dt = (k - last) * 1.6;
      last = k;
      v.y -= 9.8 * dt;
      m.position.addScaledVector(v, dt);
      if (m.position.y < floor) { m.position.y = floor; v.y = Math.abs(v.y) * 0.35; v.x *= 0.5; v.z *= 0.5; spin.multiplyScalar(0.5); }
      m.rotation.x += spin.x * dt; m.rotation.y += spin.y * dt; m.rotation.z += spin.z * dt;
    }, () => { this.casings--; });
  }

  /** Server effects for this tick. Our own shots were already drawn when we fired, so they are skipped. */
  apply(list: CombatFx[], meId: number, colorOf: (charId: number) => number | undefined) {
    for (const f of list) {
      if (f.k === 'shot' && f.by !== meId) this.shot(f.from, f.to, f.w, f.hit, f.by > 0 ? colorOf(f.by) : 0xff3030);
      else if (f.k === 'boom') this.boom(f.at, f.r);
      else if (f.k === 'pulse') this.pulse(f.at, colorOf(f.by) ?? 0xffd23f, 25);
    }
  }

  update(dt: number) {
    this.light.intensity *= Math.exp(-dt * 12);
    for (let i = this.live.length - 1; i >= 0; i--) {
      const l = this.live[i]!;
      l.age += dt;
      const k = Math.min(1, l.age / l.life);
      l.tick(k);
      if (k >= 1) {
        this.scene.remove(l.obj);
        const m = (l.obj as THREE.Mesh).material as THREE.Material | undefined;
        if (!l.obj.userData.shared) m?.dispose();
        (l as Live & { done?: () => void }).done?.();
        this.live.splice(i, 1);
      }
    }
  }

  private add(obj: THREE.Object3D, life: number, tick: (k: number) => void, done?: () => void) {
    this.scene.add(obj);
    const l: Live & { done?: () => void } = { obj, age: 0, life, tick, done };
    this.live.push(l);
    // Never let a firefight pile up thousands of objects.
    if (this.live.length > 400) {
      const old = this.live.shift()! as Live & { done?: () => void };
      this.scene.remove(old.obj);
      old.done?.();
    }
  }
}
