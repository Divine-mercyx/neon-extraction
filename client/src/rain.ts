import * as THREE from 'three';

/** Streaked rain in a box that follows the camera, as line segments (one draw call). */
export class Rain {
  readonly mesh: THREE.LineSegments;
  private readonly pos: Float32Array;
  private readonly count = 4500;
  private readonly box = new THREE.Vector3(70, 45, 70);

  constructor() {
    this.pos = new Float32Array(this.count * 6);
    for (let i = 0; i < this.count; i++) this.reset(i, Math.random() * this.box.y);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(this.pos, 3));
    this.mesh = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: 0x8fb4d8, transparent: true, opacity: 0.22, depthWrite: false }));
    this.mesh.frustumCulled = false;
  }

  private reset(i: number, y: number) {
    const x = (Math.random() - 0.5) * this.box.x;
    const z = (Math.random() - 0.5) * this.box.z;
    this.pos.set([x, y, z, x + 0.05, y + 0.55, z + 0.02], i * 6);
  }

  update(dt: number, center: THREE.Vector3) {
    const fall = 28 * dt;
    for (let i = 0; i < this.count; i++) {
      const o = i * 6;
      this.pos[o + 1]! -= fall;
      this.pos[o + 4]! -= fall;
      if (this.pos[o + 1]! < -this.box.y / 2) this.reset(i, this.box.y / 2);
    }
    this.mesh.position.copy(center);
    (this.mesh.geometry.attributes.position as THREE.BufferAttribute).needsUpdate = true;
  }
}
