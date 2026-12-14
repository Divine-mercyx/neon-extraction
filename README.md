# Neon Extraction

A browser-native, third-person cyberpunk PvPvE extraction shooter: four squads of three on rain-soaked
rooftops, a crashed corporate data vault, and a race to extract. Built with Three.js, Rapier and
Colyseus, following the *Neon Extraction Master GDD & Technical Specification v2.0*.

## Status

| Milestone | Scope | State |
|---|---|---|
| 1. Core & physics | Monorepo, procedural rooftop arena, PBR materials, Rapier character controller with sprint, slide, jump, mantle, grapple and jump pads | **Done** |
| 2. Netcode & bots | Colyseus rooms, 4-squad assignment, client-side prediction, utility-AI squad pathfinding | **Done** |
| 3. Combat & event | 3 classes, 5 weapons, hitscan/projectile ballistics, Data Vault event, turrets, drones, mech, containment grid, extraction | **Done** |
| 4. Realism & UI | Rigged CC0 .glb operative with layered animation and ragdolls, SSAO, damage post-effects, HRTF audio, radar and glass HUD, localStorage progression with side-grade loadouts and save codes | **Done** |

## Run it

```bash
pnpm install
pnpm dev            # game server on ws://localhost:2567 and the client on http://localhost:5173
```

Open the client in up to twelve tabs or machines to fill the squads; after 10 seconds of staging every empty slot is
filled by an AI operative. If no server answers, the client plays offline: the same match logic and bots run in
the page. URL options: `?server=ws://host:2567` (or `VITE_SERVER_URL` at build time), `?offline`,
`?name=…&squad=alpha|bravo|charlie|delta&class=enforcer|netrunner|ghost`, `?quality=low`,
`?lag=150&jitter=50` (simulate a bad connection).

Controls: **WASD** move · **mouse** look · **Shift** sprint · **C / Ctrl** slide (while sprinting) ·
**Space** jump (at a ledge: mantle) · **E / right mouse** grapple, press again or jump to let go ·
**left mouse** fire · **R** reload · **1 / 2** primary / secondary · **Q** class ability · **F** interact (decrypt,
take the core) · **G** overclock the vault (in the 0.75 s after it opens).
**[ / ]** brightness (also a slider on the start card) · **M** sound on/off · **H** hide the key legend.

Prompts under the crosshair show what you can do right now (grapple when the crosshair is on something in reach,
slide at speed, mantle at a ledge). On phones and tablets the game uses on-screen controls: a movement stick on the
left (push it to the rim to sprint), drag on the right to look, and round Jump, Slide, Hook and Sprint buttons that
light up when that move is possible, plus Fire, Skill (with a cooldown wedge), Use, Reload and weapon-swap
buttons; an Overclock button appears only while the vault can be overclocked. Switch schemes on the start card, or force one with `?touch=1` / `?touch=0`.
Glowing rings are pneumatic jump pads; the ones in the streets launch you back onto the roofs.

## Deploy

The game ships as one Docker image: the game server also serves the built page on the same port, and the page
connects back to the address it was loaded from. One service, no separate static host, no settings.

```bash
docker build -t neon-extraction .
docker run -p 2567:2567 neon-extraction    # then open http://localhost:2567
```

On a host such as Render, Railway or Fly.io, create a web service from this repository with the **Dockerfile**; the
host sets `PORT` and the server uses it. The health check is `GET /healthz`. Hosts give you HTTPS, and the page then
uses a secure WebSocket (`wss://`) to the same address automatically. If the top-right panel says **OFFLINE**, the
page could not reach the server.

- Pick a region near your players: the game's prediction hides latency, but lower is better.
- Free plans that sleep when idle make the first player wait while the server wakes; use an always-on plan for play.
- One small instance runs several 12-player matches; player progress lives in each browser, so there is no database.
- Without Docker: `pnpm install && pnpm build && pnpm server` does the same (`SERVE_CLIENT=0` turns the page off).
- To host the page somewhere else instead, build it with `VITE_SERVER_URL=wss://your-server` and run the server
  on its own.

## Armoury and progression

Every match pays credits: 150 for playing, 60 per kill, a tenth of your score, 400 for a win and 600 for an
extraction. Spend them in the **Armoury** (button on the start card) on attachments, cyberware and operative skins.
Everything is a *side-grade*: each item gives something and costs something, so a new player is never outgunned.

