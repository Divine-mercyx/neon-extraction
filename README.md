# Neon Extraction

A browser-native, third-person cyberpunk PvPvE extraction shooter: four squads of three on rain-soaked
rooftops, a crashed corporate data vault, and a race to extract. Built with Three.js, Rapier and
(from Milestone 2) Colyseus, following the *Neon Extraction Master GDD & Technical Specification v2.0*.

## Status

| Milestone | Scope | State |
|---|---|---|
| 1. Core & physics | Monorepo, procedural rooftop arena, PBR materials, Rapier character controller with sprint, slide, jump, mantle, grapple and jump pads | **Done** |
| 2. Netcode & bots | Colyseus rooms, 4-squad assignment, client-side prediction, utility-AI squad pathfinding | Next |
| 3. Combat & event | 3 classes, 5 weapons, hitscan/projectile ballistics, Data Vault event, turrets, drones, mech, containment grid, extraction | Planned |
| 4. Realism & UI | Rigged .glb models, SSAO, HRTF audio, full HUD, localStorage progression and save codes | Planned |

## Run it

```bash
pnpm install
pnpm dev            # http://localhost:5173
```

Controls: **WASD** move · **mouse** look · **Shift** sprint · **C / Ctrl** slide (while sprinting) ·
**Space** jump (at a ledge: mantle) · **E / Q / right mouse** grapple, press again or jump to let go.
Glowing rings are pneumatic jump pads; the ones in the streets launch you back onto the roofs.

## Layout

```
shared/   TypeScript simulation shared by client, server and bots
  src/constants.ts   movement, class and map constants
  src/map.ts         deterministic procedural arena (seeded): 81 towers, walkways, parapets, cover, pads, signs
  src/sim.ts         Rapier world + kinematic character controller (sprint, slide, jump, mantle, grapple, pads)
  test/              map, movement and fuzz tests
client/   Three.js renderer, input, camera, HUD
  src/world.ts       map → merged meshes with world-scale UVs, neon signs, pads, lights, skyline
  src/textures.ts    procedural PBR texture sets (albedo, normal, roughness, emissive)
  src/avatar.ts      stand-in operative (replaced by rigged .glb in Milestone 4)
  src/main.ts        renderer, post-processing, fixed-step loop, camera, HUD, autotest
  e2e/run.mjs        browser verification at 1080p, 1440p and laptop size
```

The movement code lives in `shared/` so the client (prediction), the server (authority) and bots run exactly the
same rules.

## Rendering

- `MeshStandardMaterial` everywhere with generated albedo, normal and roughness maps: wet asphalt with mirror-like
  puddles, pitted concrete, brushed steel, and facades with lit office windows on an emissive map.
- Environment map built from neon panels (PMREM), so puddles and steel reflect coloured light.
- ACES filmic tone mapping, exponential fog, soft shadows from a moon light that follows the player, rain.
- Selective-looking bloom (UnrealBloomPass with a high threshold) on neon signs, pads, visors and lit windows.
- Dynamic resolution: when frames take longer than the 60 FPS budget, the render scale drops (down to half) and
  climbs back when there is headroom.

## Verification

```bash
pnpm typecheck
pnpm test                               # shared: map, movement and fuzz tests
pnpm build && pnpm --filter @neon/client e2e   # browser autotest + screenshots in client/e2e/out
```

- **Movement tests** check walk/sprint/slide speeds, jump height, mantling onto a planter, falling onto the street,
  jump-pad launch, grappling and the grapple lock for the Data Core carrier.
- **Fuzz test**: 12 operatives with random inputs (sprint, slide, jump, grapple in all directions) for two simulated
  minutes on three seeds. Every operative is checked for wall-clipping 12 times a second; none may clip, fall
  below the street, trigger the fall respawn, or leave the arena. A control test proves the clipping check fires
  when a capsule is placed inside a wall.
- **Browser autotest** (`?autotest`): the player sprints, slides, jumps, mantles and grapples toward the centre while
  the other eleven operatives move at random; it records frame times and clipping, checks for console errors and
  HUD overlap, and saves a screenshot per viewport.

**FPS:** the autotest reports FPS but only enforces it with `MIN_FPS=60` (for example
`MIN_FPS=60 GPU=1 pnpm --filter @neon/client e2e` on a machine with a GPU). Headless CI renders on the CPU
(SwiftShader), where any 3D scene runs at a few frames per second, so the 60 FPS target can only be confirmed on
real hardware.
