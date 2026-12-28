/**
 * HTTP API tests via Fastify inject: seeded buildings/status, unknown-source
 * health (Hercules without env), report overrides, report rate limits, watch
 * CRUD, push subscriptions, config, and validation errors.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import * as webpush from 'web-push';
import type { RoomStatusResponse, SourceHealth } from '@spin/shared';
import { buildApp } from './app.js';
import { parseEnv, type Env } from './env.js';

const DEVICE_A = '11111111-1111-4111-8111-111111111111';
const DEVICE_B = '22222222-2222-4222-8222-222222222222';
const DEVICE_C = '33333333-3333-4333-8333-333333333333';
const ROOM = '400-broome-laundry';
const MACHINE = '400-broome-laundry-w26';

const openApps: FastifyInstance[] = [];
afterEach(async () => {
  for (const app of openApps.splice(0)) await app.close();
});

function makeEnv(raw: Record<string, string | undefined> = {}): Env {
  return parseEnv({
    DATABASE_PATH: ':memory:',
    REPORT_RATE_LIMIT_PER_DEVICE: '100',
    REPORT_RATE_LIMIT_PER_IP: '100',
    ...raw,
  });
}

async function makeApp(
  raw: Record<string, string | undefined> = {},
  options: { now?: () => Date; startPoller?: boolean } = {},
): Promise<FastifyInstance> {
  const app = await buildApp({
    env: makeEnv(raw),
    startPoller: options.startPoller ?? false,
    serveWeb: false,
    contextOptions: { now: options.now },
    logger: false,
  });
  openApps.push(app);
  return app;
}

function deviceHeaders(deviceId: string = DEVICE_A) {
  return { 'x-device-id': deviceId };
}

async function getRoom(app: FastifyInstance, roomId: string = ROOM): Promise<RoomStatusResponse> {
  const response = await app.inject({ method: 'GET', url: `/api/rooms/${roomId}/status` });
  expect(response.statusCode).toBe(200);
  return response.json<RoomStatusResponse>();
}

describe('health, buildings, and room status', () => {
  it('reports enabled sources, last poll results, and DB health', async () => {
    const app = await makeApp();
    const before = await app.inject({ method: 'GET', url: '/api/health' });
    expect(before.statusCode).toBe(200);
    const beforeBody = before.json();
    expect(beforeBody).toMatchObject({
      ok: true,
      db: 'ok',
      enabledSources: ['report'],
      lastPollAt: null,
    });
    expect(beforeBody.sources.map((s: SourceHealth) => [s.name, s.lastResult])).toEqual([
      ['report', 'never'],
    ]);

    await app.spin.poller.pollDue();
    const after = await app.inject({ method: 'GET', url: '/api/health' });
    const body = after.json();
    expect(body.lastPollAt).not.toBeNull();
    const report = body.sources.find((s: SourceHealth) => s.name === 'report');
    expect(report).toMatchObject({
      enabled: true,
      lastResult: 'ok',
      observationCount: 0,
      consecutiveFailures: 0,
      lastError: null,
    });
  });

  it('keeps simulated available as an explicit local demo source', async () => {
    const app = await makeApp({ STATUS_SOURCES: 'simulated,report' });
    await app.spin.poller.pollDue();
    const health = (await app.inject({ method: 'GET', url: '/api/health' })).json();
    expect(health.enabledSources).toEqual(['simulated', 'report']);
    const simulated = health.sources.find((s: SourceHealth) => s.name === 'simulated');
    expect(simulated).toMatchObject({
      enabled: true,
      lastResult: 'ok',
      observationCount: 12,
      consecutiveFailures: 0,
      lastError: null,
    });
  });

  it('returns seeded buildings with their rooms and machine counts', async () => {
    const app = await makeApp();
    const response = await app.inject({ method: 'GET', url: '/api/buildings' });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.buildings).toHaveLength(1);
    const roomCount = body.buildings.reduce(
      (sum: number, b: { rooms: unknown[] }) => sum + b.rooms.length,
      0,
    );
    expect(roomCount).toBe(1);
    const garden = body.buildings
      .flatMap((b: { rooms: { id: string }[] }) => b.rooms)
      .find((r: { id: string }) => r.id === ROOM);
    expect(garden).toEqual({
      id: ROOM,
      buildingId: '400-broome-street',
      name: 'Laundry Room',
      floor: 'B1',
      washerCount: 6,
      dryerCount: 6,
    });
  });

  it('returns resolved machines and per-type counts after polling simulated data', async () => {
    const app = await makeApp({ STATUS_SOURCES: 'simulated,report' });
    await app.spin.poller.pollDue();
    const status = await getRoom(app);
    expect(status.room).toEqual({
      id: ROOM,
      buildingId: '400-broome-street',
      buildingName: '400 Broome Street',
      name: 'Laundry Room',
      floor: 'B1',
    });
    expect(status.machines).toHaveLength(12);
    expect(status.serverTime).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    for (const machine of status.machines) {
      expect(machine.source).toBe('simulated');
      expect(machine.state).not.toBe('unknown');
      expect(machine.lastUpdated).not.toBeNull();
      expect(machine.basis).not.toBe('none');
      if (machine.state === 'in_use' || machine.state === 'finishing') {
        expect(machine.estimatedEndAt).not.toBeNull();
      }
    }
    expect(status.machines.filter((m) => m.type === 'washer')).toHaveLength(6);
    expect(status.machines.filter((m) => m.type === 'dryer')).toHaveLength(6);
    for (const type of ['washer', 'dryer'] as const) {
      const counts = status.counts[type];
      expect(counts.total).toBe(6);
      expect(
        counts.free +
          counts.inUse +
          counts.finishing +
          counts.doneAwaitingPickup +
          counts.broken +
          counts.unknown,
      ).toBe(6);
    }
    // Washers are ordered before dryers and by grid position within each type.
    expect(status.machines.slice(0, 6).every((m) => m.type === 'washer')).toBe(true);
    expect(status.machines.slice(6).every((m) => m.type === 'dryer')).toBe(true);
  });

  it('returns 404 for an unknown room', async () => {
    const app = await makeApp();
    const response = await app.inject({ method: 'GET', url: '/api/rooms/nope/status' });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ error: 'room_not_found' });
  });
});

describe('STATUS_SOURCES=hercules with no Hercules env', () => {
  it('runs normally, polls successfully with zero observations, and shows machines as unknown', async () => {
    const app = await makeApp({ STATUS_SOURCES: 'hercules' });
    const results = await app.spin.poller.pollDue();
    expect(results).toEqual({ hercules: true });

    const health = (await app.inject({ method: 'GET', url: '/api/health' })).json();
    expect(health.ok).toBe(true);
    expect(health.enabledSources).toEqual(['hercules']);
    expect(health.sources).toHaveLength(1);
    expect(health.sources[0]).toMatchObject({
      name: 'hercules',
      lastResult: 'ok',
      lastError: null,
      observationCount: 0,
      consecutiveFailures: 0,
    });

    const status = await getRoom(app);
    expect(status.machines).toHaveLength(12);
    for (const machine of status.machines) {
      expect(machine).toMatchObject({
        state: 'unknown',
        estimatedEndAt: null,
        source: null,
        lastUpdated: null,
        confidence: null,
      });
    }
    expect(status.counts.washer).toMatchObject({ free: 0, total: 6, unknown: 6 });
    expect(status.counts.dryer).toMatchObject({ free: 0, total: 6, unknown: 6 });
  });

  it('ignores simulated history when simulated is disabled', async () => {
    const app = await makeApp({ STATUS_SOURCES: 'hercules' });
    // Insert a fresh simulated free observation for one machine directly.
    const nowIso = new Date().toISOString();
    app.spin.db
      .prepare(
        `INSERT INTO observations (machine_id, state, estimated_end_at, observed_at, source, confidence)
         VALUES (?, 'free', NULL, ?, 'simulated', 0.9)`,
      )
      .run(MACHINE, nowIso);
    const status = await getRoom(app);
    expect(status.machines.find((m) => m.id === MACHINE)?.state).toBe('unknown');
  });
});

describe('student reports', () => {
  it('applies a broken report immediately, then lets it expire after the override window', async () => {
    let current = new Date('2025-03-12T18:00:00.000Z');
    const app = await makeApp(
      { STATUS_SOURCES: 'simulated,report', REPORT_RATE_LIMIT_PER_DEVICE: '100' },
      { now: () => current },
    );
    await app.spin.poller.pollDue();
    const before = await getRoom(app);
    const targetBefore = before.machines.find((m) => m.id === MACHINE)!;
    expect(targetBefore.source).toBe('simulated');

    const response = await app.inject({
      method: 'POST',
      url: `/api/machines/${MACHINE}/reports`,
      headers: deviceHeaders(),
      payload: { kind: 'broken' },
    });
    expect(response.statusCode).toBe(201);
    const body = response.json();
    expect(body.applied).toBe(true);
    expect(body.report).toMatchObject({
      machineId: MACHINE,
      deviceId: DEVICE_A,
      kind: 'broken',
      createdAt: current.toISOString(),
    });

    const during = await getRoom(app);
    const targetDuring = during.machines.find((m) => m.id === MACHINE)!;
    expect(targetDuring).toMatchObject({
      state: 'broken',
      source: 'report',
      lastUpdated: current.toISOString(),
      estimatedEndAt: null,
    });
    expect(during.counts.washer.broken).toBeGreaterThanOrEqual(1);

    // After 10 minutes the report override has expired. Poll fresh simulated
    // data and confirm simulated wins again.
    current = new Date(current.getTime() + 10 * 60_000 + 1000);
    await app.spin.poller.pollDue();
    const after = await getRoom(app);
    const targetAfter = after.machines.find((m) => m.id === MACHINE)!;
    expect(targetAfter.source).toBe('simulated');
    expect(targetAfter.state).not.toBe('unknown');
  });

  it('starts a countdown for "I just started this" and turns finishing near the end', async () => {
    let current = new Date('2025-03-12T18:00:00.000Z');
    const app = await makeApp(
      { STATUS_SOURCES: 'simulated,report' },
      { now: () => current },
    );
    await app.spin.poller.pollDue();

    // 400-broome-laundry-w26 is a 60-minute washer in the seed file.
    const response = await app.inject({
      method: 'POST',
      url: `/api/machines/${MACHINE}/reports`,
      headers: deviceHeaders(),
      payload: { kind: 'started' },
    });
    expect(response.statusCode).toBe(201);
    expect(response.json().applied).toBe(true);

    const started = await getRoom(app);
    const machine = started.machines.find((m) => m.id === MACHINE)!;
    expect(machine).toMatchObject({
      state: 'in_use',
      source: 'report',
      estimatedEndAt: '2025-03-12T19:00:00.000Z',
    });

    // 56 minutes later, 4 minutes remain: still the report override, shown as finishing.
    current = new Date('2025-03-12T18:56:00.000Z');
    const finishing = await getRoom(app);
    const targetFinishing = finishing.machines.find((m) => m.id === MACHINE)!;
    expect(targetFinishing.state).toBe('finishing');
    expect(targetFinishing.source).toBe('report');
    expect(targetFinishing.estimatedEndAt).toBe('2025-03-12T19:00:00.000Z');

    // At the estimated end the machine awaits pickup (timer still owns it).
    current = new Date('2025-03-12T19:01:00.000Z');
    const awaiting = await getRoom(app);
    const targetAwaiting = awaiting.machines.find((m) => m.id === MACHINE)!;
    expect(targetAwaiting).toMatchObject({
      state: 'done_awaiting_pickup',
      source: 'report',
      basis: 'timer',
      autoFreeAt: '2025-03-12T19:10:00.000Z',
    });

    // After the 10-minute grace period the timer frees the machine automatically.
    current = new Date('2025-03-12T19:10:01.000Z');
    await app.spin.poller.pollDue();
    const after = await getRoom(app);
    const targetAfter = after.machines.find((m) => m.id === MACHINE)!;
    expect(targetAfter).toMatchObject({
      state: 'free',
      source: 'report',
      basis: 'timer',
    });
  });

  it('honours cycleMinutes on a started report and accepts the collected kind', async () => {
    let current = new Date('2025-03-12T18:00:00.000Z');
    const app = await makeApp({ STATUS_SOURCES: 'report' }, { now: () => current });
    const started = await app.inject({
      method: 'POST',
      url: `/api/machines/${MACHINE}/reports`,
      headers: deviceHeaders(),
      payload: { kind: 'started', cycleMinutes: 30 },
    });
    expect(started.statusCode).toBe(201);
    expect(started.json().report.cycleMinutes).toBe(30);
    const during = await getRoom(app);
    expect(during.machines.find((m) => m.id === MACHINE)).toMatchObject({
      state: 'in_use',
      estimatedEndAt: '2025-03-12T18:30:00.000Z',
      basis: 'timer',
    });

    current = new Date('2025-03-12T18:31:00.000Z');
    const awaiting = await getRoom(app);
    expect(awaiting.machines.find((m) => m.id === MACHINE)).toMatchObject({
      state: 'done_awaiting_pickup',
      autoFreeAt: '2025-03-12T18:40:00.000Z',
    });

    const collected = await app.inject({
      method: 'POST',
      url: `/api/machines/${MACHINE}/reports`,
      headers: deviceHeaders(),
      payload: { kind: 'collected' },
    });
    expect(collected.statusCode).toBe(201);
    const cleared = await getRoom(app);
    expect(cleared.machines.find((m) => m.id === MACHINE)).toMatchObject({
      state: 'free',
      source: 'report',
      estimatedEndAt: null,
    });
  });

  it('looks up a machine room for deep links', async () => {
    const app = await makeApp();
    const response = await app.inject({ method: 'GET', url: `/api/machines/${MACHINE}` });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      id: MACHINE,
      roomId: ROOM,
      type: 'washer',
      label: 'W26',
      cycleMinutes: 60,
    });
    const missing = await app.inject({ method: 'GET', url: '/api/machines/nope' });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ error: 'machine_not_found' });
  });

  it('records reports but does not apply them when the report source is disabled', async () => {
    const app = await makeApp({ STATUS_SOURCES: 'simulated' });
    await app.spin.poller.pollDue();
    const response = await app.inject({
      method: 'POST',
      url: `/api/machines/${MACHINE}/reports`,
      headers: deviceHeaders(),
      payload: { kind: 'broken' },
    });
    expect(response.statusCode).toBe(201);
    expect(response.json().applied).toBe(false);
    const row = app.spin.db.prepare('SELECT COUNT(*) AS count FROM reports').get() as { count: number };
    expect(row.count).toBe(1);
    const status = await getRoom(app);
    const target = status.machines.find((m) => m.id === MACHINE)!;
    expect(target.source).toBe('simulated');
  });

  it('rate-limits reports per device with 429 and Retry-After', async () => {
    let current = new Date('2025-03-12T18:00:00.000Z');
    const app = await makeApp(
      {
        REPORT_RATE_LIMIT_PER_DEVICE: '2',
        REPORT_RATE_LIMIT_PER_IP: '100',
        REPORT_RATE_WINDOW_SEC: '30',
      },
      { now: () => current },
    );
    const send = (deviceId: string) =>
      app.inject({
        method: 'POST',
        url: `/api/machines/${MACHINE}/reports`,
        headers: deviceHeaders(deviceId),
        payload: { kind: 'wrong' },
      });

    expect((await send(DEVICE_A)).statusCode).toBe(201);
    current = new Date(current.getTime() + 10_000);
    expect((await send(DEVICE_A)).statusCode).toBe(201);
    current = new Date(current.getTime() + 10_000);
    const limited = await send(DEVICE_A);
    expect(limited.statusCode).toBe(429);
    expect(limited.headers['retry-after']).toBe('10');
    expect(limited.json()).toMatchObject({
      error: 'rate_limited',
      scope: 'device',
      retryAfterSec: 10,
    });

    // Another device works, and the window slides so device A can post again.
    expect((await send(DEVICE_B)).statusCode).toBe(201);
    current = new Date(current.getTime() + 10_000);
    expect((await send(DEVICE_A)).statusCode).toBe(201);
  });

  it('rate-limits reports per IP across different devices', async () => {
    const app = await makeApp({
      REPORT_RATE_LIMIT_PER_DEVICE: '100',
      REPORT_RATE_LIMIT_PER_IP: '2',
      REPORT_RATE_WINDOW_SEC: '600',
    });
    const send = (deviceId: string, remoteAddress = '203.0.113.9') =>
      app.inject({
        method: 'POST',
        url: `/api/machines/${MACHINE}/reports`,
        headers: deviceHeaders(deviceId),
        payload: { kind: 'wrong' },
        remoteAddress,
      });

    expect((await send(DEVICE_A)).statusCode).toBe(201);
    expect((await send(DEVICE_B)).statusCode).toBe(201);
    const limited = await send(DEVICE_C);
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toMatchObject({ error: 'rate_limited', scope: 'ip' });

    // A different IP is unaffected.
    expect((await send(DEVICE_C, '203.0.113.10')).statusCode).toBe(201);
  });

  it('validates the device header, body, and machine; invalid attempts do not consume quota', async () => {
    const app = await makeApp({ REPORT_RATE_LIMIT_PER_DEVICE: '1' });

    const noHeader = await app.inject({
      method: 'POST',
      url: `/api/machines/${MACHINE}/reports`,
      payload: { kind: 'wrong' },
    });
    expect(noHeader.statusCode).toBe(400);
    expect(noHeader.json().error).toBe('invalid_device_id');

    const badHeader = await app.inject({
      method: 'POST',
      url: `/api/machines/${MACHINE}/reports`,
      headers: deviceHeaders('not-a-uuid'),
      payload: { kind: 'wrong' },
    });
    expect(badHeader.statusCode).toBe(400);

    const badKind = await app.inject({
      method: 'POST',
      url: `/api/machines/${MACHINE}/reports`,
      headers: deviceHeaders(),
      payload: { kind: 'lost-sock' },
    });
    expect(badKind.statusCode).toBe(400);
    expect(badKind.json().error).toBe('invalid_request');

    const unknownMachine = await app.inject({
      method: 'POST',
      url: '/api/machines/nope/reports',
      headers: deviceHeaders(),
      payload: { kind: 'wrong' },
    });
    expect(unknownMachine.statusCode).toBe(404);

    // Device quota is 1, and none of the invalid requests above consumed it.
    const valid = await app.inject({
      method: 'POST',
      url: `/api/machines/${MACHINE}/reports`,
      headers: deviceHeaders(),
      payload: { kind: 'wrong' },
    });
    expect(valid.statusCode).toBe(201);
  });
});

describe('watches', () => {
  it('creates next_free and cycle_done watches and deletes only for the owning device', async () => {
    const app = await makeApp();

    const nextFree = await app.inject({
      method: 'POST',
      url: '/api/watches',
      headers: deviceHeaders(),
      payload: { kind: 'next_free', roomId: ROOM, machineType: 'washer' },
    });
    expect(nextFree.statusCode).toBe(201);
    const nextFreeBody = nextFree.json();
    expect(nextFreeBody.watch).toMatchObject({
      deviceId: DEVICE_A,
      kind: 'next_free',
      roomId: ROOM,
      machineType: 'washer',
      machineId: null,
      firedAt: null,
    });
    expect(nextFreeBody.watch.id).toMatch(/^[0-9a-f-]{36}$/);

    const cycleDone = await app.inject({
      method: 'POST',
      url: '/api/watches',
      headers: deviceHeaders(),
      payload: { kind: 'cycle_done', machineId: MACHINE },
    });
    expect(cycleDone.statusCode).toBe(201);
    expect(cycleDone.json().watch).toMatchObject({
      kind: 'cycle_done',
      roomId: null,
      machineType: null,
      machineId: MACHINE,
    });

    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/watches',
          headers: deviceHeaders(),
          payload: { kind: 'next_free', roomId: ROOM, machineType: 'dishwasher' },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/watches',
          headers: deviceHeaders(),
          payload: { kind: 'next_free', roomId: 'nope', machineType: 'washer' },
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/watches',
          headers: deviceHeaders(),
          payload: { kind: 'cycle_done', machineId: 'nope' },
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/watches',
          payload: { kind: 'cycle_done', machineId: MACHINE },
        })
      ).statusCode,
    ).toBe(400);

    const watchId = nextFreeBody.watch.id as string;
    const wrongDevice = await app.inject({
      method: 'DELETE',
      url: `/api/watches/${watchId}`,
      headers: deviceHeaders(DEVICE_B),
    });
    expect(wrongDevice.statusCode).toBe(404);

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/watches/${watchId}`,
      headers: deviceHeaders(),
    });
    expect(deleted.statusCode).toBe(204);
    const deletedAgain = await app.inject({
      method: 'DELETE',
      url: `/api/watches/${watchId}`,
      headers: deviceHeaders(),
    });
    expect(deletedAgain.statusCode).toBe(404);
  });
});

describe('push subscriptions and config', () => {
  it('stores subscriptions, upserting by endpoint', async () => {
    const app = await makeApp();
    const payload = {
      endpoint: 'https://push.example.test/send/abc',
      keys: { p256dh: 'p256dh-key', auth: 'auth-key' },
    };
    const first = await app.inject({
      method: 'POST',
      url: '/api/push/subscribe',
      headers: deviceHeaders(),
      payload,
    });
    expect(first.statusCode).toBe(201);
    const firstBody = first.json();
    expect(firstBody.ok).toBe(true);
    expect(typeof firstBody.subscriptionId).toBe('number');

    const second = await app.inject({
      method: 'POST',
      url: '/api/push/subscribe',
      headers: deviceHeaders(DEVICE_B),
      payload: { ...payload, keys: { p256dh: 'new-key', auth: 'new-auth' } },
    });
    expect(second.statusCode).toBe(201);
    expect(second.json().subscriptionId).toBe(firstBody.subscriptionId);

    const rows = app.spin.db
      .prepare('SELECT device_id, keys FROM push_subscriptions')
      .all() as { device_id: string; keys: string }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]!.device_id).toBe(DEVICE_B);
    expect(JSON.parse(rows[0]!.keys)).toEqual({ p256dh: 'new-key', auth: 'new-auth' });

    const badEndpoint = await app.inject({
      method: 'POST',
      url: '/api/push/subscribe',
      headers: deviceHeaders(),
      payload: { endpoint: 'not-a-url', keys: { p256dh: 'a', auth: 'b' } },
    });
    expect(badEndpoint.statusCode).toBe(400);
    const badKeys = await app.inject({
      method: 'POST',
      url: '/api/push/subscribe',
      headers: deviceHeaders(),
      payload: { endpoint: 'https://push.example.test/send/abc', keys: { p256dh: 'a' } },
    });
    expect(badKeys.statusCode).toBe(400);
    const noDevice = await app.inject({
      method: 'POST',
      url: '/api/push/subscribe',
      payload,
    });
    expect(noDevice.statusCode).toBe(400);
  });

  it('hides push when VAPID keys are missing and exposes config when present', async () => {
    const plain = await makeApp();
    const plainConfig = (await plain.inject({ method: 'GET', url: '/api/config' })).json();
    expect(plainConfig).toEqual({
      payDeeplinkUrl: null,
      pushEnabled: false,
      vapidPublicKey: null,
      clientPollIntervalSec: 20,
    });

    const keys = webpush.generateVAPIDKeys();
    const app = await makeApp({
      PAY_DEEPLINK_URL: 'https://laundry.example.test/pay',
      VAPID_PUBLIC_KEY: keys.publicKey,
      VAPID_PRIVATE_KEY: keys.privateKey,
      VAPID_SUBJECT: 'mailto:spin@example.test',
    });
    const config = (await app.inject({ method: 'GET', url: '/api/config' })).json();
    expect(config).toEqual({
      payDeeplinkUrl: 'https://laundry.example.test/pay',
      pushEnabled: true,
      vapidPublicKey: keys.publicKey,
      clientPollIntervalSec: 20,
    });
    expect(app.spin.push.enabled).toBe(true);
  });

  it('disables push gracefully when VAPID keys are invalid', async () => {
    const app = await makeApp({
      VAPID_PUBLIC_KEY: 'clearly-not-a-valid-key',
      VAPID_PRIVATE_KEY: 'also-invalid',
    });
    const config = (await app.inject({ method: 'GET', url: '/api/config' })).json();
    expect(config.pushEnabled).toBe(false);
    expect(config.vapidPublicKey).toBeNull();
    expect(app.spin.push.enabled).toBe(false);
    // Server still health-checks fine.
    const health = await app.inject({ method: 'GET', url: '/api/health' });
    expect(health.statusCode).toBe(200);
    expect(health.json().ok).toBe(true);
  });
});

describe('unknown API routes', () => {
  it('returns JSON 404 for unknown /api paths', async () => {
    const app = await makeApp();
    const response = await app.inject({ method: 'GET', url: '/api/nope' });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ error: 'not_found' });
  });
});
