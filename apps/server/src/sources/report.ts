/**
 * ReportSource — turns student reports stored in our own `reports` table into
 * MachineObservations. The resolver decides how long each kind overrides
 * automated data; this source simply emits recent reports with kind-derived
 * states, confidence, and (for "started") an estimated cycle end.
 */

import type { MachineObservation, MachineState, ReportKind, StatusSource } from '@spin/shared';
import type { Db } from '../db.js';

export const REPORT_SOURCE_NAME = 'report';
const DEFAULT_LOOKBACK_MS = 24 * 60 * 60 * 1000;

interface ReportRow {
  id: string;
  machine_id: string;
  kind: ReportKind;
  created_at: string;
  report_cycle_minutes: number | null;
  cycle_minutes: number;
}

export interface ReportSourceOptions {
  now?: () => Date;
  lookbackMs?: number;
}

function kindToObservation(row: ReportRow): MachineObservation {
  const createdAtMs = Date.parse(row.created_at);
  let state: MachineState;
  let confidence: number;
  let estimatedEndAt: string | undefined;

  switch (row.kind) {
    case 'started': {
      state = 'in_use';
      confidence = 0.9;
      const cycleMinutes = row.report_cycle_minutes ?? row.cycle_minutes;
      if (Number.isFinite(createdAtMs) && cycleMinutes > 0) {
        estimatedEndAt = new Date(createdAtMs + cycleMinutes * 60_000).toISOString();
      }
      break;
    }
    case 'wrong':
      state = 'unknown';
      confidence = 1;
      break;
    case 'broken':
      state = 'broken';
      confidence = 1;
      break;
    case 'fixed':
    case 'collected':
      state = 'free';
      confidence = 1;
      break;
  }

  return {
    machineId: row.machine_id,
    state,
    ...(estimatedEndAt ? { estimatedEndAt } : {}),
    observedAt: row.created_at,
    source: REPORT_SOURCE_NAME,
    confidence,
  };
}

export class ReportSource implements StatusSource {
  readonly name = REPORT_SOURCE_NAME;
  private readonly db: Db;
  private readonly now: () => Date;
  private readonly lookbackMs: number;

  constructor(db: Db, options: ReportSourceOptions = {}) {
    this.db = db;
    this.now = options.now ?? (() => new Date());
    this.lookbackMs = options.lookbackMs ?? DEFAULT_LOOKBACK_MS;
  }

  async fetchObservations(): Promise<MachineObservation[]> {
    const cutoff = new Date(this.now().getTime() - this.lookbackMs).toISOString();
    const rows = this.db
      .prepare(
        `SELECT r.id, r.machine_id, r.kind, r.created_at,
                r.cycle_minutes AS report_cycle_minutes, m.cycle_minutes
         FROM reports r
         JOIN machines m ON m.id = r.machine_id
         WHERE r.created_at >= ?
         ORDER BY r.created_at ASC, r.rowid ASC`,
      )
      .all(cutoff) as ReportRow[];
    return rows.map(kindToObservation);
  }
}
