/**
 * Thorough unit tests for the pure status resolver: staleness, confidence
 * tie-breaks, the finishing threshold, and every report override window.
 */
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_COLLECT_GRACE_SEC,
  DEFAULT_FINISHING_THRESHOLD_SEC,
  DEFAULT_REPORT_OVERRIDE_SEC,
  DEFAULT_STALE_AFTER_SEC,
  resolveAll,
  resolveStatus,
  type MachineObservation,
  type MachineState,
  type ResolverOptions,
} from './index.js';

const NOW = '2025-03-10T12:00:00.000Z';
const NOW_MS = Date.parse(NOW);
const MACHINE = 'm1';

function iso(offsetMs: number): string {
  return new Date(NOW_MS + offsetMs).toISOString();
}

function obs(
  overrides: Partial<MachineObservation> & { state?: MachineState } = {},
): MachineObservation {
  return {
    machineId: MACHINE,
    state: 'free',
    observedAt: iso(0),
    source: 'simulated',
    confidence: 0.8,
    ...overrides,
  };
}

function resolve(
  observations: MachineObservation[],
  options: Partial<ResolverOptions> = {},
  machineId = MACHINE,
) {
  return resolveStatus(machineId, observations, { now: NOW, ...options });
}

const MIN = 60_000;

describe('defaults', () => {
  it('uses the documented default windows', () => {
    expect(DEFAULT_STALE_AFTER_SEC).toBe(600);
    expect(DEFAULT_REPORT_OVERRIDE_SEC).toBe(600);
    expect(DEFAULT_FINISHING_THRESHOLD_SEC).toBe(300);
    expect(DEFAULT_COLLECT_GRACE_SEC).toBe(600);
  });
});

describe('no data and basic states', () => {
  it('returns unknown with null metadata when there are no observations', () => {
    expect(resolve([])).toEqual({
      machineId: MACHINE,
      state: 'unknown',
      estimatedEndAt: null,
      autoFreeAt: null,
      basis: 'none',
      source: null,
      lastUpdated: null,
      confidence: null,
    });
  });

  it('returns free for a fresh free observation', () => {
    const status = resolve([obs({ state: 'free', observedAt: iso(-30_000) })]);
    expect(status).toMatchObject({
      state: 'free',
      source: 'simulated',
      lastUpdated: iso(-30_000),
      confidence: 0.8,
      estimatedEndAt: null,
    });
  });

  it('returns broken for a fresh broken observation', () => {
    expect(resolve([obs({ state: 'broken' })]).state).toBe('broken');
  });

  it('returns in_use with a countdown when the end is far away', () => {
    const end = iso(12 * MIN);
    const status = resolve([obs({ state: 'in_use', estimatedEndAt: end })]);
    expect(status.state).toBe('in_use');
    expect(status.estimatedEndAt).toBe(end);
  });

  it('does not report estimatedEndAt for free/broken/unknown states', () => {
    expect(
      resolve([obs({ state: 'free', estimatedEndAt: iso(10 * MIN) })]).estimatedEndAt,
    ).toBeNull();
    expect(
      resolve([obs({ state: 'broken', estimatedEndAt: iso(10 * MIN) })]).estimatedEndAt,
    ).toBeNull();
  });

  it('ignores observations for other machines', () => {
    const status = resolve([
      obs({ machineId: 'other', state: 'free' }),
    ]);
    expect(status.state).toBe('unknown');
    expect(status.source).toBeNull();
  });

  it('ignores observations with unparseable observedAt', () => {
    const bad = obs({ observedAt: 'not-a-date', state: 'free' });
    const good = obs({ observedAt: iso(-10_000), state: 'broken' });
    expect(resolve([bad, good]).state).toBe('broken');
  });

  it('throws on an invalid now value', () => {
    expect(() =>
      resolveStatus(MACHINE, [], { now: 'definitely-not-a-date' }),
    ).toThrow(RangeError);
  });
});

