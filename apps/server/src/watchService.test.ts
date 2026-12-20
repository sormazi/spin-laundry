/**
 * WatchService tests: firing next_free and cycle_done watches exactly once,
 * payload contents, and waiting when no machine is free yet.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { ensureSeeded } from './seed.js';
import { openDatabase, insertObservations, type Db } from './db.js';
import type { MachineObservation, MachineType } from '@spin/shared';
import type { PushPayload, PushService } from './push.js';
import { WatchService, mapWatchRow, type WatchDbRow } from './watchService.js';
import { listAllMachines } from './statusService.js';

interface CapturedPush {
  deviceId: string;
  payload: PushPayload;
}

const apps: Db[] = [];
afterEach(() => {
  for (const db of apps.splice(0)) db.close();
});

function setup() {
  const db = openDatabase(':memory:');
  apps.push(db);
  ensureSeeded(db);
  const sent: CapturedPush[] = [];
  const push: PushService = {
    enabled: true,
    publicKey: 'test-public-key',
    async sendToDevice(_db, deviceId, payload) {
      sent.push({ deviceId, payload });
      return { sent: 1, removed: 0, failed: 0 };
    },
  };
  let now = new Date('2025-03-10T18:00:00.000Z');
  const watches = new WatchService({
    db,
    push,
    now: () => now,
    statusOptions: () => ({
      staleAfterSec: 600,
      reportOverrideSec: 600,
      finishingThresholdSec: 300,
      enabledSources: ['simulated'],
    }),
    logger: { warn: () => undefined, error: () => undefined },
  });
  return {
    db,
    sent,
    watches,
    setNow: (date: Date) => {
      now = date;
    },
    now: () => now,
  };
}

function machinesInRoom(db: Db, roomId: string, type: MachineType) {
  return listAllMachines(db).filter((m) => m.roomId === roomId && m.type === type);
}

function obs(
  machineId: string,
  state: MachineObservation['state'],
  observedAt: Date,
  estimatedEndAt?: Date,
  source = 'simulated',
): MachineObservation {
  return {
    machineId,
    state,
    ...(estimatedEndAt ? { estimatedEndAt: estimatedEndAt.toISOString() } : {}),
    observedAt: observedAt.toISOString(),
    source,
    confidence: 0.85,
  };
}

function insertWatch(
  db: Db,
  input: {
    id: string;
    deviceId?: string;
    kind: 'next_free' | 'cycle_done';
    roomId?: string;
    machineType?: MachineType;
    machineId?: string;
    createdAt: Date;
  },
): void {
  db.prepare(
    `INSERT INTO watches (id, device_id, room_id, machine_type, machine_id, kind, created_at, fired_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
  ).run(
    input.id,
    input.deviceId ?? 'device-1',
    input.kind === 'next_free' ? input.roomId ?? null : null,
    input.kind === 'next_free' ? input.machineType ?? null : null,
    input.kind === 'cycle_done' ? input.machineId ?? null : null,
    input.kind,
    input.createdAt.toISOString(),
  );
}

function readWatch(db: Db, id: string): WatchDbRow {
  return db.prepare('SELECT * FROM watches WHERE id = ?').get(id) as WatchDbRow;
}

describe('WatchService next_free', () => {
  it('fires only once a matching machine becomes free, then marks the watch fired', async () => {
    const { db, watches, sent, now, setNow } = setup();
    const roomId = '400-broome-laundry';
    const washers = machinesInRoom(db, roomId, 'washer');
    expect(washers).toHaveLength(6);

    // Everything is busy at first.
    insertObservations(
      db,
      washers.map((m) =>
        obs(m.id, 'in_use', now(), new Date(now().getTime() + 30 * 60_000)),
      ),
    );
    insertWatch(db, {
      id: 'watch-next-free',
      kind: 'next_free',
      roomId,
      machineType: 'washer',
      createdAt: now(),
    });

    expect(await watches.evaluateDue()).toEqual({ fired: 0, checked: 1 });
    expect(sent).toHaveLength(0);
    expect(readWatch(db, 'watch-next-free').fired_at).toBeNull();

    // A different type becoming free must not fire a washer watch.
    const dryers = machinesInRoom(db, roomId, 'dryer');
    insertObservations(db, [obs(dryers[0]!.id, 'free', now())]);
    expect((await watches.evaluateDue()).fired).toBe(0);

    // One washer frees up after the watch was created.
    setNow(new Date(now().getTime() + 60_000));
    insertObservations(db, [obs(washers[0]!.id, 'free', now())]);
    expect(await watches.evaluateDue()).toEqual({ fired: 1, checked: 1 });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.deviceId).toBe('device-1');
    expect(sent[0]!.payload).toMatchObject({
      title: 'A washer is free',
      url: `/#/room/${roomId}`,
    });
    expect(sent[0]!.payload.body).toContain('Laundry Room');
    expect(readWatch(db, 'watch-next-free').fired_at).toBe(now().toISOString());

    // Evaluating again does not double-notify.
    expect(await watches.evaluateDue()).toEqual({ fired: 0, checked: 0 });
    expect(sent).toHaveLength(1);
  });

  it('does not fire on a stale or finishing-only room', async () => {
    const { db, watches, sent, now } = setup();
    const washers = machinesInRoom(db, '400-broome-laundry', 'washer');
    // Ending in 2 minutes => resolver shows finishing, not free.
    insertObservations(
      db,
      washers.map((m) => obs(m.id, 'in_use', now(), new Date(now().getTime() + 2 * 60_000))),
    );
    insertWatch(db, {
      id: 'watch-finishing',
      kind: 'next_free',
      roomId: '400-broome-laundry',
      machineType: 'washer',
      createdAt: now(),
    });
    expect((await watches.evaluateDue()).fired).toBe(0);
    expect(sent).toHaveLength(0);
  });
});

describe('WatchService cycle_done', () => {
  it('waits for the watched machine to resolve free, then notifies once', async () => {
    const { db, watches, sent, now, setNow } = setup();
    const machine = machinesInRoom(db, '400-broome-laundry', 'washer')[0]!;
    insertWatch(db, {
      id: 'watch-cycle',
      deviceId: 'device-2',
      kind: 'cycle_done',
      machineId: machine.id,
      createdAt: now(),
    });

    // Finishing (2 minutes left) is still not done.
    insertObservations(
      db,
      [obs(machine.id, 'in_use', now(), new Date(now().getTime() + 2 * 60_000))],
    );
    expect((await watches.evaluateDue()).fired).toBe(0);
    expect(sent).toHaveLength(0);

    // Cycle ends -> source publishes free.
    setNow(new Date(now().getTime() + 3 * 60_000));
    insertObservations(db, [obs(machine.id, 'free', now())]);
    expect(await watches.evaluateDue()).toEqual({ fired: 1, checked: 1 });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.deviceId).toBe('device-2');
    expect(sent[0]!.payload.title).toBe('Your laundry is done');
    expect(sent[0]!.payload.body).toContain(machine.label);
    expect(sent[0]!.payload.url).toBe('/#/room/400-broome-laundry');
    expect(readWatch(db, 'watch-cycle').fired_at).toBe(now().toISOString());

    expect((await watches.evaluateDue()).fired).toBe(0);
    expect(sent).toHaveLength(1);
  });

  it('fires a started-report cycle_done watch when the report override expires and automation frees the machine', async () => {
    const { db, watches, sent, now, setNow } = setup();
    const machine = machinesInRoom(db, '400-broome-laundry', 'washer')[0]!;
    insertWatch(db, {
      id: 'watch-report-cycle',
      kind: 'cycle_done',
      machineId: machine.id,
      createdAt: now(),
    });

    // A started report is active from t=0 until t=35m. Simulated says free at t=0.
    const created = now();
    insertObservations(db, [
      obs(machine.id, 'free', created),
      {
        machineId: machine.id,
        state: 'in_use',
        estimatedEndAt: new Date(created.getTime() + 35 * 60_000).toISOString(),
        observedAt: created.toISOString(),
        source: 'report',
        confidence: 0.9,
      },
    ]);

    // During the report override the machine is in_use, so the watch waits.
    setNow(new Date(created.getTime() + 20 * 60_000));
    expect((await watches.evaluateDue()).fired).toBe(0);

    // After the estimated end, the report override expires and the fresh
    // automated free observation wins.
    setNow(new Date(created.getTime() + 36 * 60_000));
    insertObservations(db, [obs(machine.id, 'free', now())]);
    expect((await watches.evaluateDue()).fired).toBe(1);
    expect(sent[0]!.payload.title).toBe('Your laundry is done');
  });
});

describe('mapWatchRow', () => {
  it('maps snake_case DB rows to camelCase API objects', () => {
    expect(
      mapWatchRow({
        id: 'w1',
        device_id: 'd1',
        room_id: 'r1',
        machine_type: 'washer',
        machine_id: null,
        kind: 'next_free',
        created_at: '2025-01-01T00:00:00.000Z',
        fired_at: null,
      }),
    ).toEqual({
      id: 'w1',
      deviceId: 'd1',
      kind: 'next_free',
      roomId: 'r1',
      machineType: 'washer',
      machineId: null,
      createdAt: '2025-01-01T00:00:00.000Z',
      firedAt: null,
    });
  });
});
