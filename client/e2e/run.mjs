// Browser verification against the real game server.
//
//   pnpm build && pnpm --filter @neon/client e2e
//
// 1. Visual pass: one client at 1080p, 1440p and a laptop viewport, online with 11 bots. Screenshot each, and check
//    no wall-clipping, no falls, grapple and slide used, all 11 other operatives visible, no console errors, no
//    HUD overlap.
// 2. Multi-client pass (Milestone 2): four headless browsers join one match at once (one of them on an artificially
//    bad connection: 150 ms ± 50 ms). Checks the squads fill with 4 humans + 8 bots, every client sees all 11 other
//    operatives at ~30 Hz, prediction holds (corrections stay small), every client received the same world state,
//    and the server's bots navigate without clipping.
//
// FPS depends on the GPU. In CI and headless containers Chromium renders with SwiftShader (on the CPU), so the
// number is reported, not enforced. Set MIN_FPS=60 to enforce it on a machine with a real GPU.
// PHASES=visual or PHASES=multi runs one pass only.
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { chromium } from 'playwright';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const out = join(here, 'out');
mkdirSync(out, { recursive: true });
const WEB_PORT = 4173;
const GAME_PORT = Number(process.env.GAME_PORT ?? 2599);
const MIN_FPS = Number(process.env.MIN_FPS ?? 0);
const SECONDS = Number(process.env.SECONDS ?? 16);
const MULTI_SECONDS = Number(process.env.MULTI_SECONDS ?? 40);
const PHASES = (process.env.PHASES ?? 'visual,multi').split(',');
const HEADED_GPU = process.env.GPU === '1';

function startProcess(name, args, opts, readyText) {
  const p = spawn(process.execPath, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  p.stdout.on('data', (d) => { log += d; });
  p.stderr.on('data', (d) => { log += d; });
  const ready = new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${name} did not start:\n${log}`)), 30000);
    p.stdout.on('data', () => { if (log.includes(readyText)) { clearTimeout(t); resolve(); } });
    p.on('exit', (code) => reject(new Error(`${name} exited with ${code}:\n${log}`)));
  });
  return { p, ready, log: () => log };
}

// Run the entry points directly (not through npx) so killing these processes really stops the servers.
const web = startProcess('vite preview', [join(root, 'client', 'node_modules', 'vite', 'bin', 'vite.js'), 'preview', '--port', String(WEB_PORT), '--strictPort'], { cwd: join(root, 'client') }, String(WEB_PORT));
const game = startProcess('game server', [join(root, 'server', 'node_modules', 'tsx', 'dist', 'cli.mjs'), 'src/index.ts'], {
  cwd: join(root, 'server'),
  env: { ...process.env, PORT: String(GAME_PORT), STAGING_SECONDS: process.env.STAGING_SECONDS ?? '8', NEON_DEBUG: '1' },
}, 'listening');
await Promise.all([web.ready, game.ready]);

const args = HEADED_GPU ? [] : ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'];
const browser = await chromium.launch({ args });
const results = { visual: [], multi: [] };
let failed = false;
const report = (ok, label, stats, problems) => {
  const { fingerprints, server, ...brief } = stats ?? {};
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label.padEnd(8)} ${JSON.stringify(brief)}${problems.length ? `\n     ${problems.join('\n     ')}` : ''}`);
  if (!ok) failed = true;
};

async function openClient(context, query, errors) {
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(`http://localhost:${WEB_PORT}/?autotest&server=ws://localhost:${GAME_PORT}&${query}`);
  return page;
}

const waitDone = (page, seconds) => page.waitForFunction(() => window.__neon?.done || window.__neon?.error, null, { timeout: seconds * 1000 * 25 + 120000, polling: 1000 });