describe('freshest observation and confidence tie-break', () => {
  it('picks the freshest observation over an older one, even with lower confidence', () => {
    const status = resolve([
      obs({ state: 'broken', observedAt: iso(-60_000), confidence: 1 }),
      obs({ state: 'free', observedAt: iso(-10_000), source: 'hercules', confidence: 0.5 }),
    ]);
    expect(status.state).toBe('free');
    expect(status.source).toBe('hercules');
  });

  it('breaks ties on identical observedAt using higher confidence', () => {
    const at = iso(-10_000);
    const status = resolve([
      obs({ state: 'in_use', observedAt: at, source: 'alpha', confidence: 0.6 }),
      obs({ state: 'broken', observedAt: at, source: 'beta', confidence: 0.9 }),
    ]);
    expect(status.state).toBe('broken');
    expect(status.source).toBe('beta');
  });

  it('is deterministic on equal observedAt and equal confidence (source name)', () => {
    const at = iso(-10_000);
    const a = resolve([
      obs({ state: 'free', observedAt: at, source: 'zeta', confidence: 0.7 }),
      obs({ state: 'broken', observedAt: at, source: 'alpha', confidence: 0.7 }),
    ]);
    const b = resolve([
      obs({ state: 'broken', observedAt: at, source: 'alpha', confidence: 0.7 }),
      obs({ state: 'free', observedAt: at, source: 'zeta', confidence: 0.7 }),
    ]);
    expect(a.state).toBe('broken');
    expect(b.state).toBe('broken');
    expect(a.source).toBe('alpha');
  });

  it('clamps confidence into 0..1', () => {
    expect(resolve([obs({ confidence: 2 })]).confidence).toBe(1);
    expect(resolve([obs({ observedAt: iso(-10_000), confidence: -1 })]).confidence).toBe(0);
  });
});

describe('staleness', () => {
  it('keeps an observation exactly at STALE_AFTER_SEC', () => {
    const status = resolve([obs({ observedAt: iso(-600_000), state: 'free' })]);
    expect(status.state).toBe('free');
  });

  it('turns an observation older than STALE_AFTER_SEC into unknown', () => {
    const status = resolve([
      obs({ observedAt: iso(-601_000), state: 'in_use', estimatedEndAt: iso(5 * MIN) }),
    ]);
    expect(status).toEqual({
      machineId: MACHINE,
      state: 'unknown',
      estimatedEndAt: null,
      autoFreeAt: null,
      basis: 'none',
      source: 'simulated',
      lastUpdated: iso(-601_000),
      confidence: 0.8,
    });
  });

  it('honours a custom staleAfterSec', () => {
    const observations = [obs({ observedAt: iso(-61_000), state: 'free' })];
    expect(resolve(observations, { staleAfterSec: 60 }).state).toBe('unknown');
    expect(resolve(observations, { staleAfterSec: 61 }).state).toBe('free');
  });

  it('treats a future timestamp as fresh', () => {
    expect(resolve([obs({ observedAt: iso(5_000), state: 'free' })]).state).toBe('free');
  });
});

describe('finishing threshold', () => {
  it('stays in_use at exactly 5 minutes remaining', () => {
    const status = resolve([
      obs({ state: 'in_use', estimatedEndAt: iso(DEFAULT_FINISHING_THRESHOLD_SEC * 1000) }),
    ]);
    expect(status.state).toBe('in_use');
  });

  it('shows finishing when less than 5 minutes remain', () => {
    const end = iso(299_000);
    const status = resolve([obs({ state: 'in_use', estimatedEndAt: end })]);
    expect(status.state).toBe('finishing');
    expect(status.estimatedEndAt).toBe(end);
  });

  it('shows finishing for an overdue in_use machine', () => {
    const status = resolve([obs({ state: 'in_use', estimatedEndAt: iso(-2 * MIN) })]);
    expect(status.state).toBe('finishing');
    expect(status.estimatedEndAt).toBe(iso(-2 * MIN));
  });

  it('leaves in_use machines without an estimated end as in_use', () => {
    const status = resolve([obs({ state: 'in_use' })]);
    expect(status.state).toBe('in_use');
    expect(status.estimatedEndAt).toBeNull();
  });

  it('does not turn an already finishing observation into something else', () => {
    const status = resolve([
      obs({ state: 'finishing', estimatedEndAt: iso(10 * MIN) }),
    ]);
    // Sources should emit in_use, but if one emits finishing we preserve it;
    // estimatedEndAt is only surfaced for in_use/finishing.
    expect(status.state).toBe('finishing');
  });

  it('honours a custom finishing threshold', () => {
    const at = [obs({ state: 'in_use', estimatedEndAt: iso(9 * MIN) })];
    expect(resolve(at, { finishingThresholdSec: 600 }).state).toBe('finishing');
    expect(resolve(at, { finishingThresholdSec: 540 }).state).toBe('in_use');
  });
});

