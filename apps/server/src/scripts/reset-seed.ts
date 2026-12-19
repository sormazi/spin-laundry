/**
 * CLI: `npm run seed:reset` — validates the seed file first (so a bad file
 * never wipes anything), then wipes location tables and reloads seed data.
 */

import { openDatabase } from '../db.js';
import { parseEnv } from '../env.js';
import { loadRootEnv, SEED_FILE } from '../paths.js';
import { SeedValidationError, loadSeedFile, resetSeed } from '../seed.js';

function main(): void {
  loadRootEnv();
  // Validate before touching the database.
  let seed;
  try {
    seed = loadSeedFile(SEED_FILE);
  } catch (error) {
    if (error instanceof SeedValidationError) {
      console.error(`✗ ${error.message}`);
      for (const issue of error.issues) console.error(`  - ${issue.path}: ${issue.message}`);
    } else {
      console.error(error instanceof Error ? error.message : error);
    }
    process.exitCode = 1;
    return;
  }

  const env = parseEnv(process.env);
  const db = openDatabase(env.databasePath);
  try {
    const counts = resetSeed(db, seed);
    console.log(
      `✓ Reset location tables and reloaded ${SEED_FILE}\n` +
        `  ${counts.buildings} buildings, ${counts.rooms} rooms, ${counts.machines} machines\n` +
        `  Database: ${env.databasePath}`,
    );
  } finally {
    db.close();
  }
}

main();
