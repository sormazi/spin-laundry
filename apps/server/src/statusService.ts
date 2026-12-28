/**
 * Read-side status service: loads buildings/rooms/machines and the latest
 * observations from ENABLED sources only, then runs the pure shared resolver.
 * Disabling a source in STATUS_SOURCES immediately hides its historical rows.
 */

import {
  resolveAll,
  type BuildingSummary,
  type BuildingsResponse,
  type HerculesMachineRef,
  type MachineLookupResponse,
  type MachineObservation,
  type MachineRow,
  type MachineStatusView,
  type MachineType,
  type ResolvedStatus,
  type RoomStatusResponse,
  type RoomSummary,
  type TypeCounts,
} from '@spin/shared';
import type { Db } from './db.js';

export interface StatusOptions {
  now: Date;
  staleAfterSec: number;
  reportOverrideSec: number;
  finishingThresholdSec: number;
  collectGraceSec: number;
  enabledSources: readonly string[];
}

export type ResolvedStatusOptions = Omit<StatusOptions, 'now'>;

interface RoomDbRow {
  id: string;
  building_id: string;
  building_name: string;
  name: string;
  floor: string;
}

interface MachineDbRow {
  id: string;
  room_id: string;
  type: MachineType;
  label: string;
  cycle_minutes: number;
  external_id: string | null;
  position_x: number;
  position_y: number;
}

interface ObservationDbRow {
  machine_id: string;
  state: MachineObservation['state'];
  estimated_end_at: string | null;
  observed_at: string;
  source: string;
  confidence: number;
}

function mapMachine(row: MachineDbRow): MachineRow {
  return {
    id: row.id,
    roomId: row.room_id,
    type: row.type,
    label: row.label,
    cycleMinutes: row.cycle_minutes,
    externalId: row.external_id,
    positionX: row.position_x,
    positionY: row.position_y,
  };
}

export function listAllMachines(db: Db): MachineRow[] {
  const rows = db
    .prepare(
      `SELECT id, room_id, type, label, cycle_minutes, external_id, position_x, position_y
       FROM machines ORDER BY rowid`,
    )
    .all() as MachineDbRow[];
  return rows.map(mapMachine);
}

/** Map of vendor external id -> internal machine reference for HerculesSource. */
export function machinesByExternalId(db: Db): Map<string, HerculesMachineRef> {
  const map = new Map<string, HerculesMachineRef>();
  for (const machine of listAllMachines(db)) {
    if (machine.externalId) {
      map.set(machine.externalId, { id: machine.id, cycleMinutes: machine.cycleMinutes });
    }
  }
  return map;
}

export function listBuildings(db: Db): BuildingsResponse {
  const buildingRows = db
    .prepare('SELECT id, name FROM buildings ORDER BY name COLLATE NOCASE, id')
    .all() as { id: string; name: string }[];
  const roomRows = db
    .prepare(
      `SELECT r.id, r.building_id, r.name, r.floor
       FROM rooms r ORDER BY r.name COLLATE NOCASE, r.id`,
    )
    .all() as { id: string; building_id: string; name: string; floor: string }[];
  const countRows = db
    .prepare(
      `SELECT room_id, type, COUNT(*) AS count FROM machines GROUP BY room_id, type`,
    )
    .all() as { room_id: string; type: MachineType; count: number }[];

  const roomsByBuilding = new Map<string, RoomSummary[]>();
  const countsByRoom = new Map<string, { washer: number; dryer: number }>();
  for (const row of countRows) {
    const counts = countsByRoom.get(row.room_id) ?? { washer: 0, dryer: 0 };
    counts[row.type] = row.count;
    countsByRoom.set(row.room_id, counts);
  }
  for (const room of roomRows) {
    const counts = countsByRoom.get(room.id) ?? { washer: 0, dryer: 0 };
    const summary: RoomSummary = {
      id: room.id,
      buildingId: room.building_id,
      name: room.name,
      floor: room.floor,
      washerCount: counts.washer,
      dryerCount: counts.dryer,
    };
    const list = roomsByBuilding.get(room.building_id) ?? [];
    list.push(summary);
    roomsByBuilding.set(room.building_id, list);
  }

  const buildings: BuildingSummary[] = buildingRows.map((building) => ({
    id: building.id,
    name: building.name,
    rooms: roomsByBuilding.get(building.id) ?? [],
  }));
  return { buildings };
}

function emptyTypeCounts(): TypeCounts {
  return {
    free: 0,
    total: 0,
    inUse: 0,
    finishing: 0,
    doneAwaitingPickup: 0,
    broken: 0,
    unknown: 0,
  };
}

export function getRoomInfo(db: Db, roomId: string): RoomDbRow | null {
  const row = db
    .prepare(
      `SELECT r.id, r.building_id, b.name AS building_name, r.name, r.floor
       FROM rooms r JOIN buildings b ON b.id = r.building_id
       WHERE r.id = ?`,
    )
    .get(roomId) as RoomDbRow | undefined;
  return row ?? null;
}

export function getMachineRoomId(db: Db, machineId: string): string | null {
  const row = db.prepare('SELECT room_id FROM machines WHERE id = ?').get(machineId) as
    | { room_id: string }
    | undefined;
  return row?.room_id ?? null;
}

export function machineExists(db: Db, machineId: string): boolean {
  return Boolean(db.prepare('SELECT 1 AS ok FROM machines WHERE id = ?').get(machineId));
}

