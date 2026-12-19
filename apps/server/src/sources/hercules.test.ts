/**
 * Hercules stub tests: pure last-vend inference, pure placeholder response
 * mapping (with the fixture), config parsing, and the never-throw/log-once
 * behaviour of the source class.
 */
import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { HerculesMachineRef } from '@spin/shared';
import {
  HerculesSource,
  inferFromLastVend,
  mapHerculesResponse,
  parseHerculesConfig,
} from './hercules.js';

const NOW = '2025-03-10T18:00:00.000Z';

describe('parseHerculesConfig', () => {
  it('reads and trims env values and splits location ids', () => {
    expect(
      parseHerculesConfig({
        HERCULES_BASE_URL: ' https://vendor.example/ ',
        HERCULES_AUTH_TOKEN: ' secret ',
        HERCULES_LOCATION_IDS: 'loc-1, loc-2 ,,',
      }),
    ).toEqual({
      baseUrl: 'https://vendor.example/',
      authToken: 'secret',
      locationIds: ['loc-1', 'loc-2'],
    });
  });

  it('treats empty values as missing', () => {
    expect(
      parseHerculesConfig({
        HERCULES_BASE_URL: '  ',
        HERCULES_AUTH_TOKEN: '',
        HERCULES_LOCATION_IDS: '',
      }),
    ).toEqual({ baseUrl: undefined, authToken: undefined, locationIds: [] });
  });
});

describe('inferFromLastVend', () => {
  it('returns in_use with an end time while the cycle is running', () => {
    expect(inferFromLastVend('2025-03-10T12:00:00.000Z', 35, '2025-03-10T12:10:00.000Z')).toEqual({
      state: 'in_use',
      estimatedEndAt: '2025-03-10T12:35:00.000Z',
    });
  });

  it('works with Date and epoch-ms inputs', () => {
    const last = new Date('2025-03-10T12:00:00.000Z');
    const now = Date.parse('2025-03-10T12:34:59.000Z');
    expect(inferFromLastVend(last, 35, now)).toEqual({
      state: 'in_use',
      estimatedEndAt: '2025-03-10T12:35:00.000Z',
    });
  });

  it('is free at the exact cycle end and afterwards', () => {
    expect(inferFromLastVend('2025-03-10T12:00:00.000Z', 35, '2025-03-10T12:35:00.000Z')).toEqual({
      state: 'free',
      estimatedEndAt: null,
    });
    expect(inferFromLastVend('2025-03-10T12:00:00.000Z', 35, '2025-03-10T14:00:00.000Z')).toEqual({
      state: 'free',
      estimatedEndAt: null,
    });
  });

  it('returns unknown for missing/invalid inputs', () => {
    expect(inferFromLastVend(null, 35, NOW)).toEqual({ state: 'unknown', estimatedEndAt: null });
    expect(inferFromLastVend(undefined, 35, NOW)).toEqual({ state: 'unknown', estimatedEndAt: null });
    expect(inferFromLastVend('not-a-date', 35, NOW)).toEqual({ state: 'unknown', estimatedEndAt: null });
    expect(inferFromLastVend('2025-03-10T12:00:00.000Z', 0, NOW)).toEqual({
      state: 'unknown',
      estimatedEndAt: null,
    });
    expect(inferFromLastVend('2025-03-10T12:00:00.000Z', -5, NOW).state).toBe('unknown');
    expect(inferFromLastVend('2025-03-10T12:00:00.000Z', Number.NaN, NOW).state).toBe('unknown');
    expect(inferFromLastVend('2025-03-10T12:00:00.000Z', 35, 'garbage')).toEqual({
      state: 'unknown',
      estimatedEndAt: null,
    });
  });
});

function fixtureMachines(): Map<string, HerculesMachineRef> {
  return new Map<string, HerculesMachineRef>([
    ['ext-machine-available', { id: 'm-avail', cycleMinutes: 35 }],
    ['ext-machine-busy', { id: 'm-busy', cycleMinutes: 35 }],
    ['ext-machine-busy-with-end', { id: 'm-busy-end', cycleMinutes: 35 }],
    ['ext-machine-out', { id: 'm-out', cycleMinutes: 50 }],
    ['ext-machine-vend-ended', { id: 'm-vend-ended', cycleMinutes: 35 }],
    ['ext-machine-vend-running', { id: 'm-vend-running', cycleMinutes: 35 }],
    ['ext-machine-mystery', { id: 'm-mystery', cycleMinutes: 35 }],
    ['ext-machine-no-info', { id: 'm-no-info', cycleMinutes: 35 }],
  ]);
}

function loadFixture(): unknown {
  const url = new URL('./fixtures/hercules-placeholder.json', import.meta.url);
  return JSON.parse(fs.readFileSync(url, 'utf8')) as unknown;
}

