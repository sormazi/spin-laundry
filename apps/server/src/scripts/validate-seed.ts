/**
 * CLI: `npm run seed:validate` — validates apps/server/seed/locations.json
 * (or an optional path argument) against the shared zod schema and prints
 * clear, path-qualified errors. Exits non-zero on failure.
 */

import path from 'node:path';
import { SEED_FILE } from '../paths.js';
import {
  SeedValidationError,
  countSeedLocations,
  loadSeedFile,
} from '../seed.js';

function main(): void {
  const filePath = process.argv[2] ? path.resolve(process.cwd(), process.argv[2]) : SEED_FILE;
  try {
    const seed = loadSeedFile(filePath);
    const counts = countSeedLocations(seed);
    console.log(
      `✓ Valid seed file: ${filePath}\n` +
        `  ${counts.buildings} buildings, ${counts.rooms} rooms, ${counts.machines} machines`,
    );
  } catch (error) {
    if (error instanceof SeedValidationError) {
      console.error(`✗ ${error.message}`);
      for (const issue of error.issues) {
        console.error(`  - ${issue.path}: ${issue.message}`);
      }
    } else {
      console.error(error instanceof Error ? error.message : error);
    }
    process.exitCode = 1;
  }
}

main();
