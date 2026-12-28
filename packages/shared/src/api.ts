/**
 * API response DTO types shared by the Fastify server and the React PWA.
 * The server's zod schemas validate requests; these interfaces describe the
 * JSON shapes the web app can rely on.
 */

import type {
  MachineState,
  MachineType,
  ReportKind,
  StatusBasis,
  WatchKind,
} from './types.js';

export interface RoomSummary {
  id: string;
  buildingId: string;
  name: string;
  floor: string;
  washerCount: number;
  dryerCount: number;
}

export interface BuildingSummary {
  id: string;
  name: string;
  rooms: RoomSummary[];
}

export interface BuildingsResponse {
  buildings: BuildingSummary[];
}

export interface TypeCounts {
  free: number;
  total: number;
  inUse: number;
  finishing: number;
  doneAwaitingPickup: number;
  broken: number;
  unknown: number;
}

export interface MachineStatusView {
  id: string;
  label: string;
  type: MachineType;
  cycleMinutes: number;
  positionX: number;
  positionY: number;
  state: MachineState;
  estimatedEndAt: string | null;
  autoFreeAt: string | null;
  basis: StatusBasis;
  source: string | null;
  lastUpdated: string | null;
  confidence: number | null;
}

export interface RoomInfo {
  id: string;
  buildingId: string;
  buildingName: string;
  name: string;
  floor: string;
}

export interface RoomStatusResponse {
  room: RoomInfo;
  serverTime: string;
  machines: MachineStatusView[];
  counts: Record<MachineType, TypeCounts>;
}

export interface MachineLookupResponse {
  id: string;
  roomId: string;
  type: MachineType;
  label: string;
  cycleMinutes: number;
}

export interface ReportResponse {
  report: {
    id: string;
    machineId: string;
    deviceId: string;
    kind: ReportKind;
    cycleMinutes: number | null;
    createdAt: string;
  };
  /** True when the report source is enabled and was refreshed immediately. */
  applied: boolean;
}

export interface WatchResponse {
  watch: {
    id: string;
    deviceId: string;
    kind: WatchKind;
    roomId: string | null;
    machineType: MachineType | null;
    machineId: string | null;
    createdAt: string;
    firedAt: string | null;
  };
}

export interface PushSubscribeResponse {
  ok: true;
  subscriptionId: number;
}

export interface PublicConfigResponse {
  payDeeplinkUrl: string | null;
  pushEnabled: boolean;
  vapidPublicKey: string | null;
  /** How often the web client refreshes room status while visible. */
  clientPollIntervalSec: number;
}

export interface SourceHealth {
  name: string;
  enabled: boolean;
  lastPollAt: string | null;
  lastResult: 'never' | 'ok' | 'error';
  lastError: string | null;
  observationCount: number | null;
  consecutiveFailures: number;
  nextPollAt: string | null;
}

export interface HealthResponse {
  ok: boolean;
  db: 'ok' | 'error';
  enabledSources: string[];
  lastPollAt: string | null;
  sources: SourceHealth[];
  serverTime: string;
}
