import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { startServer } from '../src/server';

const PORT = 2591;
const base = `http://localhost:${PORT}`;
let server: Awaited<ReturnType<typeof startServer>>;

beforeAll(async () => {
  const root = mkdtempSync(join(tmpdir(), 'neon-static-'));
  mkdirSync(join(root, 'assets'));
  writeFileSync(join(root, 'index.html'), '<!doctype html><title>neon</title>');
  writeFileSync(join(root, 'assets', 'main-abc123.js'), 'console.log(1)');
  server = await startServer(PORT, { stagingSeconds: 1 }, root);
});
afterAll(async () => { await server.gracefullyShutdown(false); });

describe('one service serves the page and the game', () => {
  it('serves the page fresh and hashed assets for a year', async () => {
    const page = await fetch(`${base}/`);
    expect(page.status).toBe(200);
    expect(page.headers.get('content-type')).toContain('text/html');
    expect(page.headers.get('cache-control')).toBe('no-cache');
    expect(await page.text()).toContain('<title>neon</title>');
    const js = await fetch(`${base}/assets/main-abc123.js`);
    expect(js.headers.get('content-type')).toContain('text/javascript');
    expect(js.headers.get('cache-control')).toContain('immutable');
  });

  it('answers the health check', async () => {
    const r = await fetch(`${base}/healthz`);
    expect(r.status).toBe(200);
    expect(await r.text()).toBe('ok');
  });

  it('never serves files outside the page folder', async () => {
    for (const path of ['/../package.json', '/%2e%2e/package.json', '/assets/..%2f..%2fpackage.json', '/missing.js']) {
      expect((await fetch(`${base}${path}`)).status, path).toBe(404);
    }
  });
});
