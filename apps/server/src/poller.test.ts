/**
 * Poller tests: exponential backoff with a 15-minute cap, success reset,
 * error isolation, and the STATUS_SOURCES kill switch.
 */
import { describe, expect, it } from 'vitest';
import type { MachineObservation, StatusSource } from '@spin/shared';
import { parseEnv, parseStatusSources } from './env.js';
import { Poller, type PollerLogger } from './poller.js';

const silentLogger: PollerLogger = { info: () => undefined, warn: () => undefined, error: () => undefined };

function observation(source: string, machineId = 'm1'): MachineObservation {
  return {
    machineId,
    state: 'free',
    observedAt: '2025-03-10T12:00:00.000Z',
    source,
    confidence: 0.8,
  };
}

class ScriptedSource implements StatusSource {
  calls = 0;
  constructor(
    readonly name: string,
    private readonly behavior: (callNumber: number) => MachineObservation[] | Promise<MachineObservation[]>,
  ) {}

  async fetchObservations(): Promise<MachineObservation[]> {
    this.calls += 1;
    return this.behavior(this.calls);
  }
}

function makePoller(
  sources: StatusSource[],
  overrides: Partial<ConstructorParameters<typeof Poller>[0]> = {},
) {
  const stored: MachineObservation[][] = [];
  const after: string[] = [];
  const poller = new Poller({
    sources,
    storeObservations: (observations) => {
      stored.push(observations);
    },
    onAfterPoll: ({ source }) => {
      after.push(source);
    },
    intervalMs: 90_000,
    baseBackoffMs: 1000,
    maxBackoffMs: 5000,
    logger: silentLogger,
    ...overrides,
  });
  return { poller, stored, after };
}

