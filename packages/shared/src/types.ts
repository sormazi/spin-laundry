/**
 * Shared domain types for Spin. These types are the contract between the
 * status sources, the resolver, the server API, and the web app.
 */

export const MACHINE_STATES = [
  'free',
  'in_use',
  'finishing',
  'done_awaiting_pickup',
  'broken',
  'unknown',
] as const;
export type MachineState = (typeof MACHINE_STATES)[number];

export const MACHINE_TYPES = ['washer', 'dryer'] as const;
export type MachineType = (typeof MACHINE_TYPES)[number];

export const REPORT_KINDS = ['started', 'wrong', 'broken', 'fixed', 'collected'] as const;
export type ReportKind = (typeof REPORT_KINDS)[number];

export const WATCH_KINDS = ['next_free', 'cycle_done', 'collect_nudge'] as const;
export type WatchKind = (typeof WATCH_KINDS)[number];

/** How a resolved state is known: a running timer, a student report, or nothing. */
export const STATUS_BASES = ['timer', 'report', 'none'] as const;
export type StatusBasis = (typeof STATUS_BASES)[number];

/** A single observation emitted by a StatusSource. */
export interface MachineObservation {
  /** Our internal machine id (never the vendor's id). */
  machineId: string;
  state: MachineState;
  /** ISO timestamp; set when the machine is in use / finishing / awaiting pickup. */
  estimatedEndAt?: string;
  /** ISO timestamp of when this state was observed. */
  observedAt: string;
  /** Source name, e.g. "simulated", "hercules", "report". */
  source: string;
  /** 0..1. Used to break ties between observations with the same timestamp. */
  confidence: number;
}

/** Plug-in interface for anything that can report machine status. */
export interface StatusSource {
  name: string;
  fetchObservations(): Promise<MachineObservation[]>;
}

/** The merged, user-facing status of one machine. */
export interface ResolvedStatus {
  machineId: string;
  state: MachineState;
  /**
   * Present while the cycle is running (in_use, finishing), and while a
   * finished load is waiting for pickup (done_awaiting_pickup). Null for
   * free/broken/unknown.
   */
  estimatedEndAt: string | null;
  /**
   * Present only for done_awaiting_pickup: when the grace period ends and the
   * machine automatically becomes free. Null otherwise.
   */
  autoFreeAt: string | null;
  /** How this state is known (timer countdown, report, or no data). */
  basis: StatusBasis;
  /** Source of the winning observation; null when there is no data. */
  source: string | null;
  /** observedAt of the winning observation; null when there is no data. */
  lastUpdated: string | null;
  confidence: number | null;
}

/** Minimal machine shape needed by the Hercules mapping helper. */
export interface HerculesMachineRef {
  /** Our internal machine id. */
  id: string;
  cycleMinutes: number;
}

/** Rows from the `machines` table. */
export interface MachineRow {
  id: string;
  roomId: string;
  type: MachineType;
  label: string;
  cycleMinutes: number;
  externalId: string | null;
  positionX: number;
  positionY: number;
}

/** Rows from the `rooms` table joined with building name in API responses. */
export interface RoomRow {
  id: string;
  buildingId: string;
  name: string;
  floor: string;
  buildingName: string;
}
