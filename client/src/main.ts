import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { GTAOPass } from 'three/examples/jsm/postprocessing/GTAOPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';

import {
  ABILITIES, aimDir, Bot, CLASSES, EVENT, EYE_HEIGHT, FEET_OFFSET, generateMap, idleInput, Interpolator, lenXZ, MOVE, muzzleOf, NavGraph, packInput, Predictor, rng, Sim, SIM_DT,
  isSuppressed, parseSkin, SQUADS, unpackEntities, WEAPONS, type Character, type ClassId, type CombatFx, type EntityState, type InputState, type MyCombat, type PackedInput, type Roster, type Snapshot,
  type SquadId, type Welcome, type WorldState,
} from '@neon/shared';

import { Avatar, SQUAD_COLORS } from './avatar';
import { loadOperative } from './operative';
import { RagdollWorld } from './ragdoll';
import { CombatEffects } from './combatfx';
import { CombatHud } from './combathud';
import { EventView } from './eventview';
import { Input } from './input';
import { TouchControls } from './touch';
import { connectOffline, connectOnline, serverUrl, withLag, type GameLink, type LinkHandlers } from './link';
import { applyResult, loadProfile, profileLoadout, profileSkin } from './profile';
import { Armoury } from './profileui';
import { SoundSystem } from './audio';
import { aoSettings, DamagePass } from './post';
import { Radar } from './radar';
import { Rain } from './rain';
import { buildWorld } from './world';

const params = new URLSearchParams(location.search);
const AUTOTEST = params.has('autotest');
const LOW = params.get('quality') === 'low';
/** `?render=0`: run the game without drawing frames (headless load-test clients); the last frame is drawn. */
const NO_RENDER = params.get('render') === '0';
const MAX_PIXEL_RATIO = LOW ? 0.75 : 1.5;
const LAG = Number(params.get('lag') ?? 0);
const JITTER = Number(params.get('jitter') ?? 0);

/**
 * Dynamic resolution: if frames take longer than the 60 FPS budget for a second, render fewer pixels (down to
 * half resolution); when there's headroom again, step back up. Keeps weaker laptops near 60 FPS without a menu.
 */
class ResolutionScaler {
  private t = 0;
  private frames = 0;
  private scale = 1;
  private slow = 0;
  constructor(private readonly renderer: THREE.WebGLRenderer, private readonly composer: EffectComposer, private readonly shed: () => void) {}
  sample(dt: number) {
    this.t += dt;
    this.frames++;
    if (this.t < 1) return;
    const ms = (this.t / this.frames) * 1000;
    const before = this.scale;
    if (ms > 18.5) this.scale = Math.max(LOW ? 0.4 : 0.5, this.scale - 0.1);
    this.slow = ms > 25 && this.scale === before ? this.slow + 1 : 0;
    if (this.slow >= 3) this.shed();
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
  interface Window { __neon?: { ready: boolean; done: boolean; stats?: Record<string, unknown>; trace?: unknown[]; error?: string; rigged?: boolean; ragdolls?: () => unknown } }
}
window.__neon = { ready: false, done: false };

/** localStorage that never throws (private windows, blocked storage). */
const prefs = {
  get(k: string) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k: string, v: string) { try { localStorage.setItem(k, v); } catch { /* not remembered */ } },
};
function loadBrightness() {
  const saved = Number(prefs.get('neon.brightness'));
  const b = { value: saved >= 0.6 && saved <= 2.2 ? saved : 1, set(v: number) { b.value = Math.round(Math.min(2.2, Math.max(0.6, v)) * 10) / 10; prefs.set('neon.brightness', String(b.value)); } };
  return b;
}
const status = (text: string) => { document.getElementById('go')!.textContent = text; };

/** Everything that arrives from the match, gathered before and after the world is built. */
class NetState {
  welcome: Welcome | null = null;
  roster: Roster | null = null;
  firstSnap: Snapshot | null = null;
  onSnap: ((s: Snapshot) => void) | null = null;
  pingMs = 0;
  pingSamples: number[] = [];
  serverStats: unknown = null;
  snaps = 0;
  firstSnapAt = 0;
  lastSnapAt = 0;
  readonly fingerprints: Record<number, string> = {};
  private ready: (() => void) | null = null;
  readonly started = new Promise<void>((r) => { this.ready = r; });

  handlers(): LinkHandlers {
    return {
      welcome: (w) => { this.welcome = w; },
      roster: (r) => { this.roster = r; },
      snap: (s) => {
        this.snaps++;
        const now = performance.now();
        if (!this.firstSnapAt) this.firstSnapAt = now;
        this.lastSnapAt = now;
        // A cheap fingerprint of what the server said at some ticks, so the multi-client test can check that every
        // client received the same world.
        if (s.t % 90 === 0) this.fingerprints[s.t] = fingerprint(s.e);
        if (this.onSnap) this.onSnap(s);
        else if (this.welcome && s.me && !this.firstSnap) { this.firstSnap = s; this.ready?.(); }
      },
      pong: (t) => {
        this.pingMs = performance.now() - t;
        this.pingSamples.push(this.pingMs);
      },
      stats: (s) => { this.serverStats = s; },
    };
  }
}