describe('Poller backoff', () => {
  it('backs off exponentially from the base delay and caps at maxBackoffMs', async () => {
    const t0 = 1_000_000;
    const source = new ScriptedSource('flaky', () => {
      throw new Error('network down');
    });
    let current = t0;
    const { poller } = makePoller([source], { now: () => current });

    await poller.pollDue();
    expect(source.calls).toBe(1);
    let health = poller.getHealth()[0]!;
    expect(health.lastResult).toBe('error');
    expect(health.lastError).toBe('network down');
    expect(health.consecutiveFailures).toBe(1);
    expect(health.lastPollAt).toBe(new Date(t0).toISOString());
    expect(health.nextPollAt).toBe(new Date(t0 + 1000).toISOString());

    // Not due one ms before the backoff expires.
    current = t0 + 999;
    await poller.pollDue();
    expect(source.calls).toBe(1);

    // 2nd failure: 2s backoff.
    current = t0 + 1000;
    await poller.pollDue();
    expect(source.calls).toBe(2);
    health = poller.getHealth()[0]!;
    expect(health.consecutiveFailures).toBe(2);
    expect(health.nextPollAt).toBe(new Date(t0 + 1000 + 2000).toISOString());

    // 3rd failure: 4s backoff.
    current = t0 + 3000;
    await poller.pollDue();
    expect(source.calls).toBe(3);
    health = poller.getHealth()[0]!;
    expect(health.nextPollAt).toBe(new Date(t0 + 3000 + 4000).toISOString());

    // 4th failure: raw 8s delay is capped to 5s.
    current = t0 + 7000;
    await poller.pollDue();
    expect(source.calls).toBe(4);
    health = poller.getHealth()[0]!;
    expect(health.nextPollAt).toBe(new Date(t0 + 7000 + 5000).toISOString());

    // 5th failure stays at the 5s cap.
    current = t0 + 12_000;
    await poller.pollDue();
    expect(source.calls).toBe(5);
    health = poller.getHealth()[0]!;
    expect(health.consecutiveFailures).toBe(5);
    expect(health.nextPollAt).toBe(new Date(t0 + 12_000 + 5000).toISOString());

    current = t0 + 16_999;
    await poller.pollDue();
    expect(source.calls).toBe(5);
    current = t0 + 17_000;
    await poller.pollDue();
    expect(source.calls).toBe(6);
  });

  it('defaults the backoff cap to 15 minutes', async () => {
    let now = 0;
    const source = new ScriptedSource('flaky', () => {
      throw new Error('nope');
    });
    const poller = new Poller({
      sources: [source],
      storeObservations: () => undefined,
      now: () => now,
      intervalMs: 90_000,
      baseBackoffMs: 60_000,
      logger: silentLogger,
    });
    let lastDelay = 0;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      await poller.pollDue();
      const next = Date.parse(poller.getHealth()[0]!.nextPollAt!);
      lastDelay = next - now;
      expect(lastDelay).toBeLessThanOrEqual(15 * 60 * 1000);
      now = next;
    }
    // 60s, 120s, 240s, 480s, then 900s for every subsequent failure.
    expect(lastDelay).toBe(15 * 60 * 1000);
  });

  it('resets failures and schedules the normal interval after a success', async () => {
    let current = 0;
    const source = new ScriptedSource('flip', (call) => {
      if (call <= 2) throw new Error('temporary');
      return [observation('flip')];
    });
    const { poller, stored, after } = makePoller([source], { now: () => current });

    await poller.pollDue();
    current = 1000;
    await poller.pollDue();
    current = 3000;
    const results = await poller.pollDue();
    expect(results.flip).toBe(true);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toEqual([observation('flip')]);
    expect(after).toEqual(['flip']);

    let health = poller.getHealth()[0]!;
    expect(health.lastResult).toBe('ok');
    expect(health.lastError).toBeNull();
    expect(health.consecutiveFailures).toBe(0);
    expect(health.observationCount).toBe(1);
    expect(health.nextPollAt).toBe(new Date(3000 + 90_000).toISOString());

    // Not due until the 90s interval elapses, even though backoff was shorter.
    current = 3000 + 89_999;
    await poller.pollDue();
    expect(source.calls).toBe(3);
    current = 3000 + 90_000;
    await poller.pollDue();
    expect(source.calls).toBe(4);
    expect(stored).toHaveLength(2);

    // A later failure starts again at the base backoff (1s), not the old cap.
    const failing = new ScriptedSource('later', () => {
      throw new Error('fresh failure');
    });
    const second = makePoller([failing], { now: () => current });
    await second.poller.pollDue();
    health = second.poller.getHealth()[0]!;
    expect(health.consecutiveFailures).toBe(1);
    expect(health.nextPollAt).toBe(new Date(current + 1000).toISOString());
  });

  it('isolates sources: one failing source does not block a healthy one', async () => {
    const bad = new ScriptedSource('bad', () => {
      throw new Error('bad source');
    });
    const good = new ScriptedSource('good', () => [observation('good')]);
    const { poller, stored } = makePoller([bad, good], { now: () => 5000 });
    const results = await poller.pollDue();
    expect(results).toEqual({ bad: false, good: true });
    expect(bad.calls).toBe(1);
    expect(good.calls).toBe(1);
    expect(stored).toHaveLength(1);

    const health = poller.getHealth(5000);
    expect(health.map((h) => [h.name, h.lastResult])).toEqual([
      ['bad', 'error'],
      ['good', 'ok'],
    ]);
  });

  it('treats a throwing store or non-array result as a source failure and keeps polling', async () => {
    const source = new ScriptedSource('ok', () => [observation('ok')]);
    const { poller } = makePoller([source], {
      now: () => 0,
      storeObservations: () => {
        throw new Error('disk full');
      },
    });
    const results = await poller.pollDue();
    expect(results.ok).toBe(false);
    expect(poller.getHealth()[0]).toMatchObject({
      lastResult: 'error',
      lastError: 'disk full',
      consecutiveFailures: 1,
      nextPollAt: new Date(1000).toISOString(),
    });

    const badShape = new ScriptedSource('bad-shape', () => 'nope' as unknown as MachineObservation[]);
    const second = makePoller([badShape], { now: () => 0 });
    expect((await second.poller.pollDue())['bad-shape']).toBe(false);
    expect(second.poller.getHealth()[0]!.lastError).toMatch(/did not return an array/);
  });

  it('does not mark a source failed when the post-poll hook throws', async () => {
    const source = new ScriptedSource('ok', () => [observation('ok')]);
    const errors: unknown[][] = [];
    const { poller } = makePoller([source], {
      now: () => 0,
      onAfterPoll: () => {
        throw new Error('push blew up');
      },
      logger: { ...silentLogger, error: (...args: unknown[]) => errors.push(args) },
    });
    const results = await poller.pollDue();
    expect(results.ok).toBe(true);
    expect(poller.getHealth()[0]!.lastResult).toBe('ok');
    expect(errors).toHaveLength(1);
  });

  it('rejects duplicate source names', () => {
    expect(
      () =>
        new Poller({
          sources: [new ScriptedSource('dup', () => []), new ScriptedSource('dup', () => [])],
          storeObservations: () => undefined,
          intervalMs: 1000,
        }),
    ).toThrow(/Duplicate status source/);
  });
});

