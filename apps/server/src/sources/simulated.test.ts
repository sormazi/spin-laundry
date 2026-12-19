/**
 * SimulatedSource tests: busy-time probabilities, cycle-length ranges,
 * state transitions over time, and broken machines.
 */
import { describe, expect, it } from 'vitest';
import type { MachineRow } from '@spin/shared';
import {
  SimulatedSource,
  busyProbability,
  simulatedCycleMinutes,
} from './simulated.js';

function machine(id: string, type: 'washer' | 'dryer', cycleMinutes: number): MachineRow {
  return {
    id,
    roomId: 'room',
    type,
    label: id.toUpperCase(),
    cycleMinutes,
    externalId: null,
    positionX: 0,
    positionY: 0,
  };
}

function sequence(values: number[], fallback = 0.5): () => number {
  let index = 0;
  return () => {
    const value = values[index];
    index += 1;
    return value ?? fallback;
  };
}

const MACHINES = [
  machine('w1', 'washer', 35),
  machine('d1', 'dryer', 50),
];

describe('busyProbability', () => {
  const weekdayAfternoon = new Date(2025, 2, 10, 14, 0, 0); // Monday
  const weekdayEvening = new Date(2025, 2, 10, 20, 0, 0);
  const weekdayNight = new Date(2025, 2, 10, 3, 0, 0);
  const weekendAfternoon = new Date(2025, 2, 15, 14, 0, 0); // Saturday
  const weekendEvening = new Date(2025, 2, 15, 20, 0, 0);

  it('is busier in the evening than in the afternoon or late night', () => {
    expect(busyProbability(weekdayEvening)).toBeGreaterThan(busyProbability(weekdayAfternoon));
    expect(busyProbability(weekdayAfternoon)).toBeGreaterThan(busyProbability(weekdayNight));
  });

  it('is busier on weekends than at the same hour on a weekday', () => {
    expect(busyProbability(weekendAfternoon)).toBeGreaterThan(busyProbability(weekdayAfternoon));
    expect(busyProbability(weekendEvening)).toBeGreaterThanOrEqual(busyProbability(weekdayEvening));
  });

  it('stays within 0..1', () => {
    for (const date of [weekdayAfternoon, weekdayEvening, weekdayNight, weekendAfternoon, weekendEvening]) {
      const p = busyProbability(date);
      expect(p).toBeGreaterThanOrEqual(0);
      expect(p).toBeLessThanOrEqual(1);
    }
  });
});

describe('simulatedCycleMinutes', () => {
  it('keeps washers in 30–40 minutes and dryers in 45–60 minutes', () => {
    for (const roll of [0, 0.1, 0.25, 0.5, 0.75, 0.9, 1]) {
      const random = () => roll;
      for (const configured of [10, 30, 35, 40, 60, 200]) {
        const washer = simulatedCycleMinutes('washer', configured, random);
        expect(washer).toBeGreaterThanOrEqual(30);
        expect(washer).toBeLessThanOrEqual(40);
        expect(Number.isInteger(washer)).toBe(true);
      }
      for (const configured of [10, 45, 50, 60, 200]) {
        const dryer = simulatedCycleMinutes('dryer', configured, random);
        expect(dryer).toBeGreaterThanOrEqual(45);
        expect(dryer).toBeLessThanOrEqual(60);
        expect(Number.isInteger(dryer)).toBe(true);
      }
    }
  });

  it('centres cycles around the configured length and uses the range midpoint when unusable', () => {
    const midpoint = () => 0.5;
    expect(simulatedCycleMinutes('washer', 35, midpoint)).toBe(35);
    expect(simulatedCycleMinutes('dryer', 50, midpoint)).toBe(50);
    expect(simulatedCycleMinutes('washer', Number.NaN, midpoint)).toBe(35);
    expect(simulatedCycleMinutes('dryer', 0, midpoint)).toBe(53); // (45+60)/2=52.5 rounds to 53
  });
});

