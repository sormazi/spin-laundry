// Starts the built production server with an isolated temporary database and
// simulated status sources for Playwright. Cleans the temp directory on exit.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../..');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spin-e2e-'));
const port = process.env.E2E_PORT || '4173';

const env = {
  ...process.env,
  PORT: port,
  HOST: '127.0.0.1',
  DATABASE_PATH: path.join(tempDir, 'spin-e2e.sqlite'),
  STATUS_SOURCES: 'simulated,report',
  POLL_INTERVAL_SEC: '2',
  REPORT_RATE_LIMIT_PER_DEVICE: '1000',
  REPORT_RATE_LIMIT_PER_IP: '1000',
  NODE_ENV: 'production',
};

let child;
let shuttingDown = false;
function cleanup() {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    if (child && !child.killed) child.kill('SIGTERM');
  } catch {
    // ignore
  }
  setTimeout(() => {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    process.exit(0);
  }, 300).unref();
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, cleanup);
}
process.on('exit', () => {
  try {
    fs.rmSync(tempDir, { recursive: true, force: true });
  } catch {
    // ignore
  }
});

child = spawn(process.execPath, [path.join(repoRoot, 'apps/server/dist/index.js')], {
  cwd: repoRoot,
  env,
  stdio: 'inherit',
});
child.on('exit', (code) => {
  cleanup();
  process.exit(code ?? 0);
});
