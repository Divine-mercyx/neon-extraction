import * as THREE from 'three';

import { EVENT, type MachineKind, type MachineState, type SquadId, type WorldState } from '@neon/shared';

import { SQUAD_COLORS } from './avatar';

/**
 * The vault event in the world: the crashed vault with its laser pillar (visible over the whole city), turrets,
 * drones with spotlights, the Aegis mech, the Data Core beacon, the extraction zones and the containment grid.
 * Everything is driven by the `w` block of each snapshot; nothing here affects the simulation.
 */
export class EventView {
  private readonly root = new THREE.Group();
  private readonly vault: THREE.Group;
  private readonly pillar: THREE.Mesh;
  private readonly beacon: THREE.Group;
  private readonly zones: THREE.Group[] = [];
  private readonly grid: THREE.Mesh[] = [];
  private readonly machines = new Map<number, { kind: MachineKind; obj: THREE.Group; head: THREE.Object3D; laser?: THREE.Mesh; light?: THREE.SpotLight }>();
  private readonly grenades = new Map<number, THREE.Mesh>();
  private readonly grenadeGeo = new THREE.SphereGeometry(0.11, 10, 8);
  private readonly grenadeMat = new THREE.MeshBasicMaterial({ color: 0xffb347 });
  private readonly steel = new THREE.MeshStandardMaterial({ color: 0x2a3038, roughness: 0.45, metalness: 0.85 });
  private readonly dark = new THREE.MeshStandardMaterial({ color: 0x101318, roughness: 0.6, metalness: 0.7 });
  private t = 0;

  constructor(private readonly scene: THREE.Scene) {
    scene.add(this.root);

    // The vault: an armoured strongbox with glowing seams.
    this.vault = new THREE.Group();
    const box = new THREE.Mesh(new THREE.BoxGeometry(2.6, 1.8, 2.6), this.steel);
    box.position.y = 0.9;
    box.castShadow = box.receiveShadow = true;
    const seam = new THREE.MeshStandardMaterial({ color: 0x000000, emissive: 0xffd23f, emissiveIntensity: 3 });
    for (const y of [0.35, 1.45]) {
      const band = new THREE.Mesh(new THREE.BoxGeometry(2.66, 0.06, 2.66), seam);
      band.position.y = y;
      this.vault.add(band);
    }
    this.vault.add(box);
    this.vault.visible = false;
    this.root.add(this.vault);
    this.pillar = new THREE.Mesh(new THREE.CylinderGeometry(0.6, 0.6, 400, 12, 1, true), new THREE.MeshBasicMaterial({ color: 0xffd23f, transparent: true, opacity: 0.35, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide, fog: false }));
    this.pillar.visible = false;
    this.root.add(this.pillar);

    // The core's beacon when it lies on the ground: a spinning crystal and a column of light.
    this.beacon = new THREE.Group();
    const crystal = new THREE.Mesh(new THREE.OctahedronGeometry(0.35), new THREE.MeshBasicMaterial({ color: 0xffd23f }));
    crystal.position.y = 0.8;
    crystal.name = 'crystal';
    const column = new THREE.Mesh(new THREE.CylinderGeometry(0.25, 0.25, 60, 8, 1, true), new THREE.MeshBasicMaterial({ color: 0xffd23f, transparent: true, opacity: 0.4, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide, fog: false }));
    column.position.y = 30;
    this.beacon.add(crystal, column);
    this.beacon.visible = false;
    this.root.add(this.beacon);

    // Containment grid: four red walls of light, moved inwards as it closes.
    const gridMat = new THREE.MeshBasicMaterial({ color: 0xff1a3c, transparent: true, opacity: 0.22, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide, fog: false });
    for (let i = 0; i < 4; i++) {
      const wall = new THREE.Mesh(new THREE.PlaneGeometry(1, 160), gridMat);
      wall.position.y = 80;
      wall.visible = false;
      this.grid.push(wall);
      this.root.add(wall);
    }
  }

