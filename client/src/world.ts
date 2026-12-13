import * as THREE from 'three';

import { MAP_HALF, rng, type Box, type GameMap } from '@neon/shared';

import { asphalt, concrete, facade, metal, signTexture, type PbrSet } from './textures';

/**
 * Turns the shared map into meshes. Boxes are merged into one mesh per material, with UVs in world metres so
 * textures keep a constant real-world scale on every face (no stretched concrete on long parapets).
 */

type Bucket = { pos: number[]; nor: number[]; uv: number[]; idx: number[]; tile: number };
type MatKey = 'roof' | 'street' | 'facade' | 'concrete' | 'metal' | 'boundary';

const FACES: { n: [number, number, number]; u: [number, number, number]; v: [number, number, number] }[] = [
  { n: [1, 0, 0], u: [0, 0, -1], v: [0, 1, 0] },
  { n: [-1, 0, 0], u: [0, 0, 1], v: [0, 1, 0] },
  { n: [0, 1, 0], u: [1, 0, 0], v: [0, 0, -1] },
  { n: [0, -1, 0], u: [1, 0, 0], v: [0, 0, 1] },
  { n: [0, 0, 1], u: [1, 0, 0], v: [0, 1, 0] },
  { n: [0, 0, -1], u: [-1, 0, 0], v: [0, 1, 0] },
];

function routeFace(kind: Box['kind'], face: number): MatKey | null {
  const top = face === 2, bottom = face === 3;
  switch (kind) {
    case 'street': return top ? 'street' : null;
    case 'building': return top ? 'roof' : bottom ? null : 'facade';
    case 'boundary': return bottom ? null : 'boundary';
    case 'bridge': case 'metal': return 'metal';
    default: return bottom ? null : 'concrete';
  }
}

function emitBox(b: Box, buckets: Record<MatKey, Bucket>) {
  const q = new THREE.Quaternion();
  if (b.rot) q.setFromAxisAngle(b.rot.axis === 'x' ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 0, 1), b.rot.angle);
  const h = [b.half.x, b.half.y, b.half.z];
  const tmp = new THREE.Vector3();
  FACES.forEach((f, fi) => {
    const key = routeFace(b.kind, fi);
    if (!key) return;
    const bk = buckets[key];
    const base = bk.pos.length / 3;
    const n = new THREE.Vector3(...f.n).applyQuaternion(q);
    // Face extents along u and v in local space.
    const ax = (vec: number[]) => vec.findIndex((x) => x !== 0);
    const hu = h[ax(f.u)]!, hv = h[ax(f.v)]!, hn = h[ax(f.n)]!;
    for (const [su, sv] of [[-1, -1], [1, -1], [1, 1], [-1, 1]] as const) {
      const local = new THREE.Vector3(
        f.n[0] * hn + f.u[0] * hu * su + f.v[0] * hv * sv,
        f.n[1] * hn + f.u[1] * hu * su + f.v[1] * hv * sv,
        f.n[2] * hn + f.u[2] * hu * su + f.v[2] * hv * sv,
      );
      tmp.copy(local).applyQuaternion(q).add(new THREE.Vector3(b.center.x, b.center.y, b.center.z));
      bk.pos.push(tmp.x, tmp.y, tmp.z);
      bk.nor.push(n.x, n.y, n.z);
      // World-metre UVs, anchored to world position so neighbouring boxes line up.
      const wu = f.u[0] * (b.center.x + local.x) + f.u[1] * (b.center.y + local.y) + f.u[2] * (b.center.z + local.z);
      const wv = f.v[0] * (b.center.x + local.x) + f.v[1] * (b.center.y + local.y) + f.v[2] * (b.center.z + local.z);
      bk.uv.push(wu / bk.tile, wv / bk.tile);
    }
    bk.idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  });
}

function toGeometry(b: Bucket) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(b.pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(b.nor, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(b.uv, 2));
  g.setIndex(b.idx);
  g.computeBoundingSphere();
  g.computeTangents?.();
  return g;
}

const pbr = (set: PbrSet, extra: THREE.MeshStandardMaterialParameters = {}) =>
  new THREE.MeshStandardMaterial({ ...set, ...extra, normalScale: new THREE.Vector2(1, 1), envMapIntensity: 1 });

const SIGN_WORDS = ['KAIJU//NET', 'SYNTHWORKS', 'ZERO DAY', 'HOTEL ONI', 'RAMEN 24H', '電脳', 'NOODLE BAR', 'DATA HAVEN', 'VOLT', 'NEO-KYOTO', 'CHROME', 'ARC LIGHT', '夜市', 'PULSE', 'GRIDLOCK'];

