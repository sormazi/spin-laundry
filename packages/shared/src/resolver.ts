/**
 * Pure status resolver. Merges MachineObservations from every enabled source
 * into one current status per machine. This is the core logic of Spin, so it
 * has no I/O and no dependencies on time or randomness beyond the injected
 * `now`.
 *
 * Rules, in order:
 *  1. An active student report ("source === 'report'") overrides automated
 *     sources. A "started" report (state in_use + estimatedEndAt) stays active
 *     until its estimated end. Every other report stays active for
 *     `reportOverrideSec` (default 10 min). Only the newest report counts.
 *  2. Otherwise the freshest observation (largest observedAt) wins. If two
 *     observations share the exact same observedAt, the higher confidence
 *     wins, then the lexicographically smaller source name for determinism.
 *  3. A non-report observation older than `staleAfterSec` becomes unknown.
 *     Active reports are governed by their own override window instead.
 *  4. An in_use machine with an estimated end less than
 *     `finishingThresholdSec` away is reported as finishing. Overdue in_use
 *     time also counts as finishing; the source is responsible for publishing
 *     a free state.
 */

import type { MachineObservation, MachineState, ResolvedStatus } from './types.js';
import { MACHINE_STATES } from './types.js';

export const DEFAULT_STALE_AFTER_SEC = 600;
export const DEFAULT_REPORT_OVERRIDE_SEC = 600;
export const DEFAULT_FINISHING_THRESHOLD_SEC = 300;
export const REPORT_SOURCE = 'report';

export interface ResolverOptions {
  /** Reference time. Accepts Date, epoch milliseconds, or an ISO string. */
  now: Date | string | number;
  staleAfterSec?: number;
  reportOverrideSec?: number;
  finishingThresholdSec?: number;
}

interface ParsedObservation {
  observation: MachineObservation;
  observedAtMs: number;
  estimatedEndAtMs: number | null;
  confidence: number;
}

const VALID_STATES: ReadonlySet<string> = new Set(MACHINE_STATES);

