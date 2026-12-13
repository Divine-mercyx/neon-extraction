import { startServer } from './server';

const port = Number(process.env.PORT ?? 2567);
const stagingSeconds = process.env.STAGING_SECONDS ? Number(process.env.STAGING_SECONDS) : undefined;
const seed = process.env.SEED ? Number(process.env.SEED) : undefined;
await startServer(port, { stagingSeconds, seed, debug: process.env.NEON_DEBUG === '1' });
console.log(`Neon Extraction server listening on ws://localhost:${port}`);