| Item | Price | Gain | Cost |
|---|---|---|---|
| Suppressed barrel | 1200 | shots don't show you on enemy radar, quieter | 10% less range |
| Heavy barrel | 1200 | 15% more range | 12% more recoil |
| Extended mag | 1200 | 25% bigger magazine | 15% slower reload |
| Speed loader | 1200 | 20% faster reload | 15% smaller magazine |
| Compensator | 1200 | 18% less recoil | slightly wider spread |
| Subdermal plating | 1800 | +20 armour | ability cooldowns 15% longer |
| Reflex booster | 1800 | ability cooldowns 15% shorter | −15 armour |
| Kinetic dampers | 1800 | 30% less explosive damage | ability cooldowns 10% longer |
| Finishes (Chrome, Carbon weave, Ash, Dune) | 900 | looks only | — |

The attachment applies to your primary weapon. Nothing changes movement, so prediction stays exact. The server
checks the loadout and skin you join with and ignores anything it doesn't know. Changes apply on your next deploy.

The profile lives in `localStorage` (`neon_extraction_profile_v1`): credits, unlocks, equipped items and career
stats (matches, wins, extractions, kills, deaths, shots and hits). **Export** gives a save code
(`NX1.` + Base64 + a checksum) that **Import** restores on another browser. Because every item is a side-grade,
unlocks are kept on your device and not checked against an account.

## The match

Eight minutes, four squads of three. Times are match time after the drop.

| Time | What happens |
|---|---|
| 0:30 | The Data Vault crashes onto a central roof. Stand at it and hold **F** for 25 s to decrypt; a second squad at the vault contests it, and a squad that takes over starts from zero. Turrets and drones guard it, and the Aegis mech walks the roofs around it. |
| on open | Take the core with **F**, or press **G** first to overclock: 45 s surge, your squad is revealed to everyone, payout doubled. |
| carrying | The carrier can't grapple and pulses their position every 8 s. The core drops when the carrier dies or lands on the street; on the street it returns to the vault after 5 s (15 s on a walkway). |
| 5:30–7:30 | The containment grid closes from 400 m across to 220 m; outside it you take 25 damage a second. |
| 6:30 | Two extraction zones open on opposite outer roofs. Hold the core in one for 15 s to extract and win. |
| 8:00 | Time. The squad with the most points wins; results show for 15 s and the next match starts. |

Dead operatives redeploy after 12 s on their squad's outermost roof inside the grid. Points: kill 100, decrypt 500,
schematic 750, machine 150, extraction 2000 (4000 overclocked).

**Classes:** Enforcer (Aegis Shield, a frontal barrier) · Netrunner (Breach Pulse: hacks turrets and drones within 25 m
for 12 s, glitches the mech and enemy HUDs) · Ghost (Cloak; visible only within 8 m).
**Weapons:** M-88 Kestrel rifle, Vektor-9 smart SMG, SG-12 Breacher shotgun, VX-4 Rail Lance (hitscan with head,
body and limb zones and falloff) and the M-40 Thumper launcher (bouncing grenade with a timed fuse and splash).
Hits are server-authoritative with lag compensation: the server rewinds other operatives to what you saw (up to
250 ms). Shots leave from the shoulder on the crosshair line, so they land where the crosshair points.

## Netcode

- **Authoritative server** (`server/`, Colyseus 0.18): one room per match, 12 seats. The rules are the shared
  `Match` class, so the room only moves messages.
- **Squads**: four squads of three. Players are grouped (strangers fill one squad before the next) unless they ask
  for a squad. Staging lasts 10 seconds (or until 12 players are in); then every free seat gets a bot. A player
  joining a live match takes over a bot's operative, and a bot takes over when a player leaves.
- **Inputs**: the client sends one input per 60 Hz step, numbered. The server applies each exactly once, in order,
  at most 60 per second per player with a 0.5 s allowance for jitter, so sending faster gains nothing.
- **Snapshots** at 30 Hz, per player: every operative packed into integers (cm, mrad), plus the player's own full
  movement state and the number of the last input applied.
- **Prediction and reconciliation**: the client moves its operative immediately, then on each snapshot restores the
  server state and replays the inputs the server has not applied yet. Operatives never collide with each other, so
  each can be stepped on its own clock and the replay reproduces the prediction exactly; any real difference is
  blended out over about 0.2 s (snapped if over 4 m).