describe('report overrides', () => {
  it('a broken report overrides a fresher automated free status', () => {
    const status = resolve([
      obs({ state: 'free', observedAt: iso(0), source: 'simulated', confidence: 0.95 }),
      obs({ state: 'broken', observedAt: iso(-60_000), source: 'report', confidence: 1 }),
    ]);
    expect(status.state).toBe('broken');
    expect(status.source).toBe('report');
    expect(status.lastUpdated).toBe(iso(-60_000));
  });

  it('a wrong report shows unknown for 10 minutes, then falls back', () => {
    const report = obs({ state: 'unknown', observedAt: iso(-5 * MIN), source: 'report' });
    const automated = obs({
      state: 'free',
      observedAt: iso(-5 * MIN + 1000),
      source: 'simulated',
    });
    const during = resolve([report, automated]);
    expect(during.state).toBe('unknown');
    expect(during.source).toBe('report');

    const reportAtBoundary = obs({
      state: 'unknown',
      observedAt: iso(-DEFAULT_REPORT_OVERRIDE_SEC * 1000),
      source: 'report',
    });
    expect(resolve([reportAtBoundary, automated]).state).toBe('unknown');

    const expired = obs({
      state: 'unknown',
      observedAt: iso(-DEFAULT_REPORT_OVERRIDE_SEC * 1000 - 1),
      source: 'report',
    });
    const after = resolve([expired, obs({ state: 'free', observedAt: iso(-1000) })]);
    expect(after.state).toBe('free');
    expect(after.source).toBe('simulated');
  });

  it('a fixed report overrides broken for its window', () => {
    const status = resolve([
      obs({ state: 'broken', observedAt: iso(-30_000), source: 'simulated' }),
      obs({ state: 'free', observedAt: iso(-60_000), source: 'report', confidence: 1 }),
    ]);
    expect(status.state).toBe('free');
    expect(status.source).toBe('report');
  });

  it('does not let an expired fixed report override a currently broken machine', () => {
    const status = resolve([
      obs({ state: 'broken', observedAt: iso(-30_000), source: 'simulated' }),
      obs({ state: 'free', observedAt: iso(-11 * MIN), source: 'report' }),
    ]);
    expect(status.state).toBe('broken');
    expect(status.source).toBe('simulated');
  });

  it('a started report overrides automated sources through its timer and grace period', () => {
    const started = obs({
      state: 'in_use',
      observedAt: iso(-20 * MIN),
      estimatedEndAt: iso(15 * MIN),
      source: 'report',
      confidence: 0.9,
    });
    const automatedFree = obs({
      state: 'free',
      observedAt: iso(-10_000),
      source: 'simulated',
    });

    const during = resolve([started, automatedFree]);
    expect(during.state).toBe('in_use');
    expect(during.source).toBe('report');
    expect(during.basis).toBe('timer');
    expect(during.estimatedEndAt).toBe(iso(15 * MIN));

    // At the exact estimated end the machine awaits pickup instead of freeing.
    const atEnd = resolve([started, obs({ state: 'free', observedAt: iso(15 * MIN) })], {
      now: iso(15 * MIN),
    });
    expect(atEnd.state).toBe('done_awaiting_pickup');
    expect(atEnd.source).toBe('report');
    expect(atEnd.basis).toBe('timer');

    // After the grace period the timer frees the machine automatically.
    const afterGrace = resolve([started, obs({ state: 'free', observedAt: iso(15 * MIN) })], {
      now: iso(15 * MIN + DEFAULT_COLLECT_GRACE_SEC * 1000 + 1000),
    });
    expect(afterGrace.state).toBe('free');
    expect(afterGrace.source).toBe('report');
    expect(afterGrace.basis).toBe('timer');
  });

  it('a started report becomes finishing near its estimated end', () => {
    const started = obs({
      state: 'in_use',
      observedAt: iso(-38 * MIN),
      estimatedEndAt: iso(2 * MIN),
      source: 'report',
    });
    const status = resolve([started]);
    expect(status.state).toBe('finishing');
    expect(status.estimatedEndAt).toBe(iso(2 * MIN));
  });

  it('only the newest report counts; an expired newest report uncovers automation', () => {
    // started at t-20m ends at t+20m (still active by its own window)
    const started = obs({
      state: 'in_use',
      observedAt: iso(-20 * MIN),
      estimatedEndAt: iso(20 * MIN),
      source: 'report',
    });
    // wrong at t-11m, 10-minute window has expired
    const wrong = obs({
      state: 'unknown',
      observedAt: iso(-11 * MIN),
      source: 'report',
    });
    const automated = obs({ state: 'free', observedAt: iso(-5_000), source: 'simulated' });

    const status = resolve([started, wrong, automated]);
    expect(status.state).toBe('free');
    expect(status.source).toBe('simulated');
  });

  it('the newest active report wins over an older active started report', () => {
    const started = obs({
      state: 'in_use',
      observedAt: iso(-10 * MIN),
      estimatedEndAt: iso(25 * MIN),
      source: 'report',
    });
    const wrong = obs({ state: 'unknown', observedAt: iso(-2 * MIN), source: 'report' });
    const status = resolve([started, wrong]);
    expect(status.state).toBe('unknown');
    expect(status.source).toBe('report');
    expect(status.estimatedEndAt).toBeNull();
    expect(status.lastUpdated).toBe(iso(-2 * MIN));
  });

  it('active reports are not discarded by STALE_AFTER_SEC', () => {
    const started = obs({
      state: 'in_use',
      observedAt: iso(-20 * MIN),
      estimatedEndAt: iso(20 * MIN),
      source: 'report',
    });
    // Older than the 10-minute default stale window, but still an active cycle.
    const status = resolve([started]);
    expect(status.state).toBe('in_use');
    expect(status.source).toBe('report');
  });

  it('an expired report plus a stale automated observation yields unknown', () => {
    const status = resolve([
      obs({ state: 'broken', observedAt: iso(-20 * MIN), source: 'report' }),
      obs({ state: 'free', observedAt: iso(-20 * MIN), source: 'simulated' }),
    ]);
    expect(status.state).toBe('unknown');
    expect(status.source).toBe('simulated');
    expect(status.lastUpdated).toBe(iso(-20 * MIN));
  });

  it('honours a custom reportOverrideSec', () => {
    const report = obs({ state: 'broken', observedAt: iso(-2 * MIN), source: 'report' });
    const automated = obs({ state: 'free', observedAt: iso(-60_000) });
    expect(resolve([report, automated], { reportOverrideSec: 60 }).state).toBe('free');
    expect(resolve([report, automated], { reportOverrideSec: 120 }).state).toBe('broken');
  });

  it('a started report without an estimated end uses the normal report window', () => {
    const started = obs({ state: 'in_use', observedAt: iso(-11 * MIN), source: 'report' });
    const automated = obs({ state: 'free', observedAt: iso(-5_000) });
    expect(resolve([started, automated]).state).toBe('free');
  });
});