export function buildWorld(map: GameMap, scene: THREE.Scene) {
  const buckets = Object.fromEntries(
    (['roof', 'street', 'facade', 'concrete', 'metal', 'boundary'] as MatKey[]).map((k) => [k, { pos: [], nor: [], uv: [], idx: [], tile: k === 'facade' ? 28 : k === 'street' ? 10 : k === 'roof' ? 8 : 3 }]),
  ) as unknown as Record<MatKey, Bucket>;
  for (const b of map.boxes) emitBox(b, buckets);

  const facadeSet = facade(11);
  const mats: Record<MatKey, THREE.Material> = {
    roof: pbr(asphalt(3)),
    street: pbr(asphalt(5)),
    facade: pbr(facadeSet, { emissive: new THREE.Color(1, 1, 1), emissiveIntensity: 0.9 }),
    concrete: pbr(concrete(7)),
    metal: pbr(metal(9), { metalness: 0.85 }),
    boundary: pbr(concrete(13), { color: new THREE.Color(0.35, 0.35, 0.4) }),
  };
  for (const key of Object.keys(buckets) as MatKey[]) {
    if (buckets[key].pos.length === 0) continue;
    const mesh = new THREE.Mesh(toGeometry(buckets[key]), mats[key]);
    mesh.castShadow = key !== 'street' && key !== 'boundary';
    mesh.receiveShadow = true;
    mesh.name = `world:${key}`;
    scene.add(mesh);
  }

  // Neon signs: emissive panels bright enough to bloom, plus a thin housing.
  const r = rng(map.seed + 1);
  for (const s of map.signs) {
    const tex = signTexture(r.pick(SIGN_WORDS), s.color);
    const mat = new THREE.MeshStandardMaterial({ color: 0x050505, emissive: new THREE.Color(1, 1, 1), emissiveMap: tex, emissiveIntensity: 4, roughness: 0.4 });
    const plane = new THREE.Mesh(new THREE.PlaneGeometry(s.width, s.height), mat);
    plane.position.set(s.center.x, s.center.y, s.center.z);
    plane.lookAt(s.center.x + s.normal.x, s.center.y + s.normal.y, s.center.z + s.normal.z);
    scene.add(plane);
  }

  // Jump pads: steel plate with a glowing ring.
  const padPlate = new THREE.MeshStandardMaterial({ color: 0x20262e, metalness: 0.9, roughness: 0.35 });
  const padGlow = new THREE.MeshStandardMaterial({ color: 0x001018, emissive: 0x19e6ff, emissiveIntensity: 2.2 });
  for (const p of map.jumpPads) {
    const plate = new THREE.Mesh(new THREE.CylinderGeometry(p.halfX * 1.05, p.halfX * 1.1, 0.08, 32), padPlate);
    plate.position.set(p.center.x, p.center.y + 0.04, p.center.z);
    plate.receiveShadow = true;
    const ring = new THREE.Mesh(new THREE.TorusGeometry(p.halfX * 0.85, 0.06, 8, 40), padGlow);
    ring.rotation.x = -Math.PI / 2;
    ring.position.set(p.center.x, p.center.y + 0.1, p.center.z);
    scene.add(plate, ring);
  }

  // Coloured practical lights at the landmarks and spawns (few, so the frame budget holds).
  const lightColors = [0xff2bd6, 0x19e6ff, 0x7c4dff];
  map.landmarks.forEach((l, i) => {
    const light = new THREE.PointLight(lightColors[i % 3], 600, 70, 2);
    light.position.set(l.top.x, l.top.y + 8, l.top.z);
    scene.add(light);
  });
  for (const s of map.spawns) {
    const p = s.points[1]!;
    const light = new THREE.PointLight(0xffc27a, 160, 30, 2);
    light.position.set(p.x, p.y + 5, p.z);
    scene.add(light);
  }

  addSkyline(scene, map.seed);
}

/** Distant towers outside the arena: no colliders, they only give the city its depth through the fog. */
function addSkyline(scene: THREE.Scene, seed: number) {
  const r = rng(seed + 99);
  const set = facade(21);
  const mat = new THREE.MeshStandardMaterial({ ...set, emissive: new THREE.Color(1, 1, 1), emissiveIntensity: 1.2, roughness: 0.6 });
  const count = 220;
  const geo = new THREE.BoxGeometry(1, 1, 1);
  // Scale UVs per instance is not possible on one geometry; a mid-size repeat reads well at distance.
  geo.attributes.uv!.array.forEach((_, i, arr) => { (arr as Float32Array)[i] = (arr as Float32Array)[i]! * 6; });
  set.map.repeat.set(1, 1);
  const mesh = new THREE.InstancedMesh(geo, mat, count);
  const m = new THREE.Matrix4();
  for (let i = 0; i < count; i++) {
    const a = r.range(0, Math.PI * 2);
    const d = r.range(MAP_HALF + 60, MAP_HALF + 520);
    const w = r.range(20, 45), h = r.range(40, 180);
    m.compose(new THREE.Vector3(Math.cos(a) * d, h / 2 - 10, Math.sin(a) * d), new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), r.range(0, Math.PI)), new THREE.Vector3(w, h, r.range(20, 45)));
    mesh.setMatrixAt(i, m);
  }
  scene.add(mesh);
}