describe('Poller refreshSource', () => {
  it('force-polls a single enabled source immediately and ignores disabled names', async () => {
    let current = 0;
    const report = new ScriptedSource('report', () => [observation('report')]);
    const simulated = new ScriptedSource('simulated', () => [observation('simulated')]);
    const { poller, stored } = makePoller([report, simulated], { now: () => current });

    // Initial poll: both sources run.
    await poller.pollDue();
    expect(report.calls).toBe(1);
    expect(simulated.calls).toBe(1);
    stored.length = 0;

    // Report refresh runs even though the source is not due for 90s.
    current = 1000;
    const refreshed = await poller.refreshSource('report');
    expect(refreshed).toBe(true);
    expect(report.calls).toBe(2);
    expect(simulated.calls).toBe(1);
    expect(stored).toHaveLength(1);
    expect(stored[0]![0]!.source).toBe('report');

    expect(await poller.refreshSource('hercules')).toBe(false);
    expect(poller.hasSource('report')).toBe(true);
    expect(poller.hasSource('hercules')).toBe(false);
  });
});

describe('STATUS_SOURCES kill switch', () => {
  it('with STATUS_SOURCES=report only the report source is constructed and called', async () => {
    const env = parseEnv({ STATUS_SOURCES: 'report' });
    expect(env.statusSources).toEqual(['report']);

    const spies: Record<string, ScriptedSource> = {
      simulated: new ScriptedSource('simulated', () => [observation('simulated')]),
      hercules: new ScriptedSource('hercules', () => [observation('hercules')]),
      report: new ScriptedSource('report', () => [observation('report')]),
    };

    // Mirror context construction: only enabled sources are instantiated/called.
    const enabled = parseStatusSources(env.statusSources.join(','));
    const sources = enabled.map((name) => spies[name]!);
    const { poller, stored } = makePoller(sources, { now: () => 0 });
    expect(poller.enabledSources).toEqual(['report']);

    const results = await poller.pollDue();
    expect(results).toEqual({ report: true });
    expect(spies.report!.calls).toBe(1);
    expect(spies.simulated!.calls).toBe(0);
    expect(spies.hercules!.calls).toBe(0);
    expect(stored).toHaveLength(1);
    expect(stored[0]![0]!.source).toBe('report');
  });

  it('enables exactly the listed automated sources when report is omitted', async () => {
    const env = parseEnv({ STATUS_SOURCES: 'hercules' });
    const spies: Record<string, ScriptedSource> = {
      simulated: new ScriptedSource('simulated', () => [observation('simulated')]),
      hercules: new ScriptedSource('hercules', () => [observation('hercules')]),
      report: new ScriptedSource('report', () => [observation('report')]),
    };
    const sources = env.statusSources.map((name) => spies[name]!);
    const { poller } = makePoller(sources, { now: () => 0 });
    await poller.pollDue();
    expect(poller.enabledSources).toEqual(['hercules']);
    expect(spies.hercules!.calls).toBe(1);
    expect(spies.simulated!.calls).toBe(0);
    expect(spies.report!.calls).toBe(0);
  });
});
