import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';

import { aimDir, EYE_HEIGHT, FEET_OFFSET, generateMap, idleInput, lenXZ, MOVE, rng, Sim, TICK_RATE, type Character, type ClassId, type InputState, type SquadId } from '@neon/shared';

import { Avatar } from './avatar';
import { Input } from './input';
import { Rain } from './rain';
import { buildWorld } from './world';

const params = new URLSearchParams(location.search);
const AUTOTEST = params.has('autotest');
const SEED = Number(params.get('seed') ?? 1337);
const MAX_PIXEL_RATIO = 1.5;

/**
 * Dynamic resolution: if frames take longer than the 60 FPS budget for a second, render fewer pixels (down to
 * half resolution); when there's headroom again, step back up. Keeps weaker laptops near 60 FPS without a menu.
 */
class ResolutionScaler {
  private t = 0;
  private frames = 0;
  private scale = 1;
  constructor(private readonly renderer: THREE.WebGLRenderer, private readonly composer: EffectComposer) {}
  sample(dt: number) {
    this.t += dt;
    this.frames++;
    if (this.t < 1) return;
    const ms = (this.t / this.frames) * 1000;
    const before = this.scale;
    if (ms > 18.5) this.scale = Math.max(0.5, this.scale - 0.1);
    else if (ms < 13 && this.scale < 1) this.scale = Math.min(1, this.scale + 0.05);
    if (this.scale !== before) {
      const pr = Math.min(devicePixelRatio, MAX_PIXEL_RATIO) * this.scale;
      this.renderer.setPixelRatio(pr);
      this.composer.setPixelRatio(pr);
      this.renderer.setSize(innerWidth, innerHeight, false);
      this.composer.setSize(innerWidth, innerHeight);
    }
    this.t = 0;
    this.frames = 0;
  }
  get value() { return this.scale; }
}

declare global {
  interface Window { __neon?: { ready: boolean; done: boolean; stats?: Record<string, number>; error?: string } }
}
window.__neon = { ready: false, done: false };