function toMs(value: Date | string | number): number | null {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function requireNowMs(now: ResolverOptions['now']): number {
  const ms = toMs(now);
  if (ms === null) {
    throw new RangeError(`resolveStatus: invalid "now" value: ${String(now)}`);
  }
  return ms;
}

function clampConfidence(confidence: number): number {
  if (!Number.isFinite(confidence)) return 0;
  return Math.min(1, Math.max(0, confidence));
}

function parseObservation(observation: MachineObservation): ParsedObservation | null {
  if (!observation || typeof observation.machineId !== 'string') return null;
  if (!VALID_STATES.has(observation.state)) return null;
  const observedAtMs = toMs(observation.observedAt);
  if (observedAtMs === null) return null;
  const estimatedEndAtMs = observation.estimatedEndAt
    ? toMs(observation.estimatedEndAt)
    : null;
  return {
    observation,
    observedAtMs,
    estimatedEndAtMs,
    confidence: clampConfidence(observation.confidence),
  };
}

/** Reports win over each other by newest observedAt, then confidence. */
function newestReport(reports: ParsedObservation[]): ParsedObservation | null {
  let best: ParsedObservation | null = null;
  for (const candidate of reports) {
    if (best === null) {
      best = candidate;
      continue;
    }
    if (candidate.observedAtMs > best.observedAtMs) {
      best = candidate;
    } else if (
      candidate.observedAtMs === best.observedAtMs &&
      candidate.confidence > best.confidence
    ) {
      best = candidate;
    } else if (
      candidate.observedAtMs === best.observedAtMs &&
      candidate.confidence === best.confidence &&
      candidate.observation.source < best.observation.source
    ) {
      best = candidate;
    }
  }
  return best;
}

/**
 * Automated sources win by newest observedAt, then confidence, then source
 * name. (Confidence is intentionally the tie-break, not the primary key.)
 */
function freshestAutomated(candidates: ParsedObservation[]): ParsedObservation | null {
  let best: ParsedObservation | null = null;
  for (const candidate of candidates) {
    if (best === null) {
      best = candidate;
      continue;
    }
    if (candidate.observedAtMs > best.observedAtMs) {
      best = candidate;
    } else if (
      candidate.observedAtMs === best.observedAtMs &&
      candidate.confidence > best.confidence
    ) {
      best = candidate;
    } else if (
      candidate.observedAtMs === best.observedAtMs &&
      candidate.confidence === best.confidence &&
      candidate.observation.source < best.observation.source
    ) {
      best = candidate;
    }
  }
  return best;
}

function isReportActive(
  report: ParsedObservation,
  nowMs: number,
  reportOverrideMs: number,
): boolean {
  const { observation } = report;
  if (observation.state === 'in_use' && report.estimatedEndAtMs !== null) {
    // "I just started this" lasts until the estimated cycle end.
    return report.estimatedEndAtMs > nowMs;
  }
  return nowMs - report.observedAtMs <= reportOverrideMs;
}

function unknownStatus(machineId: string, chosen?: ParsedObservation): ResolvedStatus {
  return {
    machineId,
    state: 'unknown',
    estimatedEndAt: null,
    source: chosen?.observation.source ?? null,
    lastUpdated: chosen?.observation.observedAt ?? null,
    confidence: chosen?.confidence ?? null,
  };
}

/** Applies finishing-threshold and estimated-end normalization. */
function finalize(
  machineId: string,
  chosen: ParsedObservation,
  nowMs: number,
  finishingThresholdMs: number,
): ResolvedStatus {
  const { observation } = chosen;
  let state: MachineState = observation.state;
  let estimatedEndAt: string | null = null;

  if (state === 'in_use' && chosen.estimatedEndAtMs !== null) {
    const remainingMs = chosen.estimatedEndAtMs - nowMs;
    if (remainingMs < finishingThresholdMs) {
      state = 'finishing';
    }
    estimatedEndAt = new Date(chosen.estimatedEndAtMs).toISOString();
  }

  return {
    machineId,
    state,
    estimatedEndAt,
    source: observation.source,
    lastUpdated: observation.observedAt,
    confidence: chosen.confidence,
  };
}

/** Resolve one machine's status from all observations available for it. */
export function resolveStatus(
  machineId: string,
  observations: readonly MachineObservation[],
  options: ResolverOptions,
): ResolvedStatus {
  const nowMs = requireNowMs(options.now);
  const staleAfterMs = (options.staleAfterSec ?? DEFAULT_STALE_AFTER_SEC) * 1000;
  const reportOverrideMs =
    (options.reportOverrideSec ?? DEFAULT_REPORT_OVERRIDE_SEC) * 1000;
  const finishingThresholdMs =
    (options.finishingThresholdSec ?? DEFAULT_FINISHING_THRESHOLD_SEC) * 1000;

  const parsed: ParsedObservation[] = [];
  for (const observation of observations) {
    if (!observation || observation.machineId !== machineId) continue;
    const candidate = parseObservation(observation);
    if (candidate) parsed.push(candidate);
  }

  if (parsed.length === 0) return unknownStatus(machineId);

  const reports = parsed.filter((p) => p.observation.source === REPORT_SOURCE);
  const latestReport = newestReport(reports);
  if (latestReport && isReportActive(latestReport, nowMs, reportOverrideMs)) {
    return finalize(machineId, latestReport, nowMs, finishingThresholdMs);
  }

  const automated = parsed.filter((p) => p.observation.source !== REPORT_SOURCE);
  const freshest = freshestAutomated(automated);
  if (!freshest) return unknownStatus(machineId);

  if (nowMs - freshest.observedAtMs > staleAfterMs) {
    return unknownStatus(machineId, freshest);
  }

  return finalize(machineId, freshest, nowMs, finishingThresholdMs);
}

/**
 * Resolve every given machine. Observations are grouped by machineId; machines
 * with no observations get an "unknown" status with null source/lastUpdated.
 * Accepts either a list of machine ids or objects with an `id` field.
 */
export function resolveAll(
  machines: readonly (string | { id: string })[],
  observations: readonly MachineObservation[],
  options: ResolverOptions,
): Map<string, ResolvedStatus> {
  const byMachine = new Map<string, MachineObservation[]>();
  for (const observation of observations) {
    if (!observation || typeof observation.machineId !== 'string') continue;
    const bucket = byMachine.get(observation.machineId);
    if (bucket) bucket.push(observation);
    else byMachine.set(observation.machineId, [observation]);
  }

  const result = new Map<string, ResolvedStatus>();
  for (const machine of machines) {
    const id = typeof machine === 'string' ? machine : machine.id;
    result.set(id, resolveStatus(id, byMachine.get(id) ?? [], options));
  }
  return result;
}
