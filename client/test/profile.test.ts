import { describe, expect, it } from 'vitest';

import { applyResult, exportCode, freshProfile, importCode, reward, sanitize } from '../src/profile';

describe('profile and save codes', () => {
  it('a save code round-trips the profile exactly', () => {
    const p = freshProfile();
    p.credits = 4321;
    p.unlockedAttachments.push('heavy', 'suppressor');
    p.operativeSkins.push('chrome');
    p.equipped = { attachment: 'heavy', cyberware: 'none', skin: 'chrome' };
    p.careerStats.matches = 7;
    const code = exportCode(p);
    expect(code.startsWith('NX1.')).toBe(true);
    expect(importCode(code)).toEqual(p);
    // Whitespace from copying and pasting is fine.
    expect(importCode(`  ${code.slice(0, 20)}\n${code.slice(20)}  `)).toEqual(p);
  });

  it('a damaged or foreign code is refused', () => {
    const code = exportCode(freshProfile());
    expect(() => importCode('hello')).toThrow(/not a Neon Extraction save code/);
    const parts = code.split('.');
    const tampered = `${parts[0]}.${btoa(atob(parts[1]!).replace('"credits":500', '"credits":999999'))}.${parts[2]}`;
    expect(() => importCode(tampered)).toThrow(/damaged/);
  });

  it('hand-edited profiles are repaired, not trusted blindly', () => {
    const p = sanitize({ credits: -50, unlockedAttachments: ['heavy', 'laser-sword'], operativeSkins: ['gold'], equipped: { attachment: 'suppressor', skin: 'gold', cyberware: 'reflex' }, careerStats: { matches: 'many' } });
    expect(p.credits).toBe(0);
    expect(p.unlockedAttachments).toEqual(['none', 'heavy']);
    expect(p.operativeSkins).toEqual(['standard']);
    // Equipping something not owned falls back to the default.
    expect(p.equipped).toEqual({ attachment: 'none', cyberware: 'none', skin: 'standard' });
    expect(p.careerStats.matches).toBe(0);
    expect(sanitize(null)).toEqual(freshProfile());
  });

  it('a match pays credits and adds to the career record', () => {
    const p = freshProfile();
    const r = { won: true, extracted: true, kills: 3, deaths: 1, shots: 100, hits: 30, score: 2500 };
    const earned = applyResult(p, r);
    expect(earned).toBe(reward(r));
    expect(earned).toBe(150 + 180 + 250 + 400 + 600);
    expect(p.credits).toBe(500 + earned);
    expect(p.careerStats).toEqual({ matches: 1, wins: 1, extractions: 1, eliminations: 3, deaths: 1, shotsFired: 100, shotsHit: 30 });
  });
});