export function getMachineLookup(db: Db, machineId: string): MachineLookupResponse | null {
  const row = db
    .prepare(
      'SELECT id, room_id, type, label, cycle_minutes FROM machines WHERE id = ?',
    )
    .get(machineId) as
    | { id: string; room_id: string; type: MachineType; label: string; cycle_minutes: number }
    | undefined;
  if (!row) return null;
  return {
    id: row.id,
    roomId: row.room_id,
    type: row.type,
    label: row.label,
    cycleMinutes: row.cycle_minutes,
  };
}

export function roomExists(db: Db, roomId: string): boolean {
  return Boolean(db.prepare('SELECT 1 AS ok FROM rooms WHERE id = ?').get(roomId));
}

/**
 * Latest observation per (machine, source) among enabled sources only. The
 * resolver only ever needs the freshest row from each source; fetching one
 * row per source keeps every 20-second client poll cheap.
 */
function loadLatestObservations(
  db: Db,
  machines: readonly MachineRow[],
  options: StatusOptions,
): MachineObservation[] {
  const sources = [...new Set(options.enabledSources)];
  if (machines.length === 0 || sources.length === 0) return [];

  const machinePlaceholders = machines.map(() => '?').join(', ');
  const sourcePlaceholders = sources.map(() => '?').join(', ');
  const cutoff = new Date(options.now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();

  const rows = db
    .prepare(
      `SELECT machine_id, state, estimated_end_at, observed_at, source, confidence
       FROM (
         SELECT o.*,
                ROW_NUMBER() OVER (
                  PARTITION BY o.machine_id, o.source
                  ORDER BY o.observed_at DESC, o.confidence DESC, o.id DESC
                ) AS rn
         FROM observations o
         WHERE o.machine_id IN (${machinePlaceholders})
           AND o.source IN (${sourcePlaceholders})
           AND o.observed_at >= ?
       )
       WHERE rn = 1`,
    )
    .all(...machines.map((m) => m.id), ...sources, cutoff) as ObservationDbRow[];

  return rows.map((row) => ({
    machineId: row.machine_id,
    state: row.state,
    ...(row.estimated_end_at ? { estimatedEndAt: row.estimated_end_at } : {}),
    observedAt: row.observed_at,
    source: row.source,
    confidence: row.confidence,
  }));
}

const TYPE_ORDER: Record<MachineType, number> = { washer: 0, dryer: 1 };

/** Resolve one room's full status response, or null when the room is unknown. */
export function getRoomStatus(
  db: Db,
  roomId: string,
  options: StatusOptions,
): RoomStatusResponse | null {
  const room = getRoomInfo(db, roomId);
  if (!room) return null;

  const machineRows = db
    .prepare(
      `SELECT id, room_id, type, label, cycle_minutes, external_id, position_x, position_y
       FROM machines WHERE room_id = ? ORDER BY rowid`,
    )
    .all(roomId) as MachineDbRow[];
  const machines = machineRows.map(mapMachine);

  const observations = loadLatestObservations(db, machines, options);
  const resolved = resolveAll(machines, observations, {
    now: options.now,
    staleAfterSec: options.staleAfterSec,
    reportOverrideSec: options.reportOverrideSec,
    finishingThresholdSec: options.finishingThresholdSec,
    collectGraceSec: options.collectGraceSec,
  });

  const counts: Record<MachineType, TypeCounts> = {
    washer: emptyTypeCounts(),
    dryer: emptyTypeCounts(),
  };

  const views: MachineStatusView[] = machines.map((machine) => {
    const status: ResolvedStatus = resolved.get(machine.id) ?? {
      machineId: machine.id,
      state: 'unknown',
      estimatedEndAt: null,
      autoFreeAt: null,
      basis: 'none',
      source: null,
      lastUpdated: null,
      confidence: null,
    };
    const typeCounts = counts[machine.type];
    typeCounts.total += 1;
    switch (status.state) {
      case 'free':
        typeCounts.free += 1;
        break;
      case 'in_use':
        typeCounts.inUse += 1;
        break;
      case 'finishing':
        typeCounts.finishing += 1;
        break;
      case 'done_awaiting_pickup':
        typeCounts.doneAwaitingPickup += 1;
        break;
      case 'broken':
        typeCounts.broken += 1;
        break;
      case 'unknown':
        typeCounts.unknown += 1;
        break;
    }
    return {
      id: machine.id,
      label: machine.label,
      type: machine.type,
      cycleMinutes: machine.cycleMinutes,
      positionX: machine.positionX,
      positionY: machine.positionY,
      state: status.state,
      estimatedEndAt: status.estimatedEndAt,
      autoFreeAt: status.autoFreeAt,
      basis: status.basis,
      source: status.source,
      lastUpdated: status.lastUpdated,
      confidence: status.confidence,
    };
  });

  views.sort((a, b) => {
    const byType = TYPE_ORDER[a.type] - TYPE_ORDER[b.type];
    if (byType !== 0) return byType;
    if (a.positionY !== b.positionY) return a.positionY - b.positionY;
    if (a.positionX !== b.positionX) return a.positionX - b.positionX;
    return a.label.localeCompare(b.label, undefined, { numeric: true });
  });

  return {
    room: {
      id: room.id,
      buildingId: room.building_id,
      buildingName: room.building_name,
      name: room.name,
      floor: room.floor,
    },
    serverTime: options.now.toISOString(),
    machines: views,
    counts,
  };
}
