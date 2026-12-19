/**
 * Unit tests for the seed locations schema and its readable error formatting.
 */
import { describe, expect, it } from 'vitest';
import { formatSeedIssues, safeParseSeedLocations } from './seed.js';

function validSeed() {
  return {
    schema_version: 1,
    buildings: [
      {
        id: 'hall',
        name: 'Test Hall',
        rooms: [
          {
            id: 'hall-b1',
            name: 'Basement',
            floor: 'B1',
            machines: [
              {
                id: 'hall-b1-w1',
                type: 'washer',
                label: 'W1',
                cycle_minutes: 35,
                external_id: 'ext-1',
                position_x: 0,
                position_y: 0,
              },
              {
                id: 'hall-b1-d1',
                type: 'dryer',
                label: 'D1',
                cycle_minutes: 50,
                external_id: null,
                position_x: 1,
                position_y: 0,
              },
            ],
          },
        ],
      },
    ],
  };
}

describe('seedLocationsSchema', () => {
  it('accepts a valid seed file and defaults external_id to null', () => {
    const seed = validSeed();
    delete (seed.buildings[0]!.rooms[0]!.machines[0] as { external_id?: unknown }).external_id;
    const result = safeParseSeedLocations(seed);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.buildings[0]!.rooms[0]!.machines[0]!.external_id).toBeNull();
    }
  });

  it('rejects unknown fields with a path', () => {
    const seed = validSeed() as Record<string, unknown>;
    seed.extra = true;
    const result = safeParseSeedLocations(seed);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.issues.some((i) => i.path === '(root)')).toBe(true);
    }
  });

  it('rejects duplicate ids, labels, external ids, and grid positions', () => {
    const seed = validSeed();
    const room = seed.buildings[0]!.rooms[0]!;
    room.machines.push({ ...room.machines[0]!, label: 'W1' });
    room.machines.push({ ...room.machines[0]!, id: 'hall-b1-w9', label: 'W9' });
    room.machines.push({
      ...room.machines[0]!,
      id: 'hall-b1-w10',
      label: 'W10',
      external_id: null,
      position_x: 2,
    });
    const result = safeParseSeedLocations(seed);
    expect(result.success).toBe(false);
    if (!result.success) {
      const messages = result.issues.map((i) => i.message).join('\n');
      expect(messages).toContain('duplicate machine id');
      expect(messages).toContain('duplicate machine label');
      expect(messages).toContain('duplicate external_id');
      expect(messages).toContain('already occupies grid position');
    }
  });

  it('rejects an unsupported schema version and bad types with readable paths', () => {
    const seed = validSeed() as { schema_version: number; buildings: unknown[] };
    seed.schema_version = 2;
    (seed.buildings[0] as { rooms: { machines: { type: string }[] }[] }).rooms[0]!.machines[0]!.type =
      'dishwasher';
    const result = safeParseSeedLocations(seed);
    expect(result.success).toBe(false);
    if (!result.success) {
      const paths = result.issues.map((i) => i.path);
      expect(paths).toContain('schema_version');
      expect(
        paths.some((p) => p === 'buildings.0.rooms.0.machines.0.type'),
      ).toBe(true);
    }
  });

  it('formats non-Zod errors too', () => {
    expect(formatSeedIssues(new Error('boom'))).toEqual([{ path: '(root)', message: 'boom' }]);
  });
});