describe('mapHerculesResponse (placeholder fixture)', () => {
  it('maps every supported placeholder machine and skips unusable rows', () => {
    const observations = mapHerculesResponse(loadFixture(), fixtureMachines(), NOW);
    expect(observations).toHaveLength(7);
    const byId = new Map(observations.map((o) => [o.machineId, o]));

    expect(byId.get('m-avail')).toEqual({
      machineId: 'm-avail',
      state: 'free',
      observedAt: NOW,
      source: 'hercules',
      confidence: 0.85,
    });
    expect(byId.get('m-busy')).toEqual({
      machineId: 'm-busy',
      state: 'in_use',
      estimatedEndAt: '2025-03-10T18:20:00.000Z',
      observedAt: NOW,
      source: 'hercules',
      confidence: 0.85,
    });
    expect(byId.get('m-busy-end')).toMatchObject({
      state: 'in_use',
      estimatedEndAt: '2025-03-10T18:10:00.000Z',
    });
    expect(byId.get('m-out')).toEqual({
      machineId: 'm-out',
      state: 'broken',
      observedAt: NOW,
      source: 'hercules',
      confidence: 0.85,
    });
    expect(byId.get('m-vend-ended')).toEqual({
      machineId: 'm-vend-ended',
      state: 'free',
      observedAt: NOW,
      source: 'hercules',
      confidence: 0.75,
    });
    expect(byId.get('m-vend-running')).toEqual({
      machineId: 'm-vend-running',
      state: 'in_use',
      estimatedEndAt: '2025-03-10T18:25:00.000Z',
      observedAt: NOW,
      source: 'hercules',
      confidence: 0.75,
    });
    expect(byId.get('m-mystery')).toMatchObject({
      state: 'unknown',
      confidence: 0.4,
      source: 'hercules',
    });

    // Unmapped external ids and rows with neither status nor last vend are skipped.
    expect(byId.has('m-no-info')).toBe(false);
    expect(observations.some((o) => o.machineId === 'ext-machine-unmapped')).toBe(false);
    expect(observations.every((o) => o.source === 'hercules')).toBe(true);
  });

  it('returns [] for malformed or empty payloads instead of throwing', () => {
    expect(mapHerculesResponse(null, fixtureMachines(), NOW)).toEqual([]);
    expect(mapHerculesResponse({}, fixtureMachines(), NOW)).toEqual([]);
    expect(mapHerculesResponse({ machines: 'nope' }, fixtureMachines(), NOW)).toEqual([]);
    expect(mapHerculesResponse({ machines: [] }, fixtureMachines(), NOW)).toEqual([]);
    expect(mapHerculesResponse({ machines: [{ id: 'ext-machine-available' }] }, new Map(), NOW)).toEqual(
      [],
    );
  });

  it('throws only on an invalid now value (programmer error)', () => {
    expect(() => mapHerculesResponse(loadFixture(), fixtureMachines(), 'bad')).toThrow(RangeError);
  });

  it('normalizes case/spacing in status strings and handles busy rows without an end', () => {
    const raw = {
      machines: [
        { id: 'ext-machine-out', status: 'Out of Order' },
        { id: 'ext-machine-busy', status: 'IN_USE' },
      ],
    };
    const observations = mapHerculesResponse(raw, fixtureMachines(), NOW);
    const byId = new Map(observations.map((o) => [o.machineId, o]));
    expect(byId.get('m-out')?.state).toBe('broken');
    expect(byId.get('m-busy')?.state).toBe('in_use');
    expect(byId.get('m-busy')?.estimatedEndAt).toBeUndefined();
  });

  it('uses the machine cycle length when the raw row omits cycle_minutes', () => {
    const raw = {
      machines: [
        {
          id: 'ext-machine-vend-running',
          last_vend_at: '2025-03-10T17:50:00.000Z',
        },
      ],
    };
    const observations = mapHerculesResponse(raw, fixtureMachines(), NOW);
    expect(observations[0]?.estimatedEndAt).toBe('2025-03-10T18:25:00.000Z');
  });
});

describe('HerculesSource stub', () => {
  function makeLogger() {
    const warnings: unknown[][] = [];
    const errors: unknown[][] = [];
    return {
      warnings,
      errors,
      logger: {
        warn: (...args: unknown[]) => warnings.push(args),
        error: (...args: unknown[]) => errors.push(args),
      },
    };
  }

  it('logs once and returns [] when env is missing, without throwing', async () => {
    const { warnings, errors, logger } = makeLogger();
    const source = new HerculesSource({ env: {}, logger });
    await expect(source.fetchObservations()).resolves.toEqual([]);
    await expect(source.fetchObservations()).resolves.toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(String(warnings[0]![0])).toMatch(/not configured/);
    expect(errors).toHaveLength(0);
  });

  it('logs once and returns [] when configured but not yet discovered', async () => {
    const { warnings, errors, logger } = makeLogger();
    const source = new HerculesSource({
      env: {
        HERCULES_BASE_URL: 'https://vendor.example',
        HERCULES_AUTH_TOKEN: 'token',
        HERCULES_LOCATION_IDS: 'loc-1',
      },
      logger,
      now: () => new Date(NOW),
    });
    await expect(source.fetchObservations()).resolves.toEqual([]);
    await expect(source.fetchObservations()).resolves.toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(String(warnings[0]![0])).toMatch(/not been discovered yet/);
    expect(errors).toHaveLength(0);
  });

  it('never throws even if the machines provider would throw', async () => {
    const { logger } = makeLogger();
    const source = new HerculesSource({
      env: {},
      logger,
      machinesByExternalId: () => {
        throw new Error('provider boom');
      },
    });
    await expect(source.fetchObservations()).resolves.toEqual([]);
  });
});