async function boot() {
  await RAPIER.init();
  const map = generateMap(SEED);
  const sim = new Sim(RAPIER, map);

  // Renderer: physically based lighting, ACES filmic tone mapping (applied by the OutputPass), soft shadows.
  const canvas = document.getElementById('game') as HTMLCanvasElement;
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(devicePixelRatio, MAX_PIXEL_RATIO));
  renderer.setSize(innerWidth, innerHeight);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x070a14);
  scene.fog = new THREE.FogExp2(0x0b1020, 0.0065);

  // Environment map from a small scene of neon panels, so wet asphalt and steel reflect coloured light.
  const envScene = new THREE.Scene();
  envScene.background = new THREE.Color(0x05070d);
  const panel = (color: number, x: number, y: number, z: number, s: number) => {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(s, s * 0.4), new THREE.MeshBasicMaterial({ color, side: THREE.DoubleSide }));
    m.position.set(x, y, z);
    m.lookAt(0, 0, 0);
    envScene.add(m);
  };
  panel(0xff2bd6, 10, 2, 0, 6); panel(0x19e6ff, -10, 3, 4, 7); panel(0x7c4dff, 0, 4, -10, 6); panel(0xffd23f, 4, 1, 10, 3); panel(0x223355, 0, 12, 0, 18);
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(envScene, 0.04).texture;
  scene.environmentIntensity = 0.6;

  const hemi = new THREE.HemisphereLight(0x2a3a66, 0x0a0a12, 0.6);
  const moon = new THREE.DirectionalLight(0x9fb8ff, 1.1);
  moon.castShadow = true;
  moon.shadow.mapSize.set(2048, 2048);
  moon.shadow.camera.left = moon.shadow.camera.bottom = -45;
  moon.shadow.camera.right = moon.shadow.camera.top = 45;
  moon.shadow.camera.near = 1;
  moon.shadow.camera.far = 220;
  moon.shadow.bias = -0.0004;
  moon.shadow.normalBias = 0.03;
  scene.add(hemi, moon, moon.target);

  buildWorld(map, scene);
  const rain = new Rain();
  scene.add(rain.mesh);

  // Operatives: you are Alpha 2; the other eleven stand at their spawns (bots move in Milestone 2, or in autotest).
  const classes: ClassId[] = ['netrunner', 'enforcer', 'ghost'];
  const actors: { c: Character; squad: SquadId; avatar: Avatar; prev: THREE.Vector3; yaw: number }[] = [];
  for (const s of map.spawns) {
    s.points.forEach((p, i) => {
      const c = sim.addCharacter(p, classes[i]!);
      const avatar = new Avatar(s.squad);
      scene.add(avatar.root, avatar.grappleLine);
      actors.push({ c, squad: s.squad, avatar, prev: new THREE.Vector3(p.x, p.y, p.z), yaw: s.yaw });
    });
  }
  const me = actors[1]!;
  const input = new Input(canvas);
  input.yaw = me.yaw;
  document.getElementById('squad')!.textContent = me.squad.toUpperCase();
  document.getElementById('class')!.textContent = me.c.classId.toUpperCase();

  const camera = new THREE.PerspectiveCamera(72, innerWidth / innerHeight, 0.1, 1400);
  const composer = new EffectComposer(renderer);
  composer.addPass(new RenderPass(scene, camera));
  const bloom = new UnrealBloomPass(new THREE.Vector2(innerWidth, innerHeight), 0.85, 0.55, 0.82);
  composer.addPass(bloom);
  composer.addPass(new OutputPass());
  const scaler = new ResolutionScaler(renderer, composer);
  (window as unknown as { __scale?: () => number }).__scale = () => scaler.value;
  addEventListener('resize', () => {
    renderer.setSize(innerWidth, innerHeight);
    composer.setSize(innerWidth, innerHeight);
    camera.aspect = innerWidth / innerHeight;
    camera.updateProjectionMatrix();
  });

  const start = document.getElementById('start')!;
  document.getElementById('go')!.textContent = AUTOTEST ? 'Autotest running…' : 'Click to deploy';
  if (AUTOTEST) start.classList.add('hidden');
  start.addEventListener('click', () => { start.classList.add('hidden'); void canvas.requestPointerLock(); });
  document.addEventListener('pointerlockchange', () => { if (!input.locked && !AUTOTEST) start.classList.remove('hidden'); });

  const auto = AUTOTEST ? autotest(sim, me.c, map.spawns[0]!.yaw) : null;

  const hud = {
    speed: document.getElementById('speed')!,
    mode: document.getElementById('mode')!,
    alt: document.getElementById('alt')!,
    fps: document.getElementById('fps')!,
    ring: document.getElementById('grapple-ring') as unknown as SVGCircleElement,
    compass: document.getElementById('compass-strip')!,
  };
  const DIRS = ['N', '15', '30', 'NE', '60', '75', 'E', '105', '120', 'SE', '150', '165', 'S', '195', '210', 'SW', '240', '255', 'W', '285', '300', 'NW', '330', '345'];
  hud.compass.innerHTML = [...DIRS, ...DIRS, ...DIRS].map((d) => `<span class="${d.length < 3 ? 'c' : ''}">${d}</span>`).join('');

  const dt = 1 / TICK_RATE;
  let acc = 0;
  let last = performance.now();
  let fpsFrames = 0, fpsT = 0;
  let simTime = 0;
  let camDist = 3.4;
  const camPos = new THREE.Vector3();
  let fov = 72;

  window.__neon!.ready = true;

  const frame = (now: number) => {
    const real = Math.min(auto ? 4 : 0.1, (now - last) / 1000);
    last = now;
    acc += real;
    let steps = 0;
    // Normal play drops time after 5 ticks so a stall doesn't snowball; the autotest always catches up so its
    // timeline runs in real time even on a software renderer.
    const maxSteps = auto ? 240 : 5;
    while (acc >= dt && steps < maxSteps) {
      for (const a of actors) a.prev.set(a.c.pos.x, a.c.pos.y, a.c.pos.z);
      const inputs = new Map<number, InputState>();
      if (auto) auto.drive(simTime, inputs, actors.map((a) => a.c));
      else inputs.set(me.c.id, input.read());
      sim.step(dt, inputs);
      auto?.check(simTime);
      for (const a of actors) {
        const i = inputs.get(a.c.id);
        if (i && (Math.abs(i.forward) > 0 || Math.abs(i.right) > 0 || a === me)) a.yaw = i.yaw;
      }
      simTime += dt;
      acc -= dt;
      steps++;
    }
    if (steps === maxSteps) acc = 0;
    const alpha = acc / dt;

    for (const a of actors) {
      const p = new THREE.Vector3(a.c.pos.x, a.c.pos.y, a.c.pos.z);
      a.avatar.update(a.c, a.prev.clone().lerp(p, alpha), a.yaw, real);
    }

    // Third-person camera over the right shoulder, pulled in when a wall is behind the player.
    const view = auto ? auto.view(simTime) : { yaw: input.yaw, pitch: input.pitch };
    const p = me.prev.clone().lerp(new THREE.Vector3(me.c.pos.x, me.c.pos.y, me.c.pos.z), alpha);
    const sliding = me.c.mode === 'slide';
    const pivot = new THREE.Vector3(p.x, p.y - FEET_OFFSET + (sliding ? 1.1 : EYE_HEIGHT), p.z);
    const aim = aimDir(view.yaw, view.pitch);
    const right = new THREE.Vector3(Math.cos(view.yaw), 0, -Math.sin(view.yaw));
    const back = new THREE.Vector3(-aim.x, -aim.y, -aim.z);
    const shoulder = pivot.clone().addScaledVector(right, 0.65).add(new THREE.Vector3(0, 0.15, 0));
    const want = 3.4;
    const hit = sim.raycast(shoulder, back, want + 0.3, me.c);
    const target = hit === null ? want : Math.max(0.4, hit - 0.3);
    camDist += (target - camDist) * Math.min(1, real * (target < camDist ? 30 : 6));
    camPos.copy(shoulder).addScaledVector(back, camDist);
    camera.position.copy(camPos);
    camera.lookAt(shoulder.clone().add(new THREE.Vector3(aim.x, aim.y, aim.z).multiplyScalar(30)));
    const speed = lenXZ(me.c.vel);
    const wantFov = 72 + Math.min(12, Math.max(0, speed - 5) * 1.6);
    fov += (wantFov - fov) * Math.min(1, real * 6);
    camera.fov = fov;
    camera.updateProjectionMatrix();

    moon.position.set(p.x + 40, p.y + 90, p.z + 25);
    moon.target.position.set(p.x, p.y, p.z);
    rain.update(real, camera.position);

    composer.render();
    scaler.sample(real);

    // HUD.
    hud.speed.textContent = speed.toFixed(1);
    hud.mode.textContent = me.c.mode.toUpperCase();
    hud.alt.textContent = Math.max(0, me.c.pos.y - FEET_OFFSET).toFixed(0);
    const cd = me.c.grappleCooldown / MOVE.grappleCooldown;
    hud.ring.style.strokeDashoffset = String(94.25 * cd);
    hud.ring.style.stroke = me.c.mode === 'grapple' ? '#ff2bd6' : cd > 0 ? '#5a6b78' : '#19e6ff';
    const deg = ((-view.yaw * 180) / Math.PI % 360 + 360) % 360;
    hud.compass.style.transform = `translateX(${-(deg / 15) * 30 - 24 * 30 - 15}px)`;
    fpsFrames++;
    fpsT += real;
    if (fpsT >= 0.5) {
      hud.fps.textContent = `${Math.round(fpsFrames / fpsT)} FPS`;
      fpsFrames = 0;
      fpsT = 0;
    }
    auto?.frame(now);
    if (!auto?.finished) requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

/**
 * Scripted run for the automated verification: the player sprints, slides, jumps, mantles and grapples toward the
 * centre while the other eleven operatives move with random inputs. Every tick checks every operative for
 * wall-clipping and falls; frame times are recorded after a short warm-up.
 */
function autotest(sim: Sim, me: Character, startYaw: number) {
  const r = rng(77);
  const plans = new Map<number, { until: number; input: InputState }>();
  const seconds = Number(new URLSearchParams(location.search).get('seconds') ?? 14);
  const frames: number[] = [];
  let lastFrame = 0;
  let clips = 0, checks = 0, minFeet = Infinity, grappled = 0, slid = 0, maxAlt = 0;
  // Aim the grapple at the closest tower facade within reach, preferring the direction of the centre.
  let grappleAim: { yaw: number; pitch: number } | null = null;
  const aimAtTower = () => {
    if (grappleAim) return;
    const eye = { x: me.pos.x, y: me.pos.y - FEET_OFFSET + EYE_HEIGHT, z: me.pos.z };
    let best: { score: number; x: number; y: number; z: number } | null = null;
    for (const b of sim.map.buildings) {
      const x = Math.max(b.cx - b.hx, Math.min(eye.x, b.cx + b.hx));
      const z = Math.max(b.cz - b.hz, Math.min(eye.z, b.cz + b.hz));
      const y = Math.min(b.height - 2, eye.y + 6);
      const d = Math.hypot(x - eye.x, y - eye.y, z - eye.z);
      if (d < 6 || d > MOVE.grappleRange - 5) continue;
      const toward = (-(x - eye.x) * Math.sin(startYaw) - (z - eye.z) * Math.cos(startYaw)) / Math.max(1e-6, Math.hypot(x - eye.x, z - eye.z));
      const score = toward * 2 - d / MOVE.grappleRange;
      if (!best || score > best.score) best = { score, x, y, z };
    }
    if (!best) { grappleAim = { yaw: startYaw, pitch: 0 }; return; }
    const dx = best.x - eye.x, dy = best.y - eye.y, dz = best.z - eye.z;
    grappleAim = { yaw: Math.atan2(-dx, -dz), pitch: Math.atan2(dy, Math.hypot(dx, dz)) };
  };
  const script = (t: number): InputState => {
    const base = { ...idleInput(startYaw), pitch: 0 };
    if (t < 1) return base;
    if (t < 4) return { ...base, forward: 1, sprint: true };
    if (t < 4.7) return { ...base, forward: 1, sprint: true, slide: true };
    if (t < 4.8) return { ...base, forward: 1, sprint: true, jump: true };
    if (t < 7) return { ...base, forward: 1, sprint: true, jump: Math.floor(t * 3) % 2 === 0 };
    if (t < 7.1) { aimAtTower(); return { ...base, yaw: grappleAim!.yaw, pitch: grappleAim!.pitch, grapple: true }; }
    if (t < 10) return { ...base, yaw: grappleAim?.yaw ?? startYaw, forward: 1, pitch: grappleAim?.pitch ?? 0 };
    return { ...base, yaw: startYaw + Math.sin(t) * 1.2, forward: 1, sprint: true, jump: Math.floor(t * 2) % 3 === 0, slide: Math.floor(t * 2) % 5 === 0 };
  };
  const state = {
    finished: false,
    view: (t: number) => { const s = script(t); return { yaw: s.yaw, pitch: Math.min(0.15, s.pitch) - 0.12 }; },
    drive(t: number, inputs: Map<number, InputState>, all: Character[]) {
      for (const c of all) {
        if (c === me) { inputs.set(c.id, script(t)); continue; }
        let p = plans.get(c.id);
        if (!p || t > p.until) {
          p = { until: t + r.range(0.5, 2), input: { forward: r.pick([1, 1, 0, -1]), right: r.pick([0, 1, -1]), yaw: r.range(-Math.PI, Math.PI), pitch: r.range(-0.2, 1), sprint: r.chance(0.6), jump: r.chance(0.3), slide: r.chance(0.2), grapple: r.chance(0.25) } };
          plans.set(c.id, p);
        }
        const pulse = Math.floor(t * 4) % 2 === 0;
        inputs.set(c.id, { ...p.input, jump: p.input.jump && pulse, grapple: p.input.grapple && pulse });
      }
    },
    check(t: number) {
      for (const c of sim.characters) {
        checks++;
        if (sim.isClipping(c)) clips++;
        minFeet = Math.min(minFeet, c.pos.y - FEET_OFFSET);
      }
      if (me.mode === 'grapple') grappled++;
      if (me.mode === 'slide') slid++;
      maxAlt = Math.max(maxAlt, me.pos.y - FEET_OFFSET);
      if (t >= seconds && !state.finished) {
        state.finished = true;
        const warm = frames.slice(Math.min(30, Math.floor(frames.length / 4)));
        const sorted = [...warm].sort((a, b) => a - b);
        const mean = warm.reduce((a, b) => a + b, 0) / Math.max(1, warm.length);
        window.__neon!.stats = {
          seconds,
          frames: warm.length,
          fps: Math.round(1000 / mean),
          p95FrameMs: Math.round(sorted[Math.floor(sorted.length * 0.95)] ?? 0),
          checks,
          clips,
          respawns: sim.characters.reduce((a, c) => a + c.respawns, 0),
          minFeet: Number(minFeet.toFixed(3)),
          playerGrappleTicks: grappled,
          playerSlideTicks: slid,
          playerMaxAltitude: Number(maxAlt.toFixed(1)),
          renderScale: Number(((window as unknown as { __scale?: () => number }).__scale?.() ?? 1).toFixed(2)),
        };
        window.__neon!.done = true;
      }
    },
    frame(now: number) {
      if (lastFrame) frames.push(now - lastFrame);
      lastFrame = now;
    },
  };
  return state;
}

boot().catch((e: unknown) => {
  window.__neon!.error = String(e instanceof Error ? e.stack : e);
  document.getElementById('go')!.textContent = `Failed to start: ${String(e)}`;
  throw e;
});
