import type { EntityState, SquadId, Vec3, WorldState } from '@neon/shared';

/**
 * Circular radar minimap, drawn on a canvas and turned so that up is where we look. It shows 90 m around us:
 * squadmates always; enemies only while revealed (drone spotlight, the carrier pulse, overclock) or for two seconds
 * after they fire an unsuppressed shot; corporate machines; the vault, the core, extraction zones and the edge of
 * the containment grid.
 */

const RANGE = 90;
const SQUAD_CSS: Record<SquadId, string> = { alpha: '#19e6ff', bravo: '#ff2bd6', charlie: '#ffd23f', delta: '#39ff88' };

export class Radar {
  private readonly ctx: CanvasRenderingContext2D;
  private readonly pings = new Map<number, { x: number; z: number; t: number }>();
  private t = 0;

  constructor(private readonly canvas: HTMLCanvasElement) {
    this.ctx = canvas.getContext('2d')!;
  }

  /** An enemy fired where everyone could hear it. */
  ping(id: number, at: Vec3) { this.pings.set(id, { x: at.x, z: at.z, t: this.t }); }

  draw(dt: number, me: { x: number; z: number; yaw: number; squad: SquadId; id: number }, others: Map<number, EntityState>, squadOf: (id: number) => SquadId | undefined, w: WorldState | null) {
    this.t += dt;
    const c = this.canvas;
    const size = c.clientWidth;
    if (!size) return;
    const px = Math.round(size * Math.min(2, devicePixelRatio));
    if (c.width !== px) { c.width = px; c.height = px; }
    const g = this.ctx;
    const R = px / 2;
    const k = (R - 4) / RANGE;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, px, px);
    g.save();
    g.beginPath();
    g.arc(R, R, R - 1, 0, Math.PI * 2);
    g.clip();
    g.fillStyle = 'rgba(8, 14, 26, 0.35)';
    g.fillRect(0, 0, px, px);
    // Range rings and the sweep.
    g.strokeStyle = 'rgba(120, 220, 255, 0.16)';
    g.lineWidth = 1;
    for (const r of [30, 60, 90]) { g.beginPath(); g.arc(R, R, r * k, 0, Math.PI * 2); g.stroke(); }
    const sweep = (this.t * 1.6) % (Math.PI * 2);
    const grad = g.createConicGradient?.(sweep - 0.6, R, R);
    if (grad) {
      grad.addColorStop(0, 'rgba(25, 230, 255, 0)');
      grad.addColorStop(0.09, 'rgba(25, 230, 255, 0.14)');
      grad.addColorStop(0.1, 'rgba(25, 230, 255, 0)');
      g.fillStyle = grad;
      g.fillRect(0, 0, px, px);
    }

    // World → radar: rotate so our view direction (-z at yaw 0) points up.
    const cos = Math.cos(me.yaw), sin = Math.sin(me.yaw);
    const to = (x: number, z: number): [number, number] => {
      const dx = x - me.x, dz = z - me.z;
      const rx = dx * cos - dz * sin;
      const rz = dx * sin + dz * cos;
      return [R + rx * k, R + rz * k];
    };
    const clampEdge = (p: [number, number]): [number, number, boolean] => {
      const dx = p[0] - R, dy = p[1] - R;
      const d = Math.hypot(dx, dy);
      const max = R - 7;
      return d > max ? [R + (dx / d) * max, R + (dy / d) * max, true] : [p[0], p[1], false];
    };

    if (w) {
      // Containment grid edge.
      g.strokeStyle = 'rgba(255, 60, 90, 0.7)';
      g.lineWidth = 2;
      g.beginPath();
      const h = w.grid;
      const corners: [number, number][] = [[-h, -h], [h, -h], [h, h], [-h, h]];
      corners.forEach(([x, z], i) => { const p = to(x, z); if (i) g.lineTo(p[0], p[1]); else g.moveTo(p[0], p[1]); });
      g.closePath();
      g.stroke();
      // Machines.
      for (const m of w.machines) {
        if (m.hp <= 0) continue;
        const [x, y, off] = clampEdge(to(m.pos.x, m.pos.z));
        if (off) continue;
        g.fillStyle = m.team ? SQUAD_CSS[m.team] : '#ff3b3b';
        const s = m.kind === 'mech' ? 5 : 3;
        g.fillRect(x - s, y - s, s * 2, s * 2);
      }
      // Extraction zones.
      if (w.zonesOpen) for (const z of w.zones) { const [x, y] = clampEdge(to(z.x, z.z)); g.strokeStyle = '#39ff88'; g.lineWidth = 2; g.beginPath(); g.arc(x, y, 6, 0, Math.PI * 2); g.stroke(); }
      // Vault and core.
      const diamond = (p: [number, number, boolean], color: string, s: number) => {
        g.fillStyle = color;
        g.beginPath();
        g.moveTo(p[0], p[1] - s); g.lineTo(p[0] + s, p[1]); g.lineTo(p[0], p[1] + s); g.lineTo(p[0] - s, p[1]);
        g.closePath();
        g.fill();
      };
      if (w.stage !== 'incoming') diamond(clampEdge(to(w.vault.x, w.vault.z)), 'rgba(255, 210, 63, 0.55)', 6);
      if (w.stage === 'carried' || w.stage === 'dropped' || w.stage === 'open') diamond(clampEdge(to(w.core.x, w.core.z)), '#ffd23f', 5);
    }

    // Operatives.
    for (const e of others.values()) {
      if (e.id === me.id || !(e.flags & 1)) continue;
      const squad = squadOf(e.id);
      if (!squad) continue;
      const friend = squad === me.squad;
      const ping = this.pings.get(e.id);
      const pinged = ping && this.t - ping.t < 2;
      const revealed = (e.flags & 16) !== 0;
      if (!friend && !revealed && !pinged) continue;
      const at = friend || revealed ? to(e.pos.x, e.pos.z) : to(ping!.x, ping!.z);
      const [x, y, off] = clampEdge(at);
      if (!friend && off) continue;
      g.globalAlpha = friend || revealed ? 1 : Math.max(0, 1 - (this.t - ping!.t) / 2);
      g.fillStyle = SQUAD_CSS[squad];
      if (friend) {
        // An arrow showing which way they face.
        const a = e.yaw - me.yaw;
        g.save();
        g.translate(x, y);
        g.rotate(-a);
        g.beginPath();
        g.moveTo(0, -6); g.lineTo(4.5, 4.5); g.lineTo(0, 2); g.lineTo(-4.5, 4.5);
        g.closePath();
        g.fill();
        g.restore();
      } else {
        g.beginPath();
        g.arc(x, y, 4.5, 0, Math.PI * 2);
        g.fill();
        g.strokeStyle = '#ffffff';
        g.lineWidth = 1;
        g.stroke();
      }
      g.globalAlpha = 1;
    }

    // Us.
    g.fillStyle = '#ffffff';
    g.beginPath();
    g.moveTo(R, R - 8); g.lineTo(R + 6, R + 6); g.lineTo(R, R + 3); g.lineTo(R - 6, R + 6);
    g.closePath();
    g.fill();
    g.restore();
    g.strokeStyle = 'rgba(120, 220, 255, 0.45)';
    g.lineWidth = 1.5;
    g.beginPath();
    g.arc(R, R, R - 1, 0, Math.PI * 2);
    g.stroke();
  }
}