- **Other operatives** are drawn 100 ms in the past, interpolated between snapshots.

## Bots

Bots press the same buttons as players (an input per 60 Hz step) and so move under exactly the same physics and
cooldowns. Navigation uses a graph of roofs and the street with four kinds of link: walkways, grapples to a
neighbouring parapet (jump, then fire at the top of the jump), climbs from the street (grapple to a parapet) and
drops. A small utility tree picks each bot's state four times a second:

- **advance** to the squad objective (leader) or the leader's roof (followers),
- **regroup** when more than 20 m from the leader,
- **wait** (leader) while a squadmate trails by more than 20 m, for up to 8 s at a time,
- **hold** around the objective or the leader.

A human in a squad becomes its leader and the bots follow them. Cover & suppress, ability synergy and escort
behaviour arrive with combat in Milestone 3.

## Layout

```
shared/   TypeScript simulation shared by client, server and bots
  src/constants.ts   movement, class and map constants
  src/map.ts         deterministic procedural arena (seeded): 81 towers, walkways, parapets, cover, pads, signs
  src/sim.ts         Rapier world + kinematic character controller (sprint, slide, jump, mantle, grapple, pads)
  src/match.ts       the authoritative match: squads, staging, bot backfill, input queues, snapshots
  src/net.ts         wire protocol (inputs, snapshots, roster)
  src/netclient.ts   prediction/reconciliation and remote interpolation
  src/nav.ts         navigation graph (walkway, grapple, climb and drop links)
  src/bot.ts         utility-AI operative
  test/              map, movement, fuzz, match/netcode and bot tests
server/   Colyseus server: one MatchRoom per match; also serves the built page (src/static.ts)
client/   Three.js renderer, input, camera, HUD
  src/link.ts        online (Colyseus) and offline (in-page match) connections, simulated lag
  src/world.ts       map → merged meshes with world-scale UVs, neon signs, pads, lights, skyline
  src/textures.ts    procedural PBR texture sets (albedo, normal, roughness, emissive)
  src/operative.ts   loads the rigged .glb, splits clips into upper/lower body layers, aim offsets, recoil
  src/avatar.ts      operative: rig, visor, pack, weapon in hand, chevron and health bar, ragdoll on death
  src/ragdoll.ts     client-side Rapier ragdolls (11 capsules, joints) driven by the killing hit
  src/weapons.ts     procedural weapon models with muzzle and ejection points
  src/post.ts        damage pass (chromatic aberration, red edge, glitch tearing) and AO settings
  src/audio.ts       procedural Web Audio sounds with HRTF panning, distance filtering and reverb
  src/radar.ts       radar: squad, pinged enemies, machines, zones, vault and core
  src/profile.ts     localStorage profile, rewards, save codes; profileui.ts is the Armoury
  scripts/build-models.mjs  builds public/models/operative.glb from the CC0 source
  src/main.ts        renderer, post-processing, fixed-step loop, camera, HUD, autotest
  e2e/run.mjs        browser verification against the real server: 3 viewports, then 4 clients in one match
```

The movement code lives in `shared/` so the client (prediction), the server (authority) and bots run exactly the
same rules.

## Rendering

- `MeshStandardMaterial` everywhere with generated albedo, normal and roughness maps: wet asphalt with mirror-like
  puddles, pitted concrete, brushed steel, and facades with lit office windows on an emissive map.
- Environment map built from neon panels (PMREM), so puddles and steel reflect coloured light.
- ACES filmic tone mapping, exponential fog, soft shadows from a moon light that follows the player, rain.
- Selective-looking bloom (UnrealBloomPass with a high threshold) on neon signs, pads, visors and lit windows.
- Ground-truth ambient occlusion (GTAOPass) darkens corners, ledges and contact points; off at `?quality=low`
  or with `?ao=0`, and switched off automatically if the frame rate stays low at the lowest render scale.
