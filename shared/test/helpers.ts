import RAPIER from '@dimforge/rapier3d-compat';

import { generateMap, Sim, type InputState } from '../src';

export async function makeSim(seed = 1337) {
  await RAPIER.init();
  return new Sim(RAPIER, generateMap(seed));
}

export function run(sim: Sim, seconds: number, inputFor: (id: number, t: number) => InputState, each?: (t: number) => void) {
  const dt = 1 / 60;
  const steps = Math.round(seconds * 60);
  for (let i = 0; i < steps; i++) {
    const t = i * dt;
    sim.step(dt, new Map(sim.characters.map((c) => [c.id, inputFor(c.id, t)])));
    each?.(t);
  }
}
