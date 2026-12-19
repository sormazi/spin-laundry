/**
 * Production/dev server entry point: loads root .env, validates env, builds
 * the Fastify app (owning one SQLite connection and one poller), listens on a
 * single port, and shuts down cleanly on SIGINT/SIGTERM.
 */

import { loadRootEnv } from './paths.js';
import { parseEnv } from './env.js';
import { buildApp } from './app.js';

async function main(): Promise<void> {
  loadRootEnv();
  const env = parseEnv(process.env);
  const app = await buildApp({ env, logger: true, startPoller: true, serveWeb: true });

  try {
    await app.listen({ port: env.port, host: env.host });
  } catch (error) {
    app.log.error(error);
    process.exitCode = 1;
    return;
  }

  console.log(`Spin server listening on http://localhost:${env.port}`);
  console.log(`Enabled status sources: ${env.statusSources.join(', ')}`);

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\nReceived ${signal}, shutting down...`);
    try {
      await app.close();
    } catch (error) {
      console.error('Error during shutdown:', error);
    }
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