- Damage effects: chromatic aberration, a red screen edge and glitch tearing (when a Netrunner's pulse hits you).
- Operatives: a rigged, animated CC0 mannequin (see `client/public/models/CREDITS.md`) with skin, squad-coloured
  trims and a glowing visor. Legs follow movement (walk, jog, sprint, crouch, jump, land) while the upper body
  aims, fires and reloads; the aim pose bends with the look pitch, and the free arm reaches for the grapple anchor.
  On death a ragdoll falls away from the killing hit (an animation at `?quality=low`). Brass ejects from every shot.
- Dynamic resolution: when frames take longer than the 60 FPS budget, the render scale drops (down to half) and
  climbs back when there is headroom.

## Audio

All sounds are generated in the browser with Web Audio (no audio files): gunshots per weapon, the rail charge,
footsteps, landings, the grapple, explosions, impacts, abilities and hit/kill markers. Each sound is placed with an
HRTF panner, gets duller and more reverberant with distance, and gets a short echo when there is a roof overhead.
Sound starts when you deploy; **M** mutes it.

## Model credits

The operative is built from Quaternius's **Universal Animation Library** (CC0 1.0, public domain). Details in
`client/public/models/CREDITS.md`. To rebuild the model: `node client/scripts/build-models.mjs <source .gltf>`.

## Verification

```bash
pnpm typecheck
pnpm test                               # shared + server tests
pnpm build && pnpm --filter @neon/client e2e   # browser runs against the server + screenshots in client/e2e/out
```

- **Movement tests** check walk/sprint/slide speeds, jump height, mantling onto a planter, falling onto the street,
  jump-pad launch, grappling and the grapple lock for the Data Core carrier.
- **Fuzz test**: 12 operatives with random inputs (sprint, slide, jump, grapple in all directions) for two simulated
  minutes on three seeds. Every operative is checked for wall-clipping 12 times a second; none may clip, fall
  below the street, trigger the fall respawn, or leave the arena. A control test proves the clipping check fires
  when a capsule is placed inside a wall.
- **Netcode tests**: a client and the match exchange messages through a simulated network (30–250 ms latency with
  jitter) for 40 seconds of random sprinting, sliding, jumping and grappling; the prediction must never need a
  correction and must end exactly on the server's position. Other tests cover malformed input, repeats, the input
  rate cap, flood recovery, squad assignment, staging, bot backfill and takeover.
- **Bot tests**: every walkway, grapple and climb link on the map is driven by a bot and must arrive without
  clipping; three two-minute matches of 12 bots must have no clipping or falls, under 3% of time on the street,
  every bot crossing at least three roofs and followers within 20 m of their leader over 85% of the time.
- **Combat tests**: hitscan zones and falloff, lag-compensated rewind, reload, cooldowns, shield and cloak,
  grenade bounce and splash.
- **Event tests** and **bot-vs-bot matches**: decrypt, contest and takeover, overclock, core drop and recall, grid
  damage, turret fire; then three whole 8-minute matches of 12 bots (seeds 1337, 42, 9001) that must reach a
  win by extraction or the time limit, with kills, machines destroyed and core handoffs. Latest run: seed 1337
  extracted at 6:45, the other two went to time after many core handoffs; 70–106 kills and all 6 machines
  destroyed per match.
- **Loadout and profile tests**: every attachment and cyberware has both a gain and a cost on every weapon and
  class, the server rejects unknown items, and the profile survives save, load, export and import (a damaged
  code is refused).
- **Server test**: four real Colyseus clients join one room: same seed, squads as requested, 8 bots after staging,
  every input acknowledged in order, identical snapshots for all, bot takeover when a player leaves.
- **Browser runs** (`?autotest`, against the real server): the player sprints, slides, jumps and grapples, then the
  bot AI drives it across the roofs to the centre. Three viewports with screenshots, then four browsers at once in
  one match (one with 150 ± 50 ms of simulated lag): each must see the other 11 operatives at about 30 Hz, the
  roster must be 4 humans + 8 bots, prediction corrections must stay under 1 m, every client must have received
  identical world state at the same server ticks, and the server's bots must not clip, fall or stall.

- **Milestone 4 checks**: the browser runs also confirm the rigged model loaded and that the HUD panels (now with
  the radar) don't overlap at 1080p, 1440p and laptop size. `window.__neon.ragdolls()` reports each ragdoll's
  height and how far its parts spread; in an offline match the bodies settled on the roof with every part within
  0.65 m of the hips. The phone layout (844×390) was checked by screenshot.

**FPS:** the autotest reports FPS but only enforces it with `MIN_FPS=60` (for example
`MIN_FPS=60 GPU=1 pnpm --filter @neon/client e2e` on a machine with a GPU). Headless CI renders on the CPU
(SwiftShader), where any 3D scene runs at a few frames per second, so the 60 FPS target can only be confirmed on
real hardware.
