/**
 * Central path resolution for the server. Works both when running from
 * `src/` (tsx in development/tests) and from `dist/` (compiled production):
 * in both cases the module directory is one level below apps/server.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const moduleDir = path.dirname(fileURLToPath(import.meta.url));

export const SERVER_ROOT = path.resolve(moduleDir, '..');
export const REPO_ROOT = path.resolve(SERVER_ROOT, '..', '..');
export const MIGRATIONS_DIR = path.join(SERVER_ROOT, 'migrations');
export const SEED_FILE = path.join(SERVER_ROOT, 'seed', 'locations.json');
export const WEB_DIST_DIR = path.join(REPO_ROOT, 'apps', 'web', 'dist');
export const DEFAULT_DB_PATH = path.join(SERVER_ROOT, 'data', 'spin.sqlite');

/**
 * Load the repo-root `.env` file, if present. Real environment variables take
 * precedence (dotenv does not override existing values).
 */
export function loadRootEnv(): void {
  dotenv.config({ path: path.join(REPO_ROOT, '.env'), quiet: true });
}