describe('done_awaiting_pickup and timer lifecycle', () => {
  const started = (endOffsetMs: number, observedOffsetMs = -40 * MIN) =>
    obs({
      state: 'in_use',
      observedAt: iso(observedOffsetMs),
      estimatedEndAt: iso(endOffsetMs),
      source: 'report',
      confidence: 0.9,
    });

  it('moves through in_use -> finishing -> done_awaiting_pickup at the timer end', () => {
    const run = started(20 * MIN);
    expect(resolve([run]).state).toBe('in_use');
    expect(resolve([run]).basis).toBe('timer');

    const finishing = resolveStatus(MACHINE, [run], { now: iso(17 * MIN) });
    expect(finishing.state).toBe('finishing');
    expect(finishing.estimatedEndAt).toBe(iso(20 * MIN));

    const done = resolveStatus(MACHINE, [run], { now: iso(20 * MIN) });
    expect(done).toMatchObject({
      state: 'done_awaiting_pickup',
      estimatedEndAt: iso(20 * MIN),
      autoFreeAt: iso(30 * MIN),
      basis: 'timer',
      source: 'report',
    });
  });

  it('automatically becomes free after the default 10-minute grace period', () => {
    const run = started(-15 * MIN);
    const beforeGraceEnd = resolveStatus(MACHINE, [run], {
      now: iso(-15 * MIN + 10 * MIN - 1),
    });
    expect(beforeGraceEnd.state).toBe('done_awaiting_pickup');
    expect(beforeGraceEnd.autoFreeAt).toBe(iso(-5 * MIN));

    const atGraceEnd = resolveStatus(MACHINE, [run], { now: iso(-5 * MIN) });
    expect(atGraceEnd).toMatchObject({
      state: 'free',
      estimatedEndAt: null,
      autoFreeAt: null,
      basis: 'timer',
      source: 'report',
      lastUpdated: iso(-5 * MIN),
    });
  });

  it('honours a custom collectGraceSec', () => {
    const run = started(-30_000);
    expect(resolve([run], { collectGraceSec: 60 }).state).toBe('done_awaiting_pickup');
    expect(
      resolveStatus(MACHINE, [run], { now: iso(-30_000 + 59_000), collectGraceSec: 60 })
        .state,
    ).toBe('done_awaiting_pickup');
    expect(
      resolveStatus(MACHINE, [run], { now: iso(-30_000 + 60_000), collectGraceSec: 60 })
        .state,
    ).toBe('free');
  });

  it('jumps straight to free when the grace period is zero', () => {
    const run = started(0);
    const status = resolve([run], { collectGraceSec: 0 });
    expect(status.state).toBe('free');
    expect(status.basis).toBe('timer');
  });

  it('collected shortcut clears done_awaiting_pickup immediately', () => {
    const run = started(-5 * MIN, -65 * MIN);
    expect(resolve([run]).state).toBe('done_awaiting_pickup');

    const collected = obs({
      state: 'free',
      observedAt: iso(-1 * MIN),
      source: 'report',
      confidence: 1,
    });
    const status = resolve([run, collected]);
    expect(status).toMatchObject({
      state: 'free',
      estimatedEndAt: null,
      autoFreeAt: null,
      source: 'report',
      lastUpdated: iso(-1 * MIN),
      basis: 'report',
    });
  });

  it("an It's free (fixed) correction also clears done_awaiting_pickup immediately", () => {
    const run = started(-1 * MIN, -61 * MIN);
    const fixed = obs({
      state: 'free',
      observedAt: iso(-10_000),
      source: 'report',
      confidence: 1,
    });
    expect(resolve([run, fixed]).state).toBe('free');
  });

  it('marks report-sourced corrections and no-data states with the right basis', () => {
    const broken = resolve([
      obs({ state: 'broken', observedAt: iso(-30_000), source: 'report', confidence: 1 }),
    ]);
    expect(broken.basis).toBe('report');
    expect(broken.state).toBe('broken');

    const unknown = resolve([
      obs({ state: 'free', observedAt: iso(-20 * MIN), source: 'simulated' }),
    ]);
    expect(unknown.basis).toBe('none');
    expect(unknown.state).toBe('unknown');
  });
});

describe('resolveAll', () => {
  it('groups observations by machine and fills unknown for missing machines', () => {
    const observations: MachineObservation[] = [
      obs({ machineId: 'm1', state: 'free' }),
      obs({ machineId: 'm2', state: 'broken' }),
      obs({ machineId: 'm2', state: 'free', observedAt: iso(-30_000) }),
    ];
    const result = resolveAll([{ id: 'm1' }, 'm2', 'm3'], observations, { now: NOW });
    expect(result.get('m1')?.state).toBe('free');
    expect(result.get('m2')?.state).toBe('broken');
    expect(result.get('m3')).toEqual({
      machineId: 'm3',
      state: 'unknown',
      estimatedEndAt: null,
      autoFreeAt: null,
      basis: 'none',
      source: null,
      lastUpdated: null,
      confidence: null,
    });
  });

  it('handles an empty observation list', () => {
    const result = resolveAll(['m1', 'm2'], [], { now: NOW });
    expect([...result.values()].every((s) => s.state === 'unknown')).toBe(true);
  });
});