  update(w: WorldState | null, dt: number, mySquad: SquadId) {
    this.t += dt;
    if (!w) { this.root.visible = false; return; }
    this.root.visible = true;
    const crashed = w.stage !== 'incoming';
    this.vault.visible = crashed;
    this.vault.position.set(w.vault.x, w.vault.y, w.vault.z);
    // The pillar marks the vault until the core leaves it; then the beacon or the carrier takes over.
    this.pillar.visible = crashed && (w.stage === 'locked' || w.stage === 'open' || w.stage === 'surge');
    this.pillar.position.set(w.vault.x, w.vault.y + 200, w.vault.z);
    const pm = this.pillar.material as THREE.MeshBasicMaterial;
    pm.color.setHex(w.stage === 'surge' ? 0xff2bd6 : w.stage === 'open' ? 0x39ff88 : 0xffd23f);
    pm.opacity = 0.25 + 0.1 * Math.sin(this.t * 4);

    this.beacon.visible = w.stage === 'dropped';
    this.beacon.position.set(w.core.x, w.core.y, w.core.z);
    this.beacon.getObjectByName('crystal')!.rotation.y = this.t * 2;

    // Extraction zones.
    while (this.zones.length < w.zones.length) {
      const g = new THREE.Group();
      const ring = new THREE.Mesh(new THREE.RingGeometry(EVENT.extractRadius - 0.3, EVENT.extractRadius, 48), new THREE.MeshBasicMaterial({ color: 0x39ff88, transparent: true, opacity: 0.8, side: THREE.DoubleSide, blending: THREE.AdditiveBlending, depthWrite: false }));
      ring.rotation.x = -Math.PI / 2;
      ring.position.y = 0.06;
      const light = new THREE.Mesh(new THREE.CylinderGeometry(EVENT.extractRadius, EVENT.extractRadius, 40, 32, 1, true), new THREE.MeshBasicMaterial({ color: 0x39ff88, transparent: true, opacity: 0.08, side: THREE.DoubleSide, blending: THREE.AdditiveBlending, depthWrite: false, fog: false }));
      light.position.y = 20;
      g.add(ring, light);
      this.zones.push(g);
      this.root.add(g);
    }
    w.zones.forEach((z, i) => {
      const g = this.zones[i]!;
      g.position.set(z.x, z.y, z.z);
      g.visible = w.zonesOpen;
      g.scale.setScalar(1 + 0.02 * Math.sin(this.t * 3 + i));
    });

    // The grid.
    const h = w.grid;
    const closing = h < EVENT.gridFrom - 0.01;
    const sides: [number, number, number][] = [[h, 0, Math.PI / 2], [-h, 0, Math.PI / 2], [0, h, 0], [0, -h, 0]];
    this.grid.forEach((wall, i) => {
      const [x, z, rot] = sides[i]!;
      wall.visible = closing;
      wall.position.set(x, 80, z);
      wall.rotation.y = rot;
      wall.scale.x = h * 2;
    });
    (this.grid[0]!.material as THREE.MeshBasicMaterial).opacity = 0.18 + 0.06 * Math.sin(this.t * 6);

    this.syncMachines(w.machines, mySquad);

    // Grenades in flight.
    const seen = new Set<number>();
    for (const g of w.grenades) {
      seen.add(g.id);
      let m = this.grenades.get(g.id);
      if (!m) { m = new THREE.Mesh(this.grenadeGeo, this.grenadeMat); this.grenades.set(g.id, m); this.root.add(m); }
      m.position.set(g.pos.x, g.pos.y, g.pos.z);
    }
    for (const [id, m] of this.grenades) if (!seen.has(id)) { this.root.remove(m); this.grenades.delete(id); }
  }

  private syncMachines(list: MachineState[], mySquad: SquadId) {
    const seen = new Set<number>();
    for (const s of list) {
      seen.add(s.id);
      let m = this.machines.get(s.id);
      if (!m) { m = this.buildMachine(s.kind); this.machines.set(s.id, m); this.root.add(m.obj); }
      const alive = s.hp > 0;
      m.obj.position.set(s.pos.x, s.pos.y, s.pos.z);
      // The mech turns its whole body; turrets and drones turn their heads.
      if (m.kind === 'mech') m.obj.rotation.y = s.yaw;
      else m.head.rotation.y = s.yaw;
      // Wrecks lie dark and tilted; hacked machines glow in the hacking squad's colour.
      m.obj.rotation.z = alive ? 0 : 0.5;
      const glow = alive ? (s.team ? SQUAD_COLORS[s.team] : 0xff2030) : 0x000000;
      m.obj.traverse((o) => {
        const mm = (o as THREE.Mesh).material as THREE.MeshStandardMaterial | undefined;
        if (mm && 'emissive' in mm && o.userData.glow) mm.emissive.setHex(glow);
      });
      if (m.laser) m.laser.visible = alive;
      if (m.light) { m.light.visible = alive; m.light.color.setHex(s.team === mySquad ? SQUAD_COLORS[mySquad] : 0xfff2d0); }
    }
    for (const [id, m] of this.machines) if (!seen.has(id)) { this.root.remove(m.obj); this.machines.delete(id); }
  }

