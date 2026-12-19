/**
 * Zod schema for the seed location file (apps/server/seed/locations.json).
 * Keeping this in the shared package lets the server validate seed data and
 * lets future tools (e.g. an admin importer) produce the same shape.
 *
 * Field names deliberately mirror the SQLite columns (snake_case), including
 * `external_id`, which maps a Spin machine to the vendor's machine id.
 */

import { z } from 'zod';
import { MACHINE_TYPES } from './types.js';

const nonEmptyId = z
  .string()
  .min(1, 'must not be empty')
  .max(100, 'must be at most 100 characters')
  .regex(/^[a-z0-9][a-z0-9_-]*$/, 'must use lowercase letters, digits, "-" or "_"');

export const seedMachineSchema = z.strictObject({
  id: nonEmptyId,
  type: z.enum(MACHINE_TYPES),
  label: z.string().min(1, 'must not be empty').max(20, 'must be at most 20 characters'),
  cycle_minutes: z
    .number()
    .int('must be a whole number')
    .min(10, 'must be at least 10 minutes')
    .max(180, 'must be at most 180 minutes'),
  external_id: z
    .string()
    .min(1, 'must not be empty when present; use null when unmapped')
    .max(120, 'must be at most 120 characters')
    .nullable()
    .default(null),
  position_x: z.number().int('must be a whole number').min(0).max(50),
  position_y: z.number().int('must be a whole number').min(0).max(50),
});

export const seedRoomSchema = z.strictObject({
  id: nonEmptyId,
  name: z.string().min(1, 'must not be empty').max(100, 'must be at most 100 characters'),
  floor: z.string().min(1, 'must not be empty').max(30, 'must be at most 30 characters'),
  machines: z
    .array(seedMachineSchema)
    .min(1, 'must contain at least one machine')
    .max(200, 'must contain at most 200 machines'),
});

export const seedBuildingSchema = z.strictObject({
  id: nonEmptyId,
  name: z.string().min(1, 'must not be empty').max(100, 'must be at most 100 characters'),
  rooms: z
    .array(seedRoomSchema)
    .min(1, 'must contain at least one laundry room')
    .max(20, 'must contain at most 20 laundry rooms'),
});

export const seedLocationsSchema = z
  .strictObject({
    schema_version: z.literal(1),
    buildings: z
      .array(seedBuildingSchema)
      .min(1, 'must contain at least one building')
      .max(100, 'must contain at most 100 buildings'),
  })
  .superRefine((data, ctx) => {
    const buildingIds = new Set<string>();
    const roomIds = new Set<string>();
    const machineIds = new Set<string>();
    const externalIds = new Set<string>();
    const labelsByRoom = new Set<string>();

    data.buildings.forEach((building, bi) => {
      if (buildingIds.has(building.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['buildings', bi, 'id'],
          message: `duplicate building id "${building.id}"`,
        });
      }
      buildingIds.add(building.id);

      building.rooms.forEach((room, ri) => {
        if (roomIds.has(room.id)) {
          ctx.addIssue({
            code: 'custom',
            path: ['buildings', bi, 'rooms', ri, 'id'],
            message: `duplicate room id "${room.id}"`,
          });
        }
        roomIds.add(room.id);

        room.machines.forEach((machine, mi) => {
          const path = ['buildings', bi, 'rooms', ri, 'machines', mi] as const;
          if (machineIds.has(machine.id)) {
            ctx.addIssue({
              code: 'custom',
              path: [...path, 'id'],
              message: `duplicate machine id "${machine.id}"`,
            });
          }
          machineIds.add(machine.id);

          const labelKey = `${room.id}\u0000${machine.label.toLowerCase()}`;
          if (labelsByRoom.has(labelKey)) {
            ctx.addIssue({
              code: 'custom',
              path: [...path, 'label'],
              message: `duplicate machine label "${machine.label}" in room "${room.id}"`,
            });
          }
          labelsByRoom.add(labelKey);

          if (machine.external_id !== null) {
            if (externalIds.has(machine.external_id)) {
              ctx.addIssue({
                code: 'custom',
                path: [...path, 'external_id'],
                message: `duplicate external_id "${machine.external_id}"`,
              });
            }
            externalIds.add(machine.external_id);
          }

          const gridKey = `${room.id}\u0000${machine.position_x}\u0000${machine.position_y}`;
          if (labelsByRoom.has(`grid\u0000${gridKey}`)) {
            ctx.addIssue({
              code: 'custom',
              path: [...path, 'position_x'],
              message: `another machine in room "${room.id}" already occupies grid position (${machine.position_x}, ${machine.position_y})`,
            });
          }
          labelsByRoom.add(`grid\u0000${gridKey}`);
        });
      });
    });
  });

export type SeedMachine = z.infer<typeof seedMachineSchema>;
export type SeedRoom = z.infer<typeof seedRoomSchema>;
export type SeedBuilding = z.infer<typeof seedBuildingSchema>;
export type SeedLocations = z.infer<typeof seedLocationsSchema>;

export interface SeedIssue {
  path: string;
  message: string;
}

/** Turn a ZodError (or anything else) into a readable list of issues. */
export function formatSeedIssues(error: unknown): SeedIssue[] {
  if (error && typeof error === 'object' && 'issues' in error) {
    const issues = (error as { issues: unknown }).issues;
    if (Array.isArray(issues)) {
      return issues.map((issue) => {
        const typed = issue as { path?: PropertyKey[]; message?: string };
        const path = (typed.path ?? []).map(String).join('.');
        return { path: path || '(root)', message: typed.message ?? 'invalid value' };
      });
    }
  }
  return [{ path: '(root)', message: error instanceof Error ? error.message : String(error) }];
}

/** Validate unknown JSON as seed data. Throws a ZodError with detailed issues. */
export function parseSeedLocations(raw: unknown): SeedLocations {
  return seedLocationsSchema.parse(raw);
}

/** Safe variant for CLI use. */
export function safeParseSeedLocations(
  raw: unknown,
): { success: true; data: SeedLocations } | { success: false; issues: SeedIssue[] } {
  const result = seedLocationsSchema.safeParse(raw);
  if (result.success) return { success: true, data: result.data };
  return { success: false, issues: formatSeedIssues(result.error) };
}