function commonProblems(state, errors) {
  const s = state.stats;
  const problems = [];
  if (state.error) problems.push(`error: ${state.error}`);
  if (!s) return [...problems, 'no stats'];
  if (s.mode !== 'online') problems.push(`mode ${s.mode} (server unreachable?)`);
  if (s.clips !== 0) problems.push(`${s.clips} clipping checks failed`);
  if (s.respawns !== 0) problems.push(`${s.respawns} fall respawns`);
  if (s.minFeet < -0.1) problems.push(`fell below the street (${s.minFeet})`);
  if (s.phase !== 'live') problems.push(`match never went live (${s.phase})`);
  if (s.remoteMin !== 11 || s.remoteMax !== 11) problems.push(`saw ${s.remoteMin}..${s.remoteMax} other operatives, expected 11`);
  // A page that takes seconds per frame (software rendering at 1440p in CI) handles network messages late, so the
  // rate it measures says nothing about the server. The headless multi-client phase gates the rate strictly.
  if (s.snapshotRate < 24 && s.p95FrameMs < 200) problems.push(`snapshot rate ${s.snapshotRate}/s`);
  if (s.maxCorrection > 1) problems.push(`prediction correction up to ${s.maxCorrection} m`);
  if (MIN_FPS && s.fps < MIN_FPS) problems.push(`fps ${s.fps} < ${MIN_FPS}`);
  if (errors.length) problems.push(`console errors: ${errors.join(' | ')}`);
  return problems;
}