describe('SimulatedSource', () => {
  it('returns an observation per machine with the source name and a future end for in-use machines', async () => {
    const now = new Date(2025, 2, 10, 21, 0, 0); // weekday evening, busy
    const source = new SimulatedSource({
      listMachines: () => MACHINES,
      now: () => now,
      random: () => 0, // always in use, shortest cycle, minimal elapsed
    });
    const observations = await source.fetchObservations();
    expect(observations).toHaveLength(2);
    for (const observation of observations) {
      expect(observation.source).toBe('simulated');
      expect(observation.observedAt).toBe(now.toISOString());
      expect(observation.state).toBe('in_use');
      expect(observation.estimatedEndAt).toBeDefined();
      const remainingMs = Date.parse(observation.estimatedEndAt!) - now.getTime();
      expect(remainingMs).toBeGreaterThan(0);
      expect(remainingMs).toBeLessThanOrEqual(60 * 60_000);
    }
    const washer = observations.find((o) => o.machineId === 'w1')!;
    const dryer = observations.find((o) => o.machineId === 'd1')!;
    expect(Date.parse(washer.estimatedEndAt!) - now.getTime()).toBeLessThanOrEqual(40 * 60_000);
    expect(Date.parse(dryer.estimatedEndAt!) - now.getTime()).toBeLessThanOrEqual(60 * 60_000);
  });

  it('changes state over time: cycles end, then free machines get claimed again', async () => {
    let now = new Date(2025, 2, 10, 14, 0, 0); // weekday afternoon
    const source = new SimulatedSource({
      listMachines: () => [machine('w1', 'washer', 35)],
      now: () => now,
      random: () => 0,
    });

    const first = await source.fetchObservations();
    expect(first[0]!.state).toBe('in_use');

    // Jump past the longest possible washer cycle: the machine becomes free.
    now = new Date(now.getTime() + 41 * 60_000);
    const second = await source.fetchObservations();
    expect(second[0]!.state).toBe('free');
    expect(second[0]!.estimatedEndAt).toBeUndefined();

    // 90 seconds later a free machine can be claimed by the next student.
    now = new Date(now.getTime() + 90_000);
    const third = await source.fetchObservations();
    expect(third[0]!.state).toBe('in_use');
    expect(third[0]!.estimatedEndAt).toBeDefined();
  });

  it('occasionally marks a machine broken and recovers after the broken spell', async () => {
    let now = new Date(2025, 2, 10, 14, 0, 0); // weekday afternoon
    const source = new SimulatedSource({
      listMachines: () => [machine('w1', 'washer', 35)],
      now: () => now,
      // roll (0.9) >= busy (0.4), broken roll (0.001) < 0.012, duration roll 0.5 -> 67.5m
      random: sequence([0.9, 0.001, 0.5], 0.5),
    });
    const first = await source.fetchObservations();
    expect(first[0]!.state).toBe('broken');
    expect(first[0]!.estimatedEndAt).toBeUndefined();
    expect(first[0]!.confidence).toBe(0.92);

    // Still broken before the spell ends.
    now = new Date(now.getTime() + 30 * 60_000);
    const second = await source.fetchObservations();
    expect(second[0]!.state).toBe('broken');

    // Recovered after it ends.
    now = new Date(now.getTime() + 60 * 60_000);
    const third = await source.fetchObservations();
    expect(third[0]!.state).toBe('free');
  });

  it('starts all-free at a quiet hour when rolls avoid busy and broken', async () => {
    const now = new Date(2025, 2, 10, 3, 0, 0); // weekday night
    const source = new SimulatedSource({
      listMachines: () => MACHINES,
      now: () => now,
      random: sequence([0.9, 0.5], 0.5), // not busy; not broken
    });
    const observations = await source.fetchObservations();
    expect(observations.map((o) => o.state)).toEqual(['free', 'free']);
  });
});
