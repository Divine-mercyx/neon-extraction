import type { WeaponDef } from './combat';

/**
 * Loadout unlocks. Progression is stored in the player's browser, which they can edit, so every unlock is a
 * side-grade: it trades one strength for a matching weakness and never adds raw damage. None of them changes how
 * an operative moves, so client-side prediction is unaffected. The server accepts any id from these tables (and
 * ignores anything else); owning the unlock is checked only by the client's own profile.
 */

export type AttachmentId = 'none' | 'suppressor' | 'heavy' | 'extended' | 'speedloader' | 'compensator';
export type CyberwareId = 'none' | 'plating' | 'reflex' | 'dampers';
export interface Loadout { attachment: AttachmentId; cyberware: CyberwareId }

/** Operative finishes (cosmetic only). */
export const SKIN_IDS = ['standard', 'chrome', 'carbon', 'ash', 'sand'] as const;
export type SkinId = (typeof SKIN_IDS)[number];
export const parseSkin = (v: unknown): SkinId => (SKIN_IDS as readonly unknown[]).includes(v) ? (v as SkinId) : 'standard';

export const NO_LOADOUT: Loadout = { attachment: 'none', cyberware: 'none' };

interface WeaponMods { range?: number; recoil?: number; mag?: number; reload?: number; spread?: number; suppressed?: boolean }
interface BodyMods { armor?: number; cooldown?: number; blast?: number }

export const ATTACHMENTS: Record<AttachmentId, { name: string; up: string; down: string; mods: WeaponMods }> = {
  none: { name: 'Factory barrel', up: '', down: '', mods: {} },
  suppressor: { name: 'Suppressed barrel', up: 'Shots don’t show on enemy radar', down: '−10% range', mods: { range: 0.9, suppressed: true } },
  heavy: { name: 'Heavy barrel', up: '+15% range', down: '+12% recoil', mods: { range: 1.15, recoil: 1.12 } },
  extended: { name: 'Extended magazine', up: '+25% magazine', down: '+15% reload time', mods: { mag: 1.25, reload: 1.15 } },
  speedloader: { name: 'Speed loader', up: '−20% reload time', down: '−15% magazine', mods: { reload: 0.8, mag: 0.85 } },
  compensator: { name: 'Compensator', up: '−18% recoil', down: 'Wider spread (+0.3°)', mods: { recoil: 0.82, spread: 0.005 } },
};

export const CYBERWARE: Record<CyberwareId, { name: string; up: string; down: string; mods: BodyMods }> = {
  none: { name: 'No implant', up: '', down: '', mods: {} },
  plating: { name: 'Subdermal plating', up: '+20 armour', down: '+15% ability cooldown', mods: { armor: 20, cooldown: 1.15 } },
  reflex: { name: 'Reflex booster', up: '−15% ability cooldown', down: '−15 armour', mods: { armor: -15, cooldown: 0.85 } },
  dampers: { name: 'Kinetic dampers', up: '−30% blast damage', down: '+10% ability cooldown', mods: { blast: 0.7, cooldown: 1.1 } },
};

/** Clean up whatever a client sent: unknown ids become 'none'. */
export function parseLoadout(v: unknown): Loadout {
  const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
  const a = typeof o.attachment === 'string' && o.attachment in ATTACHMENTS ? (o.attachment as AttachmentId) : 'none';
  const c = typeof o.cyberware === 'string' && o.cyberware in CYBERWARE ? (o.cyberware as CyberwareId) : 'none';
  return { attachment: a, cyberware: c };
}

/** A primary weapon's stats with the attachment applied. */
export function applyAttachment(w: WeaponDef, a: AttachmentId): WeaponDef {
  const m = ATTACHMENTS[a].mods;
  if (!Object.keys(m).length) return w;
  const r = m.range ?? 1;
  return {
    ...w,
    range: w.range * r, falloffStart: w.falloffStart * r, falloffEnd: w.falloffEnd * r,
    recoil: { pitch: w.recoil.pitch * (m.recoil ?? 1), yaw: w.recoil.yaw * (m.recoil ?? 1) },
    mag: Math.max(1, Math.round(w.mag * (m.mag ?? 1))),
    reload: w.reload * (m.reload ?? 1),
    // Spread is widened by a fixed angle (radians), so it costs even the dead-accurate Rail Lance.
    spread: w.spread + (m.spread ?? 0), moveSpread: w.moveSpread + (m.spread ?? 0),
    ...(w.slideSpread !== undefined ? { slideSpread: w.slideSpread + (m.spread ?? 0) } : {}),
  };
}

export const cyberMods = (c: CyberwareId) => ({ armor: CYBERWARE[c].mods.armor ?? 0, cooldown: CYBERWARE[c].mods.cooldown ?? 1, blast: CYBERWARE[c].mods.blast ?? 1 });
export const isSuppressed = (l: Loadout) => !!ATTACHMENTS[l.attachment].mods.suppressed;