try {
  if (PHASES.includes('visual')) {
    const viewports = [
      { name: '1080p', width: 1920, height: 1080 },
      { name: '1440p', width: 2560, height: 1440 },
      { name: 'laptop', width: 1366, height: 768 },
    ];
    for (const vp of viewports) {
      const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
      const errors = [];
      const page = await openClient(context, `seconds=${SECONDS}&name=Visual-${vp.name}`, errors);
      await page.waitForFunction(() => window.__neon?.ready || window.__neon?.error, null, { timeout: 120000 });
      // Screenshot after the bots have spawned and started moving (staging is 8 s), then wait for the run to finish.
      await page.waitForTimeout(11000);
      await page.screenshot({ path: join(out, `${vp.name}.png`), timeout: 300000 });
      await waitDone(page, SECONDS);
      const state = await page.evaluate(() => window.__neon);
      const hud = await page.evaluate(() => {
        const boxes = [...document.querySelectorAll('#hud .panel, #hud .phase')].filter((e) => getComputedStyle(e).display !== 'none').map((e) => ({ id: e.className, r: e.getBoundingClientRect() }));
        const hits = [];
        for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
          const a = boxes[i].r, b = boxes[j].r;
          if (a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom) hits.push(`${boxes[i].id} × ${boxes[j].id}`);
        }
        const offscreen = boxes.filter((b) => b.r.left < 0 || b.r.top < 0 || b.r.right > innerWidth || b.r.bottom > innerHeight).map((b) => b.id);
        return { hits, offscreen };
      });
      const problems = commonProblems(state, errors);
      const s = state.stats ?? {};
      if (s.playerGrappleTicks === 0) problems.push('the player never grappled');
      if (s.playerSlideTicks === 0) problems.push('the player never slid');
      if (s.corrections > 0) problems.push(`${s.corrections} prediction corrections on a clean connection`);
      if (!state.rigged) problems.push('the rigged operative model did not load');
      if (hud.hits.length || hud.offscreen.length) problems.push(`HUD overlap ${JSON.stringify(hud)}`);
      results.visual.push({ viewport: vp.name, ...s, consoleErrors: errors, hud });
      report(problems.length === 0, vp.name, s, problems);
      await context.close();
    }
  }

  if (PHASES.includes('multi')) {
    // Four browsers at once, small and low-quality so four software-rendered pages fit on one CPU.
    const clients = [
      { name: 'Runner-1', query: '' },
      { name: 'Runner-2', query: '' },
      { name: 'Runner-3', query: '' },
      { name: 'Laggy-4', query: 'lag=150&jitter=50' },
    ];
    const pages = await Promise.all(clients.map(async (c) => {
      const context = await browser.newContext({ viewport: { width: 480, height: 270 } });
      const errors = [];
      const page = await openClient(context, `seconds=${MULTI_SECONDS}&quality=low&render=0&name=${c.name}&${c.query}`, errors);
      return { ...c, context, page, errors };
    }));
    await Promise.all(pages.map((p) => waitDone(p.page, MULTI_SECONDS)));
    const states = await Promise.all(pages.map((p) => p.page.evaluate(() => window.__neon)));
    await pages[0].page.screenshot({ path: join(out, 'multi-client.png'), timeout: 300000 });

    // Every client must have been told the same thing at the same server ticks.
    const prints = states.map((s) => s.stats?.fingerprints ?? {});
    const common = Object.keys(prints[0]).filter((t) => prints.every((p) => p[t] !== undefined));
    const mismatched = common.filter((t) => new Set(prints.map((p) => p[t])).size > 1);

    for (let k = 0; k < pages.length; k++) {
      const s = states[k].stats ?? {};
      const problems = commonProblems(states[k], pages[k].errors);
      if (s.humans !== 4 || s.bots !== 8) problems.push(`roster ${s.humans} humans + ${s.bots} bots, expected 4 + 8`);
      if (s.roofsVisited < 2) problems.push(`the player only reached ${s.roofsVisited} roof(s)`);
      results.multi.push({ client: pages[k].name, ...s, consoleErrors: pages[k].errors });
      report(problems.length === 0, pages[k].name, s, problems);
    }
    const sharedProblems = [];
    if (common.length < 5) sharedProblems.push(`only ${common.length} common fingerprint ticks`);
    if (mismatched.length) sharedProblems.push(`clients disagree on the world at ticks ${mismatched.join(', ')}`);
    // Server-side view of the same match: bots and players.
    const server = states.map((s) => s.stats?.server).find(Boolean);
    if (!server) sharedProblems.push('no server stats');
    else {
      if (server.humans !== 4) sharedProblems.push(`server counts ${server.humans} humans`);
      const badBots = server.bots.filter((b) => b.clipping || b.respawns > 0);
      if (badBots.length) sharedProblems.push(`bots clipping or respawned: ${JSON.stringify(badBots)}`);
      const stuck = server.bots.filter((b) => b.visited < 2);
      if (stuck.length) sharedProblems.push(`bots that never left their first roof: ${stuck.map((b) => b.slot).join(', ')}`);
      const street = server.bots.reduce((a, b) => a + b.streetTicks, 0) / Math.max(1, server.bots.reduce((a, b) => a + b.ticks, 0));
      // Cohesion is the bots' job only in squads a bot leads; in a squad with a human the bots follow a scripted
      // test player that drops off roofs and doesn't wait, so it is reported but not gated.
      const humanSquads = new Set(server.players.map((p) => p.squad));
      const cohesion = (bots) => bots.reduce((a, b) => a + b.cohesiveTicks, 0) / Math.max(1, bots.reduce((a, b) => a + b.followerTicks, 0));
      const coh = cohesion(server.bots.filter((b) => !humanSquads.has(b.squad)));
      const humanLed = server.bots.filter((b) => humanSquads.has(b.squad));
      const cohHuman = humanLed.length ? cohesion(humanLed) : NaN;
      if (street > 0.05) sharedProblems.push(`bots spent ${(street * 100).toFixed(1)}% of the time on the street`);
      if (coh < 0.8) sharedProblems.push(`bot-led squad cohesion ${(coh * 100).toFixed(1)}%`);
      if (server.players.some((p) => p.clipping)) sharedProblems.push('a player is clipping on the server');
      results.server = { ...server, botStreetPct: Number((street * 100).toFixed(2)), botCohesionPct: Number((coh * 100).toFixed(1)), humanLedCohesionPct: Number((cohHuman * 100).toFixed(1)) };
      console.log(`     server: ${server.humans} humans, ${server.bots.length} bots, bot-led cohesion ${(coh * 100).toFixed(1)}% (human-led ${(cohHuman * 100).toFixed(1)}%), street ${(street * 100).toFixed(1)}%, bot roofs visited ${server.bots.map((b) => b.visited).join(',')}, inputs dropped ${server.players.map((p) => p.dropped).join(',')}`);
    }
    results.fingerprintTicks = common.length;
    report(sharedProblems.length === 0, 'shared', { fingerprintTicks: common.length, mismatched: mismatched.length }, sharedProblems);
    await Promise.all(pages.map((p) => p.context.close()));
  }
} finally {
  await browser.close();
  web.p.kill();
  game.p.kill();
}
writeFileSync(join(out, 'results.json'), JSON.stringify(results, null, 2));
process.exit(failed ? 1 : 0);
