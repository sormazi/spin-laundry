/**
 * Watch evaluation: fires "notify me when a washer/dryer is free" and
 * "notify me when my cycle is done" watches after new status is polled, and
 * schedules a one-shot "collect your laundry" nudge after a cycle finishes.
 * Watches are claimed atomically (fired_at) before sending so concurrent
 * evaluations cannot double-notify.
 */

import crypto from 'node:crypto';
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
  due_at: string | null;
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
  /** Minutes after cycle end before an uncollected load gets a nudge. */
  collectNudgeMin?: number;
  logger?: Pick<Console, 'warn' | 'error'>;
}

type WatchDecision =
  | { action: 'fire'; payload: PushPayload; nudgeDueAtMs?: number }
  | { action: 'cancel' }
  | null;

export class WatchService {
  private readonly db: Db;
  private readonly push: PushService;
  private readonly now: () => Date;
  private readonly statusOptions: () => ResolvedStatusOptions;
  private readonly collectNudgeMin: number;
  private readonly logger: Pick<Console, 'warn' | 'error'>;

  constructor(options: WatchServiceOptions) {
    this.db = options.db;
    this.push = options.push;
    this.now = options.now;
    this.statusOptions = options.statusOptions;
    this.collectNudgeMin = options.collectNudgeMin ?? 10;
    this.logger = options.logger ?? console;
  }

  private latestReportKind(machineId: string): string | null {
    const row = this.db
      .prepare(
        `SELECT kind FROM reports
         WHERE machine_id = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(machineId) as { kind: string } | undefined;
    return row?.kind ?? null;
  }

  private buildDecision(watch: WatchDbRow): WatchDecision {
    const now = this.now();
    const nowMs = now.getTime();
    const options = { ...this.statusOptions(), now };

    if (watch.kind === 'next_free') {
      if (!watch.room_id || !watch.machine_type) return null;
      const status = getRoomStatus(this.db, watch.room_id, options);
      if (!status) return null;
      if (status.counts[watch.machine_type].free <= 0) return null;
      return {
        action: 'fire',
        payload: {
          title: `A ${watch.machine_type} is free`,
          body: `${status.room.buildingName} · ${status.room.name} has a free ${watch.machine_type}. Go grab it!`,
          url: `/r/${encodeURIComponent(watch.room_id)}`,
          tag: `spin-watch-${watch.id}`,
        },
      };
    }

    if (!watch.machine_id) return null;
    const roomId = getMachineRoomId(this.db, watch.machine_id);
    if (!roomId) return null;
    const status = getRoomStatus(this.db, roomId, options);
    if (!status) return null;
    const machine = status.machines.find((m) => m.id === watch.machine_id);
    if (!machine) return null;

    if (watch.kind === 'cycle_done') {
      // Fires at timer end (done_awaiting_pickup) or as soon as it resolves free.
      if (machine.state !== 'done_awaiting_pickup' && machine.state !== 'free') return null;
      const endMs = machine.estimatedEndAt ? Date.parse(machine.estimatedEndAt) : Number.NaN;
      const doneBaseMs = Number.isFinite(endMs) ? endMs : nowMs;
      return {
        action: 'fire',
        payload: {
          title: 'Your cycle is done',
          body: `${machine.label} in ${status.room.name} is done. Pick it up to free the machine.`,
          url: `/m/${encodeURIComponent(watch.machine_id)}`,
          tag: `spin-watch-${watch.id}`,
        },
        nudgeDueAtMs: doneBaseMs + this.collectNudgeMin * 60_000,
      };
    }

    // collect_nudge: fire COLLECT_NUDGE_MIN after done unless someone marked
    // the machine collected/free in the meantime.
    const dueMs = watch.due_at ? Date.parse(watch.due_at) : Number.NaN;
    if (!Number.isFinite(dueMs)) return { action: 'cancel' };
    if (nowMs < dueMs) return null;

    const reportKind = this.latestReportKind(watch.machine_id);
    const markedCollected = reportKind === 'collected' || reportKind === 'fixed';
    if (markedCollected) return { action: 'cancel' };

    if (machine.state === 'free' || machine.state === 'done_awaiting_pickup') {
      return {
        action: 'fire',
        payload: {
          title: 'Collect your laundry',
          body: `${machine.label} in ${status.room.name} is still waiting for pickup.`,
          url: `/m/${encodeURIComponent(watch.machine_id)}`,
          tag: `spin-watch-${watch.id}`,
        },
      };
    }
    return { action: 'cancel' };
  }

  private createCollectNudge(watch: WatchDbRow, dueAtMs: number): void {
    if (!watch.machine_id) return;
    const existing = this.db
      .prepare(
        `SELECT 1 AS ok FROM watches
         WHERE device_id = ? AND machine_id = ? AND kind = 'collect_nudge' AND fired_at IS NULL`,
      )
      .get(watch.device_id, watch.machine_id);
    if (existing) return;
    this.db
      .prepare(
        `INSERT INTO watches
           (id, device_id, room_id, machine_type, machine_id, kind, due_at, created_at, fired_at)
         VALUES (?, ?, NULL, NULL, ?, 'collect_nudge', ?, ?, NULL)`,
      )
      .run(
        crypto.randomUUID(),
        watch.device_id,
        watch.machine_id,
        new Date(dueAtMs).toISOString(),
        this.now().toISOString(),
      );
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
        const decision = this.buildDecision(watch);
        if (!decision) continue;

        // Claim first: only one evaluator can transition fired_at NULL -> now.
        const claimed = this.db
          .prepare('UPDATE watches SET fired_at = ? WHERE id = ? AND fired_at IS NULL')
          .run(this.now().toISOString(), watch.id);
        if (claimed.changes === 0) continue;

        if (decision.action === 'cancel') continue;

        fired += 1;
        if (watch.kind === 'cycle_done' && decision.nudgeDueAtMs !== undefined) {
          this.createCollectNudge(watch, decision.nudgeDueAtMs);
        }

        const result = await this.push.sendToDevice(this.db, watch.device_id, decision.payload);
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
