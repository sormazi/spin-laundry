/**
 * Seed-file loading side effects: read locations.json, validate it with the
 * shared zod schema, and insert/reset the location tables. The seed data is
 * intentionally kept in JSON so it can be replaced without code changes.
 */

import fs from 'node:fs';
import {
  safeParseSeedLocations,
  type SeedIssue,
  type SeedLocations,
} from '@spin/shared';
import type { Db } from './db.js';
import { SEED_FILE } from './paths.js';

export class SeedValidationError extends Error {
  readonly issues: SeedIssue[];
  constructor(message: string, issues: SeedIssue[]) {
    super(message);
    this.name = 'SeedValidationError';
    this.issues = issues;
  }
}

export interface SeedCounts {
  buildings: number;
  rooms: number;
  machines: number;
}

export function countSeedLocations(seed: SeedLocations): SeedCounts {
  let rooms = 0;
  let machines = 0;
  for (const building of seed.buildings) {
    rooms += building.rooms.length;
    for (const room of building.rooms) machines += room.machines.length;
  }
  return { buildings: seed.buildings.length, rooms, machines };
}

/** Read and validate a locations file. Throws SeedValidationError with paths. */
export function loadSeedFile(filePath: string = SEED_FILE): SeedLocations {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new SeedValidationError(`Could not read seed file ${filePath}: ${message}`, []);
  }
  const result = safeParseSeedLocations(raw);
  if (!result.success) {
    throw new SeedValidationError(`Seed file ${filePath} is invalid:`, result.issues);
  }
  return result.data;
}

function insertSeed(db: Db, seed: SeedLocations): void {
  const insertBuilding = db.prepare('INSERT INTO buildings (id, name) VALUES (?, ?)');
  const insertRoom = db.prepare(
    'INSERT INTO rooms (id, building_id, name, floor) VALUES (?, ?, ?, ?)',
  );
  const insertMachine = db.prepare(`
    INSERT INTO machines
      (id, room_id, type, label, cycle_minutes, external_id, position_x, position_y)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  for (const building of seed.buildings) {
    insertBuilding.run(building.id, building.name);
    for (const room of building.rooms) {
      insertRoom.run(room.id, building.id, room.name, room.floor);
      for (const machine of room.machines) {
        insertMachine.run(
          machine.id,
          room.id,
          machine.type,
          machine.label,
          machine.cycle_minutes,
          machine.external_id,
          machine.position_x,
          machine.position_y,
        );
      }
    }
  }
}

/** Insert seed data into an empty database. Caller is responsible for emptiness. */
export function applySeed(db: Db, seed: SeedLocations): SeedCounts {
  const apply = db.transaction(() => insertSeed(db, seed));
  apply();
  return countSeedLocations(seed);
}

/** Wipe location tables (and machine-scoped data) and reload the seed file. */
export function resetSeed(db: Db, seed: SeedLocations): SeedCounts {
  const reset = db.transaction(() => {
    // push_subscriptions are device-scoped and intentionally survive a reset.
    db.exec('DELETE FROM observations; DELETE FROM reports; DELETE FROM watches;');
    db.exec('DELETE FROM machines; DELETE FROM rooms; DELETE FROM buildings;');
    insertSeed(db, seed);
  });
  reset();
  return countSeedLocations(seed);
}

/**
 * Seed once on startup when the database has no buildings. Returns the counts
 * when seeding happened, or null when the database already had data.
 */
export function ensureSeeded(db: Db, filePath: string = SEED_FILE): SeedCounts | null {
  const row = db.prepare('SELECT COUNT(*) AS count FROM buildings').get() as { count: number };
  if (row.count > 0) return null;
  const seed = loadSeedFile(filePath);
  return applySeed(db, seed);
}
