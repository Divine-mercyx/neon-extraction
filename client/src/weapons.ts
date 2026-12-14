import * as THREE from 'three';

import type { WeaponId } from '@neon/shared';

/**
 * The five weapons, modelled from shaped parts: each is a group whose barrel runs down -z from the grip at the
 * origin, with a `muzzle` marker at the barrel tip and a small holographic sight. Shared geometry and materials,
 * so twelve operatives carrying five guns each cost little.
 */

const steel = new THREE.MeshStandardMaterial({ color: 0x14171c, roughness: 0.32, metalness: 0.9 });
const polymer = new THREE.MeshStandardMaterial({ color: 0x23272e, roughness: 0.7, metalness: 0.1 });
const glass = new THREE.MeshBasicMaterial({ color: 0x19e6ff, transparent: true, opacity: 0.45, blending: THREE.AdditiveBlending, depthWrite: false });
const boxes = new Map<string, THREE.BoxGeometry>();
const cyls = new Map<string, THREE.CylinderGeometry>();

function box(w: number, h: number, d: number, m: THREE.Material, x: number, y: number, z: number, rx = 0) {
  const k = `${w}|${h}|${d}`;
  let g = boxes.get(k);
  if (!g) boxes.set(k, (g = new THREE.BoxGeometry(w, h, d)));
  const mesh = new THREE.Mesh(g, m);
  mesh.position.set(x, y, z);
  mesh.rotation.x = rx;
  return mesh;
}

function tube(r: number, len: number, m: THREE.Material, x: number, y: number, z: number) {
  const k = `${r}|${len}`;
  let g = cyls.get(k);
  if (!g) cyls.set(k, (g = new THREE.CylinderGeometry(r, r, len, 12)));
  const mesh = new THREE.Mesh(g, m);
  mesh.rotation.x = Math.PI / 2;
  mesh.position.set(x, y, z - len / 2);
  return mesh;
}

function sight(z: number, accent: THREE.Material) {
  const g = new THREE.Group();
  g.add(box(0.035, 0.03, 0.06, steel, 0, 0.075, z), box(0.04, 0.035, 0.004, glass, 0, 0.11, z - 0.02), box(0.012, 0.004, 0.004, accent, 0, 0.113, z - 0.024));
  return g;
}

export interface WeaponModel { group: THREE.Group; muzzle: THREE.Object3D; ejector: THREE.Object3D }

export function buildWeapon(id: WeaponId, accent: THREE.Material): WeaponModel {
  const g = new THREE.Group();
  const muzzle = new THREE.Object3D();
  const ejector = new THREE.Object3D();
  ejector.position.set(0.04, 0.04, -0.12);
  switch (id) {
    case 'kestrel': // assault rifle: long receiver, stock, curved mag, rail sight
      g.add(box(0.06, 0.09, 0.46, steel, 0, 0.02, -0.12), box(0.05, 0.08, 0.2, polymer, 0, 0.0, 0.2), box(0.04, 0.13, 0.07, polymer, 0, -0.09, -0.08, 0.25),
        box(0.035, 0.08, 0.05, polymer, 0, -0.06, 0.04, -0.3), tube(0.016, 0.26, steel, 0, 0.03, -0.35), box(0.05, 0.05, 0.16, polymer, 0, 0.02, -0.38));
      g.add(sight(-0.08, accent));
      muzzle.position.set(0, 0.03, -0.62);
      break;
    case 'vektor': // compact SMG: boxy body, straight mag, short barrel
      g.add(box(0.06, 0.1, 0.32, polymer, 0, 0.02, -0.08), box(0.035, 0.15, 0.05, steel, 0, -0.1, -0.12), box(0.035, 0.08, 0.05, polymer, 0, -0.06, 0.04, -0.3),
        tube(0.014, 0.12, steel, 0, 0.03, -0.24), box(0.02, 0.02, 0.14, steel, 0.03, 0.05, -0.08));
      g.add(sight(-0.06, accent));
      muzzle.position.set(0, 0.03, -0.37);
      break;
    case 'breacher': // pump shotgun: wide barrel over a pump tube
      g.add(box(0.07, 0.09, 0.3, steel, 0, 0.02, -0.06), box(0.05, 0.1, 0.22, polymer, 0, -0.01, 0.2), tube(0.025, 0.42, steel, 0, 0.045, -0.2),
        tube(0.02, 0.32, polymer, 0, -0.005, -0.22), box(0.06, 0.06, 0.12, polymer, 0, -0.005, -0.34), box(0.035, 0.08, 0.05, polymer, 0, -0.06, 0.04, -0.3));
      muzzle.position.set(0, 0.045, -0.62);
      break;
    case 'rail': // rail lance: long split rails with glowing coils, large scope
      g.add(box(0.07, 0.1, 0.4, steel, 0, 0.02, -0.06), box(0.05, 0.09, 0.24, polymer, 0, 0.0, 0.24), box(0.012, 0.03, 0.62, steel, 0.025, 0.03, -0.5),
        box(0.012, 0.03, 0.62, steel, -0.025, 0.03, -0.5), box(0.035, 0.08, 0.05, polymer, 0, -0.06, 0.04, -0.3), tube(0.03, 0.2, steel, 0, 0.11, 0.02));
      for (const z of [-0.3, -0.45, -0.6]) g.add(box(0.07, 0.012, 0.02, accent, 0, 0.03, z));
      muzzle.position.set(0, 0.03, -0.82);
      break;
    case 'thumper': // drum launcher: fat barrel, drum, folding grip
      g.add(box(0.08, 0.1, 0.26, polymer, 0, 0.02, -0.02), tube(0.045, 0.34, steel, 0, 0.04, -0.12), tube(0.07, 0.1, steel, 0, -0.04, 0.02),
        box(0.035, 0.08, 0.05, polymer, 0, -0.06, 0.06, -0.3), box(0.03, 0.09, 0.03, polymer, 0, -0.05, -0.28));
      g.add(sight(-0.02, accent));
      muzzle.position.set(0, 0.04, -0.47);
      break;
  }
  g.add(muzzle, ejector);
  g.traverse((o) => { if ((o as THREE.Mesh).isMesh) (o as THREE.Mesh).castShadow = true; });
  return { group: g, muzzle, ejector };
}
