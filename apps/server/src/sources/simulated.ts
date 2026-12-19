/**
 * SimulatedSource — the default, fully offline demo source. It keeps an
 * in-memory session per machine with realistic washer (30–40 min) and dryer
 * (45–60 min) cycles, busier evenings and weekends, and the occasional
 * broken machine. Every fetch returns one observation per machine.
 */

import type { MachineObservation, MachineRow, MachineState, MachineType, StatusSource } from '@spin/shared';

export const SIMULATED_SOURCE_NAME = 'simulated';

export interface SimulatedSourceOptions {
  /** Usually reads all machines from SQLite. Injected for tests. */
  listMachines: () => { id: string; type: MachineType; cycleMinutes: number }[];
  now?: () => Date;
  random?: () => number;
}

export const WASHER_CYCLE_MINUTES = { min: 30, max: 40 } as const;
export const DRYER_CYCLE_MINUTES = { min: 45, max: 60 } as const;

type SimStatus = 'free' | 'in_use' | 'broken';

interface SimState {
  status: SimStatus;
  /** End of the running cycle or of the broken spell. */
  endAtMs?: number;
  lastTickMs: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Probability (0..1) that a given machine is in use at this local time.
 * Evenings (17:00–23:00) and weekends are busier; late night is quiet.
 */
export function busyProbability(now: Date): number {
  const day = now.getDay();
  const weekend = day === 0 || day === 6;
  const hour = now.getHours() + now.getMinutes() / 60 + now.getSeconds() / 3600;
  if (hour >= 17 && hour < 23) return weekend ? 0.9 : 0.84;
  if (hour >= 23 || hour < 6) return weekend ? 0.35 : 0.16;
  return weekend ? 0.68 : 0.4;
}

/**
 * Pick a simulated cycle length within the realistic range for the type.
 * The configured cycle is used as the centre (clamped to the range) with up
 * to ±10% jitter, so washers are always 30–40 min and dryers 45–60 min.
 */
export function simulatedCycleMinutes(
  type: MachineType,
  configuredMinutes: number,
  random: () => number = Math.random,
): number {
  const range = type === 'washer' ? WASHER_CYCLE_MINUTES : DRYER_CYCLE_MINUTES;
  const fallback = (range.min + range.max) / 2;
  const configured = Number.isFinite(configuredMinutes) && configuredMinutes > 0
    ? clamp(configuredMinutes, range.min, range.max)
    : fallback;
  const jitter = (random() * 2 - 1) * Math.max(1, configured * 0.1);
  return Math.round(clamp(configured + jitter, range.min, range.max));
}

export class SimulatedSource implements StatusSource {
  readonly name = SIMULATED_SOURCE_NAME;
  private readonly listMachines: SimulatedSourceOptions['listMachines'];
  private readonly now: () => Date;
  private readonly random: () => number;
  private readonly states = new Map<string, SimState>();

  constructor(options: SimulatedSourceOptions) {
    this.listMachines = options.listMachines;
    this.now = options.now ?? (() => new Date());
    this.random = options.random ?? Math.random;
  }

  private startCycle(machine: { type: MachineType; cycleMinutes: number }, nowMs: number): SimState {
    const cycleMinutes = simulatedCycleMinutes(machine.type, machine.cycleMinutes, this.random);
    return {
      status: 'in_use',
      endAtMs: nowMs + cycleMinutes * 60_000,
      lastTickMs: nowMs,
    };
  }

  private startBroken(nowMs: number): SimState {
    const minutes = 15 + this.random() * 105; // 15–120 minutes
    return { status: 'broken', endAtMs: nowMs + minutes * 60_000, lastTickMs: nowMs };
  }

  private initialise(machine: { type: MachineType; cycleMinutes: number }, nowMs: number, busy: number): SimState {
    const roll = this.random();
    if (roll < busy) {
      const cycle = this.startCycle(machine, nowMs);
      // Assume the cycle started a little while ago so the first poll shows
      // a spread of remaining times instead of every machine at full cycle.
      const elapsedFraction = 0.05 + this.random() * 0.75;
      const totalMs = (cycle.endAtMs ?? nowMs) - nowMs;
      cycle.endAtMs = nowMs + totalMs * (1 - elapsedFraction);
      return cycle;
    }
    if (this.random() < 0.012) return this.startBroken(nowMs);
    return { status: 'free', lastTickMs: nowMs };
  }

  private advance(
    state: SimState,
    machine: { type: MachineType; cycleMinutes: number },
    nowMs: number,
    busy: number,
  ): SimState {
    if (state.status === 'in_use') {
      if (state.endAtMs !== undefined && state.endAtMs <= nowMs) {
        return { status: 'free', lastTickMs: nowMs };
      }
      return state;
    }
    if (state.status === 'broken') {
      if (state.endAtMs !== undefined && state.endAtMs <= nowMs) {
        return { status: 'free', lastTickMs: nowMs };
      }
      return state;
    }

    // Free machine: it may get claimed (or, rarely, break) between polls.
    const elapsedMs = Math.max(0, nowMs - state.lastTickMs);
    if (elapsedMs === 0) return state;
    const elapsedMin = elapsedMs / 60_000;
    const timeScale = clamp(elapsedMin / 10, 0.15, 1.25);
    const startChance = busy * 0.35 * timeScale;
    if (this.random() < startChance) {
      return this.startCycle(machine, nowMs);
    }
    const breakChance = 0.0012 * clamp(elapsedMin / 1.5, 0.2, 2);
    if (this.random() < breakChance) {
      return this.startBroken(nowMs);
    }
    return { status: 'free', lastTickMs: nowMs };
  }

  async fetchObservations(): Promise<MachineObservation[]> {
    const nowDate = this.now();
    const nowMs = nowDate.getTime();
    const observedAt = nowDate.toISOString();
    const busy = busyProbability(nowDate);
    const observations: MachineObservation[] = [];

    for (const machine of this.listMachines()) {
      const existing = this.states.get(machine.id);
      const state = existing
        ? this.advance(existing, machine, nowMs, busy)
        : this.initialise(machine, nowMs, busy);
      this.states.set(machine.id, state);

      let machineState: MachineState;
      let confidence: number;
      let estimatedEndAt: string | undefined;

      if (state.status === 'in_use' && state.endAtMs !== undefined) {
        machineState = 'in_use';
        confidence = 0.85;
        estimatedEndAt = new Date(state.endAtMs).toISOString();
      } else if (state.status === 'broken') {
        machineState = 'broken';
        confidence = 0.92;
      } else {
        machineState = 'free';
        confidence = 0.72;
      }

      observations.push({
        machineId: machine.id,
        state: machineState,
        ...(estimatedEndAt ? { estimatedEndAt } : {}),
        observedAt,
        source: this.name,
        confidence,
      });
    }

    return observations;
  }
}

export type { MachineRow };
