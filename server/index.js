import { createApp } from './app.js';

const env = process.env;
try {
  const app = createApp({ dir: env.DATA_DIR || './data' });
  const port = await app.start(Number(env.PORT || 3000), env.HOST || '0.0.0.0');
  console.log(`Dispatch is ready on http://localhost:${port}`);
  let closing = false;
  for (const s of ['SIGINT', 'SIGTERM']) process.on(s, async () => { if (closing) return; closing = true; await app.close(); process.exit(0); });
} catch (e) { console.error(e.message); process.exit(1); }
