/**
 * WatchService tests: firing next_free, cycle_done, and collect_nudge watches
 * exactly once, payload contents and deep links, timer-end behaviour, and
 * respecting a collected report.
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
      collectGraceSec: 600,
      enabledSources: ['simulated', 'report'],
    }),
    collectNudgeMin: 10,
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
    kind: 'next_free' | 'cycle_done' | 'collect_nudge';
    roomId?: string;
    machineType?: MachineType;
    machineId?: string;
    dueAt?: Date;
    createdAt: Date;
  },
): void {
  db.prepare(
    `INSERT INTO watches
       (id, device_id, room_id, machine_type, machine_id, kind, due_at, created_at, fired_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
  ).run(
    input.id,
    input.deviceId ?? 'device-1',
    input.kind === 'next_free' ? input.roomId ?? null : null,
    input.kind === 'next_free' ? input.machineType ?? null : null,
    input.kind === 'next_free' ? null : input.machineId ?? null,
    input.kind,
    input.dueAt ? input.dueAt.toISOString() : null,
    input.createdAt.toISOString(),
  );
}

function insertReport(
  db: Db,
  input: { id: string; machineId: string; kind: string; createdAt: Date; cycleMinutes?: number },
): void {
  db.prepare(
    `INSERT INTO reports (id, machine_id, device_id, kind, cycle_minutes, created_at)
     VALUES (?, ?, 'device-1', ?, ?, ?)`,
  ).run(
    input.id,
    input.machineId,
    input.kind,
    input.cycleMinutes ?? null,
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
      url: `/r/${roomId}`,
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

  it('waits through done_awaiting_pickup and fires when the timer auto-frees after grace', async () => {
    const { db, watches, sent, now, setNow } = setup();
    const machine = machinesInRoom(db, '400-broome-laundry', 'washer')[0]!;
    const started = now();
    insertObservations(db, [
      obs(machine.id, 'in_use', started, new Date(started.getTime() + 60 * 60_000), 'report'),
    ]);
    insertWatch(db, {
      id: 'watch-grace-free',
      kind: 'next_free',
      roomId: '400-broome-laundry',
      machineType: 'washer',
      createdAt: started,
    });

    // Cycle ends: awaiting pickup is not free yet.
    setNow(new Date(started.getTime() + 60 * 60_000));
    expect((await watches.evaluateDue()).fired).toBe(0);
    expect(sent).toHaveLength(0);

    // Grace period ends: resolver flips to free and the watch fires.
    setNow(new Date(started.getTime() + 70 * 60_000 + 1000));
    expect(await watches.evaluateDue()).toEqual({ fired: 1, checked: 1 });
    expect(sent[0]!.payload.title).toBe('A washer is free');
    expect(sent[0]!.payload.url).toBe('/r/400-broome-laundry');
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
    expect(sent[0]!.payload.title).toBe('Your cycle is done');
    expect(sent[0]!.payload.body).toContain(machine.label);
    expect(sent[0]!.payload.url).toBe(`/m/${machine.id}`);
    expect(readWatch(db, 'watch-cycle').fired_at).toBe(now().toISOString());

    // The follow-up collect nudge exists but is neither due nor re-firing cycle_done.
    expect(await watches.evaluateDue()).toEqual({ fired: 0, checked: 1 });
    expect(sent).toHaveLength(1);
  });

  it('fires at timer end (done_awaiting_pickup) and schedules the collect nudge', async () => {
    const { db, watches, sent, now, setNow } = setup();
    const machine = machinesInRoom(db, '400-broome-laundry', 'washer')[0]!;
    const started = now();
    const end = new Date(started.getTime() + 60 * 60_000);
    insertObservations(db, [obs(machine.id, 'in_use', started, end, 'report')]);
    insertReport(db, {
      id: 'report-started',
      machineId: machine.id,
      kind: 'started',
      createdAt: started,
      cycleMinutes: 60,
    });
    insertWatch(db, {
      id: 'watch-timer-done',
      deviceId: 'device-2',
      kind: 'cycle_done',
      machineId: machine.id,
      createdAt: started,
    });

    expect((await watches.evaluateDue()).fired).toBe(0);

    // Timer elapses: state becomes done_awaiting_pickup and cycle_done fires.
    setNow(end);
    expect(await watches.evaluateDue()).toEqual({ fired: 1, checked: 1 });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.payload).toMatchObject({
      title: 'Your cycle is done',
      url: `/m/${machine.id}`,
    });

    const nudge = db
      .prepare(`SELECT * FROM watches WHERE kind = 'collect_nudge'`)
      .get() as WatchDbRow;
    expect(nudge).toMatchObject({
      machine_id: machine.id,
      device_id: 'device-2',
      room_id: null,
      machine_type: null,
      due_at: new Date(end.getTime() + 10 * 60_000).toISOString(),
      fired_at: null,
    });

    // One second before the nudge is due nothing fires.
    setNow(new Date(end.getTime() + 10 * 60_000 - 1000));
    expect(await watches.evaluateDue()).toEqual({ fired: 0, checked: 1 });
    expect(sent).toHaveLength(1);

    // COLLECT_NUDGE_MIN after done the nudge fires (machine still not collected).
    setNow(new Date(end.getTime() + 10 * 60_000));
    expect(await watches.evaluateDue()).toEqual({ fired: 1, checked: 1 });
    expect(sent).toHaveLength(2);
    expect(sent[1]!.deviceId).toBe('device-2');
    expect(sent[1]!.payload).toMatchObject({
      title: 'Collect your laundry',
      url: `/m/${machine.id}`,
    });
    expect(sent[1]!.payload.body).toContain(machine.label);
    expect(nudge.id).toBeTruthy();
    expect(readWatch(db, nudge.id).fired_at).toBe(now().toISOString());

    // Single-fire: evaluating again does nothing.
    expect(await watches.evaluateDue()).toEqual({ fired: 0, checked: 0 });
  });

  it('skips the collect nudge when someone marks the machine collected', async () => {
    const { db, watches, sent, now, setNow } = setup();
    const machine = machinesInRoom(db, '400-broome-laundry', 'washer')[0]!;
    const started = now();
    const end = new Date(started.getTime() + 60 * 60_000);
    insertObservations(db, [obs(machine.id, 'in_use', started, end, 'report')]);
    insertReport(db, {
      id: 'report-started-2',
      machineId: machine.id,
      kind: 'started',
      createdAt: started,
      cycleMinutes: 60,
    });
    insertWatch(db, {
      id: 'watch-timer-collected',
      kind: 'cycle_done',
      machineId: machine.id,
      createdAt: started,
    });

    setNow(end);
    expect((await watches.evaluateDue()).fired).toBe(1);
    expect(sent).toHaveLength(1);

    // Someone taps "Collected" two minutes after the cycle ends.
    setNow(new Date(end.getTime() + 2 * 60_000));
    insertReport(db, {
      id: 'report-collected',
      machineId: machine.id,
      kind: 'collected',
      createdAt: now(),
    });
    insertObservations(db, [obs(machine.id, 'free', now(), undefined, 'report')]);

    // At nudge time the watched machine was collected, so no nudge is sent.
    setNow(new Date(end.getTime() + 10 * 60_000));
    expect(await watches.evaluateDue()).toEqual({ fired: 0, checked: 1 });
    expect(sent).toHaveLength(1);
    const nudge = db
      .prepare(`SELECT * FROM watches WHERE kind = 'collect_nudge'`)
      .get() as WatchDbRow;
    expect(nudge.fired_at).toBe(now().toISOString());
  });

  it('fires a started-report cycle_done watch at the timer end instead of waiting for free', async () => {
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

    // At the estimated end the machine awaits pickup and the watch fires.
    setNow(new Date(created.getTime() + 35 * 60_000));
    expect((await watches.evaluateDue()).fired).toBe(1);
    expect(sent[0]!.payload.title).toBe('Your cycle is done');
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
        due_at: null,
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
