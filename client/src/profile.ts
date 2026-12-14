import { ATTACHMENTS, CYBERWARE, type AttachmentId, type CyberwareId, type Loadout } from '@neon/shared';

import { SKINS } from './operative';

/**
 * Progression without a database: everything lives in this browser's localStorage under one key, and can be carried
 * to another browser as a save code (the profile's JSON, Base64-encoded with a checksum). Unlocks are side-grades
 * only (see ATTACHMENTS and CYBERWARE in shared/src/loadout.ts), so editing the profile by hand buys no advantage;
 * the server validates the ids it is sent and nothing else.
 */

export const PROFILE_KEY = 'neon_extraction_profile_v1';

export interface CareerStats { matches: number; wins: number; extractions: number; eliminations: number; deaths: number; shotsFired: number; shotsHit: number }
export interface Profile {
  v: 1;
  credits: number;
  unlockedAttachments: AttachmentId[];
  unlockedCyberware: CyberwareId[];
  operativeSkins: string[];
  equipped: { attachment: AttachmentId; cyberware: CyberwareId; skin: string };
  careerStats: CareerStats;
}

export const PRICES = { attachment: 1200, cyberware: 1800, skin: 900 };

export function freshProfile(): Profile {
  return {
    v: 1,
    credits: 500,
    unlockedAttachments: ['none'],
    unlockedCyberware: ['none'],
    operativeSkins: ['standard'],
    equipped: { attachment: 'none', cyberware: 'none', skin: 'standard' },
    careerStats: { matches: 0, wins: 0, extractions: 0, eliminations: 0, deaths: 0, shotsFired: 0, shotsHit: 0 },
  };
}

const ids = <T extends string>(v: unknown, valid: Record<string, unknown>, fallback: T): T[] => {
  const list = Array.isArray(v) ? v.filter((x): x is T => typeof x === 'string' && x in valid) : [];
  return [...new Set([fallback, ...list])];
};
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);

/** Accept anything that looks like a profile and repair it into a valid one (unknown ids dropped, numbers clamped). */
export function sanitize(raw: unknown): Profile {
  const base = freshProfile();
  if (!raw || typeof raw !== 'object') return base;
  const r = raw as Partial<Profile>;
  const p: Profile = {
    v: 1,
    credits: num(r.credits),
    unlockedAttachments: ids<AttachmentId>(r.unlockedAttachments, ATTACHMENTS, 'none'),
    unlockedCyberware: ids<CyberwareId>(r.unlockedCyberware, CYBERWARE, 'none'),
    operativeSkins: ids<string>(r.operativeSkins, SKINS, 'standard'),
    equipped: { ...base.equipped },
    careerStats: { ...base.careerStats },
  };
  const cs = (r.careerStats ?? {}) as Partial<CareerStats>;
  for (const k of Object.keys(p.careerStats) as (keyof CareerStats)[]) p.careerStats[k] = num(cs[k]);
  const eq = (r.equipped ?? {}) as Partial<Profile['equipped']>;
  if (eq.attachment && p.unlockedAttachments.includes(eq.attachment)) p.equipped.attachment = eq.attachment;
  if (eq.cyberware && p.unlockedCyberware.includes(eq.cyberware)) p.equipped.cyberware = eq.cyberware;
  if (eq.skin && p.operativeSkins.includes(eq.skin)) p.equipped.skin = eq.skin;
  return p;
}

export function loadProfile(): Profile {
  try {
    const s = localStorage.getItem(PROFILE_KEY);
    return s ? sanitize(JSON.parse(s)) : freshProfile();
  } catch {
    return freshProfile();
  }
}

export function saveProfile(p: Profile) {
  try { localStorage.setItem(PROFILE_KEY, JSON.stringify(p)); } catch { /* private window: kept for this session only */ }
}

// ---- save codes ----

function checksum(s: string) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(36);
}

export function exportCode(p: Profile): string {
  const json = JSON.stringify(p);
  const b64 = btoa(String.fromCharCode(...new TextEncoder().encode(json)));
  return `NX1.${b64}.${checksum(json)}`;
}

export function importCode(code: string): Profile {
  const m = /^NX1\.([A-Za-z0-9+/=]+)\.([0-9a-z]+)$/.exec(code.trim().replace(/\s+/g, ''));
  if (!m) throw new Error('That is not a Neon Extraction save code.');
  let json: string;
  try { json = new TextDecoder().decode(Uint8Array.from(atob(m[1]!), (c) => c.charCodeAt(0))); } catch { throw new Error('The save code is damaged.'); }
  if (checksum(json) !== m[2]) throw new Error('The save code is damaged or incomplete.');
  return sanitize(JSON.parse(json));
}

// ---- match rewards ----

export interface MatchResult { won: boolean; extracted: boolean; kills: number; deaths: number; shots: number; hits: number; score: number }

/** Credits for a finished match: a base for playing, plus kills, the squad's score, and a bonus for winning or extracting. */
export function reward(r: MatchResult): number {
  return 150 + r.kills * 60 + Math.floor(r.score / 10) + (r.won ? 400 : 0) + (r.extracted ? 600 : 0);
}

export function applyResult(p: Profile, r: MatchResult): number {
  const credits = reward(r);
  p.credits += credits;
  const c = p.careerStats;
  c.matches++;
  if (r.won) c.wins++;
  if (r.extracted) c.extractions++;
  c.eliminations += r.kills;
  c.deaths += r.deaths;
  c.shotsFired += r.shots;
  c.shotsHit += r.hits;
  saveProfile(p);
  return credits;
}

export function profileSkin() { return loadProfile().equipped.skin; }
export function profileLoadout(): Loadout { const e = loadProfile().equipped; return { attachment: e.attachment, cyberware: e.cyberware }; }
