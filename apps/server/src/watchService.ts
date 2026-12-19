/**
 * Watch evaluation: fires "notify me when a washer/dryer is free" and
 * "notify me when my cycle is done" watches after new status is polled.
 * Watches are claimed atomically (fired_at) before sending so concurrent
 * evaluations cannot double-notify.
 */

import type { MachineType, WatchKind } from '@spin/shared';
import type { Db } from './db.js';
import type { PushPayload, PushService } from './push.js';
import {
  getMachineRoomId,
  getRoomStatus,
  type ResolvedStatusOptions,
} from './statusService.js';

export interface WatchDbRow {
  id: string;
  device_id: string;
  room_id: string | null;
  machine_type: MachineType | null;
  machine_id: string | null;
  kind: WatchKind;
  created_at: string;
  fired_at: string | null;
}

export interface WatchDbRowView {
  id: string;
  deviceId: string;
  kind: WatchKind;
  roomId: string | null;
  machineType: MachineType | null;
  machineId: string | null;
  createdAt: string;
  firedAt: string | null;
}

export function mapWatchRow(row: WatchDbRow): WatchDbRowView {
  return {
    id: row.id,
    deviceId: row.device_id,
    kind: row.kind,
    roomId: row.room_id,
    machineType: row.machine_type,
    machineId: row.machine_id,
    createdAt: row.created_at,
    firedAt: row.fired_at,
  };
}

export interface WatchServiceOptions {
  db: Db;
  push: PushService;
  now: () => Date;
  statusOptions: () => ResolvedStatusOptions;
  logger?: Pick<Console, 'warn' | 'error'>;
}

export class WatchService {
  private readonly db: Db;
  private readonly push: PushService;
  private readonly now: () => Date;
  private readonly statusOptions: () => ResolvedStatusOptions;
  private readonly logger: Pick<Console, 'warn' | 'error'>;

  constructor(options: WatchServiceOptions) {
    this.db = options.db;
    this.push = options.push;
    this.now = options.now;
    this.statusOptions = options.statusOptions;
    this.logger = options.logger ?? console;
  }

  private buildPayload(watch: WatchDbRow): PushPayload | null {
    const now = this.now();
    const options = { ...this.statusOptions(), now };

    if (watch.kind === 'next_free') {
      if (!watch.room_id || !watch.machine_type) return null;
      const status = getRoomStatus(this.db, watch.room_id, options);
      if (!status) return null;
      if (status.counts[watch.machine_type].free <= 0) return null;
      return {
        title: `A ${watch.machine_type} is free`,
        body: `${status.room.buildingName} · ${status.room.name} has a free ${watch.machine_type}. Go grab it!`,
        url: `/#/room/${encodeURIComponent(watch.room_id)}`,
        tag: `spin-watch-${watch.id}`,
      };
    }

    // cycle_done: fire once the watched machine resolves to free.
    if (!watch.machine_id) return null;
    const roomId = getMachineRoomId(this.db, watch.machine_id);
    if (!roomId) return null;
    const status = getRoomStatus(this.db, roomId, options);
    if (!status) return null;
    const machine = status.machines.find((m) => m.id === watch.machine_id);
    if (!machine || machine.state !== 'free') return null;
    return {
      title: 'Your laundry is done',
      body: `${machine.label} in ${status.room.name} is free.`,
      url: `/#/room/${encodeURIComponent(roomId)}`,
      tag: `spin-watch-${watch.id}`,
    };
  }

  /** Evaluate all unfired watches. Never throws; returns how many fired. */
  async evaluateDue(): Promise<{ fired: number; checked: number }> {
    let watches: WatchDbRow[];
    try {
      watches = this.db
        .prepare('SELECT * FROM watches WHERE fired_at IS NULL ORDER BY created_at ASC, rowid ASC')
        .all() as WatchDbRow[];
    } catch (error) {
      this.logger.error('[watches] could not load watches:', error);
      return { fired: 0, checked: 0 };
    }

    let fired = 0;
    for (const watch of watches) {
      try {
        const payload = this.buildPayload(watch);
        if (!payload) continue;

        // Claim first: only one evaluator can transition fired_at NULL -> now.
        const claimed = this.db
          .prepare('UPDATE watches SET fired_at = ? WHERE id = ? AND fired_at IS NULL')
          .run(this.now().toISOString(), watch.id);
        if (claimed.changes === 0) continue;
        fired += 1;

        const result = await this.push.sendToDevice(this.db, watch.device_id, payload);
        if (result.failed > 0) {
          this.logger.warn(
            `[watches] watch ${watch.id} fired but ${result.failed} push subscription(s) failed`,
          );
        }
      } catch (error) {
        this.logger.error(`[watches] failed while evaluating watch ${watch.id}:`, error);
      }
    }

    return { fired, checked: watches.length };
  }
}
