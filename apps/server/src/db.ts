/**
 * SQLite connection, plain-SQL migration runner, and observation history
 * pruning. Uses better-sqlite3 synchronously; tests can pass ":memory:".
 */

import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { MIGRATIONS_DIR, DEFAULT_DB_PATH } from './paths.js';
import type { MachineObservation } from '@spin/shared';

export type Db = Database.Database;

export const OBSERVATION_HISTORY_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

export function resolveDatabasePath(configured?: string): string {
  if (!configured) return DEFAULT_DB_PATH;
  if (configured === ':memory:') return configured;
  return path.isAbsolute(configured) ? configured : path.resolve(process.cwd(), configured);
}

export function runMigrations(db: Db, migrationsDir: string = MIGRATIONS_DIR): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);
  const appliedRows = db.prepare('SELECT name FROM schema_migrations').all() as { name: string }[];
  const applied = new Set(appliedRows.map((row) => row.name));
  const files = fs
    .readdirSync(migrationsDir)
    .filter((file) => file.endsWith('.sql'))
    .sort();

  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
    const apply = db.transaction(() => {
      db.exec(sql);
      db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(
        file,
        new Date().toISOString(),
      );
    });
    apply();
  }
}

export function openDatabase(databasePath?: string, migrationsDir: string = MIGRATIONS_DIR): Db {
  const resolved = resolveDatabasePath(databasePath);
  if (resolved !== ':memory:') {
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
  }
  const db = new Database(resolved);
  db.pragma('foreign_keys = ON');
  if (resolved !== ':memory:') {
    db.pragma('journal_mode = WAL');
  }
  runMigrations(db, migrationsDir);
  return db;
}

/** Insert observations in one transaction. Empty arrays are a no-op. */
export function insertObservations(db: Db, observations: readonly MachineObservation[]): number {
  if (observations.length === 0) return 0;
  const insert = db.prepare(`
    INSERT INTO observations (machine_id, state, estimated_end_at, observed_at, source, confidence)
    VALUES (@machineId, @state, @estimatedEndAt, @observedAt, @source, @confidence)
  `);
  const insertMany = db.transaction((rows: readonly MachineObservation[]) => {
    for (const observation of rows) {
      insert.run({
        machineId: observation.machineId,
        state: observation.state,
        estimatedEndAt: observation.estimatedEndAt ?? null,
        observedAt: observation.observedAt,
        source: observation.source,
        confidence: Math.min(1, Math.max(0, observation.confidence)),
      });
    }
  });
  insertMany(observations);
  return observations.length;
}

/** Delete observations older than the retention window (default 7 days). */
export function pruneOldObservations(
  db: Db,
  now: Date,
  days: number = OBSERVATION_HISTORY_DAYS,
): number {
  const cutoff = new Date(now.getTime() - days * DAY_MS).toISOString();
  const result = db.prepare('DELETE FROM observations WHERE observed_at < ?').run(cutoff);
  return result.changes;
}
