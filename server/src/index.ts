import { startServer } from './server';
import { clientDir } from './static';

const port = Number(process.env.PORT ?? 2567);
const stagingSeconds = process.env.STAGING_SECONDS ? Number(process.env.STAGING_SECONDS) : undefined;
const seed = process.env.SEED ? Number(process.env.SEED) : undefined;
// Serve the built page too, when there is one (SERVE_CLIENT=0 turns it off).
const root = process.env.SERVE_CLIENT === '0' ? null : clientDir();
await startServer(port, { stagingSeconds, seed, debug: process.env.NEON_DEBUG === '1' }, root);
console.log(`Neon Extraction server listening on ws://localhost:${port}`);
if (root) console.log(`Serving the game page from ${root} at http://localhost:${port}/`);