function fingerprint(e: number[]): string {
  let h = 2166136261;
  for (const x of e) { h ^= x & 0xffffffff; h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(16);
}

async function connect(net: NetState): Promise<GameLink> {
  const lag = LAG > 0 || JITTER > 0 ? withLag(LAG, JITTER) : null;
  const h = lag ? lag.handlers(net.handlers()) : net.handlers();
  const opts = {
    name: params.get('name') ?? undefined,
    squad: (SQUADS as string[]).includes(params.get('squad') ?? '') ? (params.get('squad') as SquadId) : undefined,
    classId: (params.get('class') ?? '') in CLASSES ? (params.get('class') as ClassId) : undefined,
    loadout: profileLoadout(),
    skin: parseSkin(profileSkin()),
  };
  let link: GameLink;
  if (params.has('offline')) link = await connectOffline(Number(params.get('seed') ?? 1337), opts, h);
  else {
    const url = serverUrl(params);
    status(`Connecting to ${url}…`);
    try {
      link = await connectOnline(url, opts, h);
    } catch (e) {
      console.warn(`[neon] ${String(e)}; playing offline against bots`);
      link = await connectOffline(Number(params.get('seed') ?? 1337), opts, h);
    }
  }
  return lag ? lag.link(link) : link;
}

interface Actor {
  charId: number; squad: SquadId; classId: ClassId; name: string; bot: boolean; avatar: Avatar; lastPos: THREE.Vector3 | null; speed: number; vel: THREE.Vector3;
  /** For sounds: distance walked since the last footstep, and last frame's movement mode and flags. */
  stride: number; prevMode: string; prevGrounded: boolean; prevFlags: number;
}

async function boot() {
  await RAPIER.init();
  // The rigged operative model loads while we connect; if it fails the game falls back to simple figures.
  const operativeP = loadOperative(`${import.meta.env.BASE_URL}models/operative.glb`).catch((e) => { console.warn(`[neon] operative model: ${String(e)}`); return null; });
  const net = new NetState();
  const link = await connect(net);
  status('Joining match…');
  await net.started;
  const welcome = net.welcome!;
  const first = net.firstSnap!;

  // The world comes from the seed: the server and every client build exactly the same city.
  const map = generateMap(welcome.seed);
  const sim = new Sim(RAPIER, map);
  const me = sim.addCharacter(first.me!.pos, welcome.classId, welcome.charId);
  sim.setState(me, first.me!);
  const predictor = new Predictor(sim, me);
  const interp = new Interpolator();
  interp.push(first.t, unpackEntities(first.e));

  // Renderer: physically based lighting, ACES filmic tone mapping (applied by the OutputPass), soft shadows.
  const canvas = document.getElementById('game') as HTMLCanvasElement;
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(devicePixelRatio, MAX_PIXEL_RATIO));
  renderer.setSize(innerWidth, innerHeight);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  const brightness = loadBrightness();
  const BASE_EXPOSURE = 1.55;
  renderer.toneMappingExposure = BASE_EXPOSURE * brightness.value;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.shadowMap.enabled = !LOW;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;

  const scene = new THREE.Scene();
  // Night, but a readable one: a blue-grey sky glow and lighter haze rather than black, so roofs, ledges and
  // other operatives stand out from the background.
  scene.background = new THREE.Color(0x111a30);
  scene.fog = new THREE.FogExp2(0x1a2540, 0.0048);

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
  scene.environmentIntensity = 1.0;

  const hemi = new THREE.HemisphereLight(0x6f86c4, 0x2a2438, 1.7);
  const ambient = new THREE.AmbientLight(0x3c4a70, 0.6);
  const moon = new THREE.DirectionalLight(0xb4c8ff, 2.2);
  moon.castShadow = !LOW;
  moon.shadow.mapSize.set(2048, 2048);
  moon.shadow.camera.left = moon.shadow.camera.bottom = -45;
  moon.shadow.camera.right = moon.shadow.camera.top = 45;
  moon.shadow.camera.near = 1;
  moon.shadow.camera.far = 220;
  moon.shadow.bias = -0.0004;
  moon.shadow.normalBias = 0.03;
  scene.add(hemi, ambient, moon, moon.target);

  buildWorld(map, scene);
  const operative = await operativeP;
  window.__neon!.rigged = !!operative;
  const ragdolls = LOW ? null : new RagdollWorld(RAPIER, map);
  window.__neon!.ragdolls = () => ragdolls?.probe() ?? null;
  const rain = new Rain();
  if (!LOW) scene.add(rain.mesh);

  // One avatar per operative in the roster; rebuilt when the roster changes (joins, leaves, bot takeovers).
  const actors = new Map<number, Actor>();
  const syncRoster = (r: Roster) => {
    const ids = new Set<number>();
    for (const s of r.slots) {
      if (s.charId === null) continue;
      ids.add(s.charId);
      const a = actors.get(s.charId);
      if (a) { a.name = s.name; a.bot = s.bot; continue; }
      const mine = s.charId === welcome.charId;
      const avatar = new Avatar(s.squad, operative, ragdolls, s.skin ?? 'standard', mine);
      scene.add(avatar.root, avatar.grappleLine);
      actors.set(s.charId, { charId: s.charId, squad: s.squad, classId: s.classId, name: s.name, bot: s.bot, avatar, lastPos: null, speed: 0, vel: new THREE.Vector3(), stride: 0, prevMode: 'ground', prevGrounded: true, prevFlags: 0 });
    }
    for (const [id, a] of actors) if (!ids.has(id)) { a.avatar.dispose(scene); actors.delete(id); }
    renderRoster(r);
    chud.roster(r);
  };
  const effects = new CombatEffects(scene);
  const eventView = new EventView(scene);
  const chud = new CombatHud(welcome.classId, welcome.squad);
  const eventPanel = document.getElementById('event')!;
  const colorOf = (charId: number) => { const a = actors.get(charId); return a ? SQUAD_COLORS[a.squad] : undefined; };
  let rosterSeen: Roster | null = null;

  const input = new Input(canvas);
  input.yaw = map.spawns.find((s) => s.squad === welcome.squad)!.yaw;
  document.getElementById('squad')!.textContent = welcome.squad.toUpperCase();
  document.getElementById('class')!.textContent = welcome.classId.toUpperCase();
  document.getElementById('net-mode')!.textContent = link.mode === 'online' ? 'ONLINE' : 'OFFLINE · LOCAL BOTS';

  const camera = new THREE.PerspectiveCamera(72, innerWidth / innerHeight, 0.1, 1400);
  const composer = new EffectComposer(renderer);
  composer.addPass(new RenderPass(scene, camera));
  // Soft contact shadows where walls, crates and operatives meet the ground (ground-truth ambient occlusion).
  let ao: GTAOPass | null = null;
  if (!LOW && params.get('ao') !== '0') {
    const s = aoSettings();
    ao = new GTAOPass(scene, camera, innerWidth, innerHeight);
    ao.updateGtaoMaterial(s.gtao);
    ao.updatePdMaterial(s.denoise);
    ao.blendIntensity = 0.85;
    composer.addPass(ao);
  }
  if (!LOW) composer.addPass(new UnrealBloomPass(new THREE.Vector2(innerWidth, innerHeight), 0.85, 0.55, 0.82));
  const damagePass = new DamagePass();
  composer.addPass(damagePass);
  composer.addPass(new OutputPass());
  // When even the lowest render scale can't hold the frame rate, the ambient occlusion goes first.
  const scaler = new ResolutionScaler(renderer, composer, () => { if (ao?.enabled) { ao.enabled = false; console.info('[neon] ambient occlusion off to hold the frame rate'); } });
  addEventListener('resize', () => {
    renderer.setSize(innerWidth, innerHeight);
    composer.setSize(innerWidth, innerHeight);
    camera.aspect = innerWidth / innerHeight;
    camera.updateProjectionMatrix();
  });

  const start = document.getElementById('start')!;
  status(AUTOTEST ? 'Autotest running…' : 'Click to deploy');
  if (AUTOTEST) start.classList.add('hidden');
  // Control scheme: on-screen touch controls on phones and tablets (or when chosen), keyboard and mouse otherwise.
  const touch = new TouchControls(document.body);
  const forced = params.get('touch');
  let touchOn = forced === '1' ? true : forced === '0' ? false : prefs.get('neon.touch') !== null ? prefs.get('neon.touch') === '1' : matchMedia('(pointer: coarse)').matches;
  const ctlKeys = document.getElementById('ctl-keys')!;
  const ctlTouch = document.getElementById('ctl-touch')!;
  const setTouch = (on: boolean) => {
    touchOn = on && !AUTOTEST;
    input.touch = touchOn ? touch : null;
    touch.visible = touchOn && start.classList.contains('hidden');
    document.body.classList.toggle('touch', touchOn);
    ctlKeys.classList.toggle('on', !touchOn);
    ctlTouch.classList.toggle('on', touchOn);
    status(AUTOTEST ? 'Autotest running…' : touchOn ? 'Tap to deploy' : 'Click to deploy');
  };
  for (const [b, on] of [[ctlKeys, false], [ctlTouch, true]] as const) {
    b.addEventListener('click', (e) => { e.stopPropagation(); prefs.set('neon.touch', on ? '1' : '0'); setTouch(on); });
  }
  setTouch(touchOn);
  const showMenu = () => { start.classList.remove('hidden'); touch.visible = false; };
  // The armoury (progression, loadout, save codes) opens over the start card.
  const armoury = new Armoury(document.body);
  const creditsEl = document.getElementById('credits')!;
  const refreshCredits = () => { creditsEl.textContent = String(loadProfile().credits); };
  refreshCredits();
  armoury.onClose = refreshCredits;
  armoury.onDirty = (d) => { document.getElementById('arm-dirty')!.classList.toggle('hidden', !d); refreshCredits(); };
  document.getElementById('armoury-btn')!.addEventListener('click', (e) => { e.stopPropagation(); armoury.open(); });
  document.getElementById('arm-apply')!.addEventListener('click', (e) => { e.stopPropagation(); location.reload(); });
  let credited = false;
  touch.onMenu = showMenu;
  start.addEventListener('click', () => {
    start.classList.add('hidden');
    sound.start();
    if (touchOn) {
      touch.visible = true;
      // Phones: go full screen in landscape where the browser allows it.
      void document.documentElement.requestFullscreen?.().then(() => (screen.orientation as ScreenOrientation & { lock?: (o: string) => Promise<void> }).lock?.('landscape')).catch(() => undefined);
    } else void canvas.requestPointerLock();
  });
  document.addEventListener('pointerlockchange', () => { if (!input.locked && !AUTOTEST && !touchOn) showMenu(); });

  // Brightness (slider on the start card, [ and ] in game) and the key legend (H), both remembered.
  const slider = document.getElementById('brightness') as HTMLInputElement;
  const sliderVal = document.getElementById('brightness-val')!;
  const toast = document.getElementById('toast')!;
  let toastTimer = 0;
  const showToast = (text: string) => {
    toast.textContent = text;
    toast.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => toast.classList.add('hidden'), 1400);
  };
  const setBrightness = (v: number, announce: boolean) => {
    brightness.set(v);
    renderer.toneMappingExposure = BASE_EXPOSURE * brightness.value;
    slider.value = String(brightness.value);
    sliderVal.textContent = `${Math.round(brightness.value * 100)}%`;
    if (announce) showToast(`BRIGHTNESS ${Math.round(brightness.value * 100)}%`);
  };
  setBrightness(brightness.value, false);
  slider.addEventListener('input', () => setBrightness(Number(slider.value), false));
  slider.addEventListener('click', (e) => e.stopPropagation()); // don't deploy when dragging the slider
  const keysPanel = document.getElementById('keys')!;
  const keysHidden = prefs.get('neon.keysHidden') === '1';
  keysPanel.classList.toggle('hidden', keysHidden || AUTOTEST);
  const sound = new SoundSystem();
  const radar = new Radar(document.getElementById('radar') as HTMLCanvasElement);
  let combatT = 99;
  sound.setMuted(prefs.get('neon.mute') === '1');
  addEventListener('keydown', (e) => {
    if (e.repeat) return;
    if (e.code === 'KeyM') { sound.setMuted(!sound.isMuted); prefs.set('neon.mute', sound.isMuted ? '1' : '0'); chud.toast(sound.isMuted ? 'SOUND OFF · M' : 'SOUND ON · M'); }
    if (e.code === 'BracketRight' || e.code === 'Equal') setBrightness(brightness.value + 0.1, true);
    else if (e.code === 'BracketLeft' || e.code === 'Minus') setBrightness(brightness.value - 0.1, true);
    else if (e.code === 'KeyH') {
      const hide = !keysPanel.classList.contains('hidden');
      keysPanel.classList.toggle('hidden', hide);
      prefs.set('neon.keysHidden', hide ? '1' : '0');
    }
  });
  const prompts = document.getElementById('prompts')!;
  const crosshair = document.querySelector('.crosshair')!;
  let promptKey = '';

  const auto = AUTOTEST ? autotest(sim, me, map.spawns.find((s) => s.squad === welcome.squad)!.yaw, welcome.seed) : null;

  const hud = {
    speed: document.getElementById('speed')!,
    mode: document.getElementById('mode')!,
    alt: document.getElementById('alt')!,
    fps: document.getElementById('fps')!,
    ping: document.getElementById('ping')!,
    phase: document.getElementById('phase')!,
    ring: document.getElementById('grapple-ring') as unknown as SVGCircleElement,
    compass: document.getElementById('compass-strip')!,
  };
  const DIRS = ['N', '15', '30', 'NE', '60', '75', 'E', '105', '120', 'SE', '150', '165', 'S', '195', '210', 'SW', '240', '255', 'W', '285', '300', 'NW', '330', '345'];
  hud.compass.innerHTML = [...DIRS, ...DIRS, ...DIRS].map((d) => `<span class="${d.length < 3 ? 'c' : ''}">${d}</span>`).join('');

  // Snapshots: remote operatives go to the interpolation buffer; our own state reconciles the prediction.
  let latestMe: { a: number; me: NonNullable<Snapshot['me']> } | null = null;
  let myCombat: MyCombat | null = first.c ?? null;
  let world: WorldState | null = first.w ?? null;
  let pendingFx: CombatFx[] = [];
  net.onSnap = (s) => {
    interp.push(s.t, unpackEntities(s.e));
    myCombat = s.c ?? null;
    world = s.w ?? null;
    if (s.fx?.length) pendingFx.push(...s.fx);
    // Reconcile once per frame against the newest state: when a slow frame lets several snapshots queue up,
    // replaying the pending inputs for each of them would only make the next frame slower.
    if (s.me && (!latestMe || s.a >= latestMe.a)) latestMe = { a: s.a, me: s.me };
  };

  let acc = 0;
  let last = performance.now();
  let fpsFrames = 0, fpsT = 0;
  let simTime = 0;
  let camDist = 3.4;
  const camPos = new THREE.Vector3();
  let fov = 72;
  let pingT = 0;
  let maxUnacked = 0;
  const prevMe = new THREE.Vector3(me.pos.x, me.pos.y, me.pos.z);
  let batch: PackedInput[] = [];
  let batchSeq = 0;
  let localFireCd = 0;

  /**
   * Our own shots are drawn the moment we fire (the server's copy of them arrives a round trip later and is
   * skipped): a tracer from the shoulder to whatever the crosshair ray meets first, plus the recoil kick, which
   * really moves the aim, so holding the trigger climbs unless you pull down against it.
   */
  const localShot = (i: InputState, remote: Map<number, EntityState>) => {
    const c = myCombat!;
    const wid = c.weapons[c.slot];
    const def = WEAPONS[wid];
    localFireCd = 60 / def.rpm;
    if (def.kind === 'projectile' || def.charge) return;
    const from = muzzleOf(me, i.yaw);
    const d = aimDir(i.yaw, i.pitch);
    let best = sim.raycast(from, d, def.range, me) ?? def.range;
    let hit = best < def.range ? 'world' : 'none';
    for (const e of remote.values()) {
      if (e.id === me.id || !(e.flags & 1)) continue;
      const c2 = { x: e.pos.x - from.x, y: e.pos.y - FEET_OFFSET + 1.0 - from.y, z: e.pos.z - from.z };
      const t = c2.x * d.x + c2.y * d.y + c2.z * d.z;
      if (t <= 0 || t >= best) continue;
      const miss = Math.hypot(c2.x - d.x * t, c2.y - d.y * t, c2.z - d.z * t);
      if (miss < 0.45) { best = t; hit = 'body'; }
    }
    effects.shot(from, { x: from.x + d.x * best, y: from.y + d.y * best, z: from.z + d.z * best }, wid, hit, wid === 'rail' ? undefined : 0xfff1b0);
    const mine = actors.get(me.id)?.avatar;
    if (mine) { mine.fire(wid); effects.casing(mine, wid); }
    sound.shot(wid, from, i.weapon === 0 && isSuppressed(profileLoadout()), enclosed(from));
    if (!auto) {
      input.pitch = Math.min(1.3, input.pitch + def.recoil.pitch * (0.8 + Math.random() * 0.4));
      input.yaw += (Math.random() * 2 - 1) * def.recoil.yaw;
    }
  };
  let lastRemote = new Map<number, EntityState>();
  /** How boxed-in a point is (a roof overhead), for the echo on gunshots. */
  const enclosed = (at: { x: number; y: number; z: number }) => (sim.raycast(at, { x: 0, y: 1, z: 0 }, 8, me) !== null ? 1 : 0.25);
  /** Movement sounds for one operative: footsteps, landings, the grapple, abilities switching on. */
  const actorSounds = (a: Actor, feetAt: THREE.Vector3, mode: string, grounded: boolean, flags: number, anchor: { x: number; y: number; z: number } | null, speed: number, dt: number) => {
    const alive = (flags & 1) !== 0;
    if (alive && grounded && mode === 'ground' && speed > 1.2) {
      a.stride += speed * dt;
      const stepLen = speed > 6 ? 1.15 : 0.85;
      if (a.stride >= stepLen) { a.stride -= stepLen; sound.footstep(feetAt, speed > 6 ? 1 : 0.4); }
    } else a.stride = 0.6;
    if (alive && grounded && !a.prevGrounded && mode !== 'slide') sound.land(feetAt);
    if (alive && mode === 'slide' && a.prevMode !== 'slide') sound.land(feetAt);
    if (alive && mode === 'grapple' && a.prevMode !== 'grapple' && anchor) sound.grapple(feetAt.clone().setY(feetAt.y + 1.4), anchor);
    if (alive && (flags & 2) && !(a.prevFlags & 2)) sound.ability(feetAt, 'shield');
    if (alive && (flags & 4) && !(a.prevFlags & 4)) sound.ability(feetAt, 'cloak');
    a.prevMode = mode;
    a.prevGrounded = grounded;
    a.prevFlags = flags;
  };

  window.__neon!.ready = true;

  const frame = (now: number) => {
    const real = Math.min(auto ? 4 : 0.1, (now - last) / 1000);
    last = now;
    acc += real;
    let steps = 0;
    // Normal play drops time after 5 steps so a stall doesn't snowball; the autotest catches up to 0.5 s a frame
    // (as much as the server accepts at once) so its timeline keeps close to real time on a software renderer.
    if (latestMe) { predictor.reconcile(latestMe.a, latestMe.me); latestMe = null; }
    const maxSteps = auto ? 30 : 5;
    input.viewTick = interp.renderTick;
    while (acc >= SIM_DT && steps < maxSteps) {
      prevMe.set(me.pos.x, me.pos.y, me.pos.z);
      const raw = auto ? { ...auto.input(simTime), viewTick: interp.renderTick } : input.read();
      // Eliminated: the body stays put (the server ignores movement too, so prediction agrees with it).
      const dead = !!myCombat && !myCombat.alive;
      const i: InputState = dead ? { ...idleInput(raw.yaw), pitch: raw.pitch, viewTick: raw.viewTick } : raw;
      localFireCd = Math.max(0, localFireCd - SIM_DT);
      const c = myCombat;
      if (!dead && c && i.fire && localFireCd === 0 && c.reload === 0 && c.ammo[c.slot] > 0 && i.weapon === c.slot && world && net.roster?.phase === 'live') localShot(i, lastRemote);
      const seq = predictor.step(i);
      if (batch.length === 0) batchSeq = seq;
      batch.push(packInput(i));
      auto?.check(simTime);
      simTime += SIM_DT;
      acc -= SIM_DT;
      steps++;
    }
    if (steps === maxSteps) acc = 0;
    if (batch.length > 0) {
      link.send({ s: batchSeq, i: batch });
      batch = [];
    }
    maxUnacked = Math.max(maxUnacked, predictor.unacked);
    pingT += real;
    if (pingT > 1) {
      pingT = 0;
      link.ping(performance.now());
      if (auto) (window.__neon!.trace ??= []).push([Math.round(simTime), predictor.unacked, predictor.lastAck, Math.round(net.pingMs), fpsFrames, auto.debug()]);
    }
    if (net.roster && net.roster !== rosterSeen) { rosterSeen = net.roster; syncRoster(net.roster); }
    predictor.decay(real);
    const alpha = acc / SIM_DT;

    // Draw: us at the predicted position (plus any correction being blended out), everyone else interpolated.
    const remote = interp.sample(real);
    lastRemote = remote;
    const p = prevMe.clone().lerp(new THREE.Vector3(me.pos.x, me.pos.y, me.pos.z), alpha).add(new THREE.Vector3(predictor.offset.x, predictor.offset.y, predictor.offset.z));
    const view = auto ? auto.view() : { yaw: input.yaw, pitch: input.pitch };
    for (const a of actors.values()) {
      if (a.charId === me.id) {
        const mine = remote.get(me.id);
        if (mine) a.avatar.status(mine.flags, real, true, true);
        const c = myCombat;
        a.avatar.update({ speed: lenXZ(me.vel), mode: me.mode, grounded: me.grounded, anchor: me.grappleAnchor, pitch: view.pitch, vel: me.vel,
          weapon: c ? c.weapons[c.slot] : mine?.weapon, thumperOut: mine?.thumperOut }, p, view.yaw, real);
        if (c) a.avatar.setAmmo(`${c.ammo[c.slot]}`, c.ammo[c.slot] <= Math.ceil(WEAPONS[c.weapons[c.slot]].mag * 0.25));
        actorSounds(a, new THREE.Vector3(p.x, p.y - FEET_OFFSET, p.z), me.mode, me.grounded, mine?.flags ?? 1, me.grappleAnchor, lenXZ(me.vel), real);
        continue;
      }
      const e: EntityState | undefined = remote.get(a.charId);
      a.avatar.root.visible = !!e;
      if (!e) continue;
      a.avatar.status(e.flags, real, a.squad === welcome.squad, false, e.hp, CLASSES[a.classId].hp);
      const pos = new THREE.Vector3(e.pos.x, e.pos.y, e.pos.z);
      if (a.lastPos && real > 0) {
        a.vel.lerp(pos.clone().sub(a.lastPos).divideScalar(real), Math.min(1, real * 10));
        a.speed = Math.hypot(a.vel.x, a.vel.z);
      }
      a.lastPos = pos;
      a.avatar.update({ speed: a.speed, mode: e.mode, grounded: e.grounded, anchor: e.anchor, pitch: e.pitch, weapon: e.weapon, thumperOut: e.thumperOut, vel: a.vel }, pos, e.yaw, real);
      actorSounds(a, new THREE.Vector3(pos.x, pos.y - FEET_OFFSET, pos.z), e.mode, e.grounded, e.flags, e.anchor, a.speed, real);
    }
    auto?.remote(remote.size - (remote.has(me.id) ? 1 : 0), interp, net.roster);

    // Third-person camera over the right shoulder, pulled in when a wall is behind the player.
    const sliding = me.mode === 'slide';
    const pivot = new THREE.Vector3(p.x, p.y - FEET_OFFSET + (sliding ? 1.1 : EYE_HEIGHT), p.z);
    const aim = aimDir(view.yaw, view.pitch);
    const right = new THREE.Vector3(Math.cos(view.yaw), 0, -Math.sin(view.yaw));
    const back = new THREE.Vector3(-aim.x, -aim.y, -aim.z);
    const shoulder = pivot.clone().addScaledVector(right, 0.65).add(new THREE.Vector3(0, 0.15, 0));
    const want = 3.4;
    const hit = sim.raycast(shoulder, back, want + 0.3, me);
    const target = hit === null ? want : Math.max(0.4, hit - 0.3);
    camDist += (target - camDist) * Math.min(1, real * (target < camDist ? 30 : 6));
    camPos.copy(shoulder).addScaledVector(back, camDist);
    camera.position.copy(camPos);
    camera.lookAt(shoulder.clone().add(new THREE.Vector3(aim.x, aim.y, aim.z).multiplyScalar(30)));
    const speed = lenXZ(me.vel);
    const wantFov = 72 + Math.min(12, Math.max(0, speed - 5) * 1.6);
    fov += (wantFov - fov) * Math.min(1, real * 6);
    camera.fov = fov;
    camera.updateProjectionMatrix();

    moon.position.set(p.x + 40, p.y + 90, p.z + 25);
    moon.target.position.set(p.x, p.y, p.z);
    if (!LOW) rain.update(real, camera.position);

    // Combat effects and the event, then the frame.
    ragdolls?.step(real);
    sound.listen(camera);
    if (pendingFx.length) {
      for (const f of pendingFx) {
        if (f.k === 'hurt' && f.victim === me.id) { damagePass.hurt(f.amount); sound.ui('hurt'); }
        else if (f.k === 'hurt' && f.by === me.id) sound.ui('hit');
        if (f.k === 'kill' && f.by === me.id && f.victim !== me.id) sound.ui('kill');
        if ((f.k === 'hurt' || f.k === 'kill') && (f.victim === me.id || f.by === me.id)) combatT = 0;
        if (f.k === 'shot') {
          if (f.by === me.id) combatT = 0;
          if (f.by !== me.id) sound.shot(f.w, f.from, !!f.sup, enclosed(f.from));
          if (f.by > 0 && !f.sup) radar.ping(f.by, f.from);
          if (f.hit !== 'none') sound.impact(f.to, f.hit === 'body' || f.hit === 'head');
        } else if (f.k === 'boom') sound.explosion(f.at);
        else if (f.k === 'pulse') sound.pulse(f.at);
        if (f.k === 'shot' && f.by !== me.id) {
          const av = actors.get(f.by)?.avatar;
          if (av) { av.fire(f.w); if (f.w !== 'thumper' && f.w !== 'rail') effects.casing(av, f.w); }
        } else if (f.k === 'hurt') actors.get(f.victim)?.avatar.hurt(f.from, f.amount);
        else if (f.k === 'pulse') actors.get(f.by)?.avatar.cast();
      }
      effects.apply(pendingFx, me.id, colorOf);
      chud.fx(pendingFx, me.id, { x: me.pos.x, z: me.pos.z, yaw: view.yaw });
      pendingFx = [];
    }
    effects.update(real);
    damagePass.update(real, !!myCombat?.glitched);
    combatT += real;
    document.body.classList.toggle('combat', combatT < 4);
    radar.draw(real, { x: p.x, z: p.z, yaw: view.yaw, squad: welcome.squad, id: me.id }, remote, (id) => actors.get(id)?.squad, world);
    eventView.update(world, real, welcome.squad);
    eventPanel.classList.toggle('hidden', !world);
    chud.update(real, myCombat, world, camera);
    crosshair.classList.toggle('hidden', !!myCombat && !myCombat.alive);
    // Match over: pay out credits once and add the match to the career record.
    if (world && world.results > 0 && myCombat && !credited) {
      credited = true;
      const top = (Object.keys(world.scores) as SquadId[]).sort((a, b) => world!.scores[b] - world!.scores[a])[0];
      const won = world.winner ? world.winner === welcome.squad : top === welcome.squad;
      const earned = applyResult(loadProfile(), { won, extracted: world.winner === welcome.squad, kills: myCombat.kills, deaths: myCombat.deaths, shots: myCombat.shots, hits: myCombat.hits, score: world.scores[welcome.squad] });
      chud.earned(earned);
      refreshCredits();
    } else if (world && world.results === 0) credited = false;

    if (!NO_RENDER || auto?.finished) composer.render();
    scaler.sample(real);

    // Context prompts under the crosshair, like a console shooter: only what can be done right now.
    const cues: [string, string][] = [];
    let canHook = false, canMantle = false, canSlide = false;
    if (me.mode === 'grapple') cues.push(['E', 'Let go'], ['Space', 'Jump off']);
    else {
      const eye = { x: me.pos.x, y: me.pos.y - FEET_OFFSET + EYE_HEIGHT, z: me.pos.z };
      const hit = me.grappleCooldown === 0 ? sim.raycast(eye, aim, MOVE.grappleRange * CLASSES[me.classId].grappleRange, me) : null;
      canHook = hit !== null && hit > 2;
      crosshair.classList.toggle('lock', canHook);
      if (canHook) cues.push(['E', 'Grapple']);
      const fwd = { x: -Math.sin(view.yaw), y: 0, z: -Math.cos(view.yaw) };
      canMantle = sim.findLedge(me, fwd) !== null;
      canSlide = !canMantle && me.grounded && me.mode === 'ground' && speed >= MOVE.slideMinSpeed && me.slideCooldown === 0;
      if (canMantle) cues.push(['Space', 'Mantle']);
      else if (canSlide) cues.push(['C', 'Slide']);
    }
    // The vault and the core.
    let canInteract = false, canOverclock = false;
    const alive = !myCombat || myCombat.alive;
    if (world && alive) {
      const f = { x: me.pos.x, y: me.pos.y - FEET_OFFSET, z: me.pos.z };
      const near = (q: { x: number; y: number; z: number }, r: number) => Math.hypot(q.x - f.x, q.y - f.y, q.z - f.z) <= r;
      if (world.stage === 'locked' && near(world.vault, EVENT.vaultRadius)) { cues.unshift(['F', world.contested ? 'Contested: clear the vault' : 'Hold to decrypt']); canInteract = true; }
      if (world.stage === 'open' && near(world.vault, EVENT.vaultRadius)) {
        cues.unshift(['F', 'Take the Data Core']);
        canInteract = true;
        if (world.openSquad === welcome.squad && !world.overclocked) { cues.unshift(['G', 'Overclock Surge: +45 s, double payout']); canOverclock = true; }
      }
      if (world.stage === 'dropped' && near(world.core, EVENT.pickupRadius)) { cues.unshift(['F', 'Pick up the Data Core']); canInteract = true; }
    }
    const c = myCombat;
    const needReload = !!c && c.alive && c.reload === 0 && c.ammo[c.slot] === 0 && c.reserve[c.slot] > 0;
    if (needReload) cues.unshift(['R', 'Reload']);
    if (c?.carrier) cues.push(['', 'Carrying the core: no grapple, position pinged every 8 s']);
    if (me.mode === 'grapple') crosshair.classList.remove('lock');
    if (!alive) cues.length = 0;
    const key = cues.map((w) => w.join(':')).join('|');
    if (key !== promptKey) {
      promptKey = key;
      // On touch screens the matching button lights up, so the prompt is just the action.
      const touchKey: Record<string, string> = { E: 'Hook', Space: 'Jump', C: 'Slide', F: 'Use', G: 'Surge', R: 'Reload' };
      prompts.innerHTML = cues.map(([k, label]) => `<div class="p">${k ? `<kbd>${touchOn ? touchKey[k] ?? k : k}</kbd>` : ''}${label.toUpperCase()}</div>`).join('');
    }
    if (touchOn) {
      touch.show({
        grappleCooldown: me.grappleCooldown / MOVE.grappleCooldown, canHook, canSlide, canMantle, grappling: me.mode === 'grapple',
        abilityCooldown: c ? (c.ability > 0 ? 0 : c.cooldown / ABILITIES[welcome.classId].cooldown) : 0, abilityReady: !!c && c.alive && c.cooldown === 0 && c.ability === 0,
        canInteract, needReload, canOverclock,
      });
    }

    // HUD.
    hud.speed.textContent = speed.toFixed(1);
    hud.mode.textContent = me.mode.toUpperCase();
    hud.alt.textContent = Math.max(0, me.pos.y - FEET_OFFSET).toFixed(0);
    const cd = me.grappleCooldown / MOVE.grappleCooldown;
    hud.ring.style.strokeDashoffset = String(94.25 * cd);
    hud.ring.style.stroke = me.mode === 'grapple' ? '#ff2bd6' : cd > 0 ? '#5a6b78' : '#19e6ff';
    const deg = ((-view.yaw * 180) / Math.PI % 360 + 360) % 360;
    hud.compass.style.transform = `translateX(${-(deg / 15) * 30 - 24 * 30 - 15}px)`;
    const r = net.roster;
    hud.phase.textContent = !r ? '' : r.phase === 'staging' ? `DEPLOYING IN ${Math.ceil(r.stagingLeft)}` : '';
    hud.phase.classList.toggle('hidden', !r || r.phase !== 'staging');
    fpsFrames++;
    fpsT += real;
    if (fpsT >= 0.5) {
      hud.fps.textContent = `${Math.round(fpsFrames / fpsT)} FPS`;
      hud.ping.textContent = link.mode === 'online' ? `${Math.round(net.pingMs)} ms` : 'local';
      fpsFrames = 0;
      fpsT = 0;
    }
    auto?.frame(now);
    if (auto?.finished && !auto.reported) {
      auto.reported = true;
      void auto.report({ predictor, interp, net, link, maxUnacked, scaler });
    }
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

/** Squad list: your squad first, humans and [AI] operatives marked. */
function renderRoster(r: Roster) {
  const el = document.getElementById('roster')!;
  const rows = SQUADS.map((sq) => {
    const members = r.slots.filter((s) => s.squad === sq && s.charId !== null);
    const names = members.map((s) => `<span class="${s.bot ? 'bot' : 'human'}">${escapeHtml(s.name)}</span>`).join('');
    return `<div class="sq sq-${sq}"><b>${sq.toUpperCase()}</b>${names || '<span class="bot">—</span>'}</div>`;
  });
  el.innerHTML = rows.join('');
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * Scripted run for the automated verification. The player sprints, slides, jumps and grapples, then the shared bot
 * AI drives our own operative across the roofs to the centre, so prediction and reconciliation are exercised on
 * every kind of move, against the live server. Every step checks for wall-clipping and falls.
 */
function autotest(sim: Sim, me: Character, startYaw: number, seed: number) {
  const seconds = Number(new URLSearchParams(location.search).get('seconds') ?? 14);
  const nav = new NavGraph(sim.map);
  const centre = sim.map.buildings.findIndex((b) => b.col === 4 && b.row === 4);
  let bot: Bot | null = null;
  const frames: number[] = [];
  let lastFrame = 0;
  let clips = 0, checks = 0, minFeet = Infinity, grappled = 0, slid = 0, maxAlt = 0;
  let remoteMin = Infinity, remoteMax = 0, liveTick = -1;
  const roofs = new Set<number>();
  let current: InputState = idleInput(startYaw);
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
  // Run along a clear lane: a spawn point can have roof dressing a few metres straight ahead.
  let runYaw: number | null = null;
  let slideDone = false;
  let blockedFor = 0;
  const pickLane = (from = startYaw) => {
    for (const off of [0, 0.25, -0.25, 0.5, -0.5, 0.75, -0.75, 1, -1, 1.3, -1.3, 1.8, -1.8, 2.4, -2.4, Math.PI]) {
      const yaw = from + off;
      const dir = { x: -Math.sin(yaw), y: 0, z: -Math.cos(yaw) };
      const clear = [0.3, 1.0].every((h) => sim.raycast({ x: me.pos.x, y: me.pos.y - FEET_OFFSET + h, z: me.pos.z }, dir, 16, me) === null);
      if (clear) return yaw;
    }
    return from;
  };
  const script = (t: number): InputState => {
    runYaw ??= pickLane();
    const base = { ...idleInput(runYaw), pitch: 0 };
    if (t < 1) return base;
    // Sprint; from 2.5 s tap slide (it is edge-triggered and needs speed on the ground) until one has happened;
    // after the slide, hop. If something blocks the lane, take another one.
    if (me.mode === 'slide') slideDone = true;
    if (lenXZ(me.vel) < 1 && me.grounded) blockedFor += SIM_DT; else blockedFor = 0;
    if (t > 1.5 && blockedFor > 0.4) { runYaw = pickLane(runYaw + 0.6); blockedFor = 0; }
    const run = { ...base, yaw: runYaw, forward: 1, sprint: true };
    if (t < 2.5) return run;
    if (!slideDone && t < 6) return { ...run, slide: Math.floor(t * 10) % 2 === 0 };
    if (t < 6.5) return { ...run, jump: Math.floor(t * 3) % 2 === 0 };
    if (t < 6.6) { aimAtTower(); return { ...base, yaw: grappleAim!.yaw, pitch: grappleAim!.pitch, grapple: true }; }
    if (t < 9) return { ...base, yaw: grappleAim?.yaw ?? startYaw, forward: 1, pitch: grappleAim?.pitch ?? 0 };
    // Then the bot brain takes the controls and heads for the centre.
    bot ??= new Bot(me, sim, nav, rng(seed + 5), current.yaw);
    return bot.think({ objective: centre, leader: null, mates: [] });
  };
  const state = {
    finished: false,
    reported: false,
    debug: () => ({ pos: [Math.round(me.pos.x), Math.round(me.pos.y), Math.round(me.pos.z)], mode: me.mode, bot: bot?.debug() ?? null }),
    input(t: number) { current = script(t); return current; },
    view: () => ({ yaw: current.yaw, pitch: Math.min(0.15, current.pitch) - 0.12 }),
    check(t: number) {
      checks++;
      if (sim.isClipping(me)) clips++;
      minFeet = Math.min(minFeet, me.pos.y - FEET_OFFSET);
      if (me.mode === 'grapple') grappled++;
      if (me.mode === 'slide') slid++;
      maxAlt = Math.max(maxAlt, me.pos.y - FEET_OFFSET);
      const n = nav.nodeAt(me.pos);
      if (n >= 0 && n !== nav.street) roofs.add(n);
      if (t >= seconds) state.finished = true;
    },
    remote(count: number, interp: Interpolator, roster: Roster | null) {
      if (roster?.phase !== 'live' || interp.latestTick < 0) return;
      // Remote operatives are drawn 100 ms in the past, so the first few live frames still show the staging roster.
      if (liveTick < 0) liveTick = interp.latestTick;
      if (interp.latestTick < liveTick + 6) return;
      remoteMin = Math.min(remoteMin, count);
      remoteMax = Math.max(remoteMax, count);
    },
    frame(now: number) {
      if (lastFrame) frames.push(now - lastFrame);
      lastFrame = now;
    },
    async report(x: { predictor: Predictor; interp: Interpolator; net: NetState; link: GameLink; maxUnacked: number; scaler: ResolutionScaler }) {
      if (x.link.mode === 'online') {
        x.link.requestStats();
        for (let i = 0; i < 40 && !x.net.serverStats; i++) await new Promise((r) => setTimeout(r, 50));
      }
      const warm = frames.slice(Math.min(30, Math.floor(frames.length / 4)));
      const sorted = [...warm].sort((a, b) => a - b);
      const mean = warm.reduce((a, b) => a + b, 0) / Math.max(1, warm.length);
      const span = (x.net.lastSnapAt - x.net.firstSnapAt) / 1000;
      const pings = x.net.pingSamples.slice(2);
      const roster = x.net.roster;
      window.__neon!.stats = {
        seconds,
        mode: x.link.mode,
        frames: warm.length,
        fps: Math.round(1000 / mean),
        p95FrameMs: Math.round(sorted[Math.floor(sorted.length * 0.95)] ?? 0),
        renderScale: Number(x.scaler.value.toFixed(2)),
        checks, clips, respawns: me.respawns, minFeet: Number(minFeet.toFixed(3)),
        playerGrappleTicks: grappled, playerSlideTicks: slid, playerMaxAltitude: Number(maxAlt.toFixed(1)), roofsVisited: roofs.size,
        snapshots: x.net.snaps,
        snapshotRate: Number((x.net.snaps / Math.max(0.001, span)).toFixed(1)),
        reconciles: x.predictor.reconciles,
        corrections: x.predictor.corrections,
        maxCorrection: Number(x.predictor.maxCorrection.toFixed(3)),
        maxUnacked: x.maxUnacked,
        interpHoldPct: Number(((100 * x.interp.holds) / Math.max(1, x.interp.frames)).toFixed(1)),
        remoteMin: Number.isFinite(remoteMin) ? remoteMin : -1,
        remoteMax,
        phase: roster?.phase ?? 'none',
        humans: roster ? roster.slots.filter((s) => !s.bot && s.charId !== null).length : 0,
        bots: roster ? roster.slots.filter((s) => s.bot).length : 0,
        pingAvg: pings.length ? Math.round(pings.reduce((a, b) => a + b, 0) / pings.length) : -1,
        pingMax: pings.length ? Math.round(Math.max(...pings)) : -1,
        fingerprints: x.net.fingerprints,
        server: x.net.serverStats,
      };
      window.__neon!.done = true;
    },
  };
  return state;
}

boot().catch((e: unknown) => {
  window.__neon!.error = String(e instanceof Error ? e.stack : e);
  document.getElementById('go')!.textContent = `Failed to start: ${String(e)}`;
  throw e;
});