  private buildMachine(kind: MachineKind) {
    const obj = new THREE.Group();
    const head = new THREE.Group();
    const eye = new THREE.MeshStandardMaterial({ color: 0x100000, emissive: 0xff2030, emissiveIntensity: 4 });
    const tag = (m: THREE.Mesh) => { m.userData.glow = true; return m; };
    let laser: THREE.Mesh | undefined;
    let light: THREE.SpotLight | undefined;
    if (kind === 'turret') {
      const base = new THREE.Mesh(new THREE.CylinderGeometry(0.45, 0.6, 0.9, 12), this.dark);
      base.position.y = 0.45;
      head.position.y = 1.0;
      const housing = new THREE.Mesh(new THREE.BoxGeometry(0.7, 0.45, 0.8), this.steel);
      const barrel = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.06, 0.9, 8), this.dark);
      barrel.rotation.x = Math.PI / 2;
      barrel.position.z = -0.75;
      const lens = tag(new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.08, 0.05), eye));
      lens.position.set(0, 0.1, -0.42);
      // The laser sight sweeps with the head.
      laser = new THREE.Mesh(new THREE.CylinderGeometry(0.012, 0.012, 36, 4), new THREE.MeshBasicMaterial({ color: 0xff2030, transparent: true, opacity: 0.55, blending: THREE.AdditiveBlending, depthWrite: false }));
      laser.rotation.x = Math.PI / 2;
      laser.position.z = -18.8;
      head.add(housing, barrel, lens, laser);
      obj.add(base, head);
    } else if (kind === 'drone') {
      const body = new THREE.Mesh(new THREE.SphereGeometry(0.45, 14, 10), this.steel);
      body.scale.y = 0.55;
      const ring = new THREE.Mesh(new THREE.TorusGeometry(0.7, 0.05, 6, 24), this.dark);
      ring.rotation.x = Math.PI / 2;
      const lens = tag(new THREE.Mesh(new THREE.SphereGeometry(0.14, 10, 8), eye));
      lens.position.y = -0.25;
      light = new THREE.SpotLight(0xfff2d0, 120, 30, 0.42, 0.5, 1.5);
      light.position.set(0, -0.3, 0);
      light.target.position.set(0, -20, 0);
      const cone = new THREE.Mesh(new THREE.ConeGeometry(6, 12, 24, 1, true), new THREE.MeshBasicMaterial({ color: 0xfff2d0, transparent: true, opacity: 0.025, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide }));
      cone.position.y = -6;
      head.add(body, ring, lens, light, light.target, cone);
      obj.add(head);
    } else {
      // The Aegis mech: a heavy walker with a front plate.
      const hull = new THREE.Mesh(new THREE.BoxGeometry(2.2, 1.6, 1.8), this.steel);
      hull.position.y = 2.4;
      const plate = new THREE.Mesh(new THREE.BoxGeometry(2.6, 2.2, 0.2), this.dark);
      plate.position.set(0, 2.3, -1.05);
      const visor = tag(new THREE.Mesh(new THREE.BoxGeometry(1.4, 0.18, 0.1), eye));
      visor.position.set(0, 3.0, -1.18);
      const cockpit = new THREE.Mesh(new THREE.BoxGeometry(1.1, 0.7, 1.0), this.steel);
      cockpit.position.y = 3.6;
      head.add(hull, plate, visor, cockpit);
      for (const side of [-1, 1]) {
        const leg = new THREE.Mesh(new THREE.BoxGeometry(0.45, 1.7, 0.6), this.dark);
        leg.position.set(0.75 * side, 0.85, 0);
        const gun = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.12, 1.4, 8), this.dark);
        gun.rotation.x = Math.PI / 2;
        gun.position.set(1.35 * side, 2.4, -0.6);
        obj.add(leg);
        head.add(gun);
      }
      obj.add(head);
    }
    obj.traverse((o) => { if ((o as THREE.Mesh).isMesh && !((o as THREE.Mesh).material as THREE.Material).transparent) o.castShadow = true; });
    return { kind, obj, head, laser, light };
  }
}
