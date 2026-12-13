// Milestone 1 verification in a real browser: build output served by `vite preview`, scripted autotest run at
// 1080p, 1440p and a laptop viewport. Checks no wall-clipping, no falls, no console errors; records FPS and
// saves a screenshot per viewport to e2e/out/.
//
//   pnpm --filter @neon/client build && pnpm --filter @neon/client e2e
//
// FPS depends on the GPU. In CI and headless containers Chromium renders with SwiftShader (on the CPU), so the
// number is reported, not enforced. Set MIN_FPS=60 to enforce it on a machine with a real GPU.
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { chromium } from 'playwright';

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, 'out');
mkdirSync(out, { recursive: true });
const PORT = 4173;
const MIN_FPS = Number(process.env.MIN_FPS ?? 0);
const SECONDS = Number(process.env.SECONDS ?? 14);
const HEADED_GPU = process.env.GPU === '1';

// Run Vite's own entry point (not through npx) so killing this process really stops the server.
const server = spawn(process.execPath, [join(here, '..', 'node_modules', 'vite', 'bin', 'vite.js'), 'preview', '--port', String(PORT), '--strictPort'], { cwd: join(here, '..'), stdio: ['ignore', 'pipe', 'inherit'] });
await new Promise((resolve, reject) => {
  server.stdout.on('data', (d) => { if (String(d).includes(String(PORT))) resolve(); });
  server.on('exit', (code) => reject(new Error(`vite preview exited with ${code}`)));
  setTimeout(() => reject(new Error('vite preview did not start')), 20000);
});

const viewports = [
  { name: '1080p', width: 1920, height: 1080 },
  { name: '1440p', width: 2560, height: 1440 },
  { name: 'laptop', width: 1366, height: 768 },
];
const args = HEADED_GPU ? [] : ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'];
const browser = await chromium.launch({ args });
const results = [];
let failed = false;
try {
  for (const vp of viewports) {
    const page = await browser.newPage({ viewport: { width: vp.width, height: vp.height } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    await page.goto(`http://localhost:${PORT}/?autotest&seconds=${SECONDS}`);
    await page.waitForFunction(() => window.__neon?.ready || window.__neon?.error, null, { timeout: 60000 });
    // Screenshot mid-run, while the player is moving, then wait for the run to finish.
    await page.waitForTimeout(4000);
    await page.screenshot({ path: join(out, `${vp.name}.png`), timeout: 300000 });
    await page.waitForFunction(() => window.__neon?.done || window.__neon?.error, null, { timeout: SECONDS * 1000 * 20 + 60000 });
    const state = await page.evaluate(() => window.__neon);
    const hudOverlap = await page.evaluate(() => {
      const boxes = [...document.querySelectorAll('#hud .panel')].map((e) => ({ id: e.className, r: e.getBoundingClientRect() })).filter((b) => getComputedStyle(document.querySelector(`.${b.id.split(' ').join('.')}`)).display !== 'none');
      const hits = [];
      for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i].r, b = boxes[j].r;
        if (a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom) hits.push(`${boxes[i].id} × ${boxes[j].id}`);
      }
      const offscreen = boxes.filter((b) => b.r.left < 0 || b.r.top < 0 || b.r.right > innerWidth || b.r.bottom > innerHeight).map((b) => b.id);
      return { hits, offscreen };
    });
    const r = { viewport: vp.name, ...state.stats, error: state.error, consoleErrors: errors, hudOverlap };
    results.push(r);
    const problems = [];
    if (state.error) problems.push(`error: ${state.error}`);
    if (!state.stats) problems.push('no stats');
    else {
      if (state.stats.clips !== 0) problems.push(`${state.stats.clips} clipping checks failed`);
      if (state.stats.respawns !== 0) problems.push(`${state.stats.respawns} fall respawns`);
      if (state.stats.minFeet < -0.1) problems.push(`fell below the street (${state.stats.minFeet})`);
      if (state.stats.playerGrappleTicks === 0) problems.push('the player never grappled');
      if (state.stats.playerSlideTicks === 0) problems.push('the player never slid');
      if (MIN_FPS && state.stats.fps < MIN_FPS) problems.push(`fps ${state.stats.fps} < ${MIN_FPS}`);
    }
    if (errors.length) problems.push(`console errors: ${errors.join(' | ')}`);
    if (hudOverlap.hits.length || hudOverlap.offscreen.length) problems.push(`HUD overlap ${JSON.stringify(hudOverlap)}`);
    console.log(`${problems.length ? 'FAIL' : 'ok  '} ${vp.name.padEnd(6)} ${JSON.stringify(state.stats)}${problems.length ? `\n     ${problems.join('\n     ')}` : ''}`);
    if (problems.length) failed = true;
    await page.close();
  }
} finally {
  await browser.close();
  server.kill();
}
writeFileSync(join(out, 'results.json'), JSON.stringify(results, null, 2));
process.exit(failed ? 1 : 0);
