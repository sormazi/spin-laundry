/**
 * Background poller. Calls each enabled StatusSource on a fixed interval,
 * persists observations, and backs off exponentially per source on failure
 * (capped at 15 minutes). It also drives watch evaluation after every
 * successful poll. A source that throws — sync or async — never crashes the
 * loop; its error is captured in health state instead.
 *
 * STATUS_SOURCES controls which sources are constructed at all, so
 * `STATUS_SOURCES=report` is a hard kill switch for automated sources.
 */

import type { MachineObservation, SourceHealth, StatusSource } from '@spin/shared';

export const DEFAULT_MAX_BACKOFF_MS = 15 * 60 * 1000;
export const DEFAULT_BASE_BACKOFF_MS = 5 * 1000;

export interface PollerLogger {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
}

export interface PollerOptions {
  sources: StatusSource[];
  /** Persist observations (usually insertObservations + prune). May be async. */
  storeObservations: (observations: MachineObservation[]) => void | Promise<void>;
  /** Runs after a source's observations are stored, e.g. watch evaluation. */
  onAfterPoll?: (result: {
    source: string;
    observations: MachineObservation[];
  }) => void | Promise<void>;
  /** Epoch milliseconds clock. Injected for deterministic tests. */
  now?: () => number;
  intervalMs: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  logger?: PollerLogger;
}

interface SourceState {
  source: StatusSource;
  lastPollAtMs: number | null;
  lastResult: 'never' | 'ok' | 'error';
  lastError: string | null;
  observationCount: number | null;
  consecutiveFailures: number;
  nextAttemptAtMs: number | null;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export class Poller {
  private readonly states: SourceState[];
  private readonly storeObservations: PollerOptions['storeObservations'];
  private readonly onAfterPoll: PollerOptions['onAfterPoll'];
  private readonly clock: () => number;
  private readonly intervalMs: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly logger: PollerLogger;
  private running = false;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: PollerOptions) {
    this.states = options.sources.map((source) => ({
      source,
      lastPollAtMs: null,
      lastResult: 'never',
      lastError: null,
      observationCount: null,
      consecutiveFailures: 0,
      nextAttemptAtMs: null,
    }));
    const names = new Set<string>();
    for (const state of this.states) {
      if (names.has(state.source.name)) {
        throw new Error(`Duplicate status source name: "${state.source.name}"`);
      }
      names.add(state.source.name);
    }
    this.storeObservations = options.storeObservations;
    this.onAfterPoll = options.onAfterPoll;
    this.clock = options.now ?? (() => Date.now());
    this.intervalMs = options.intervalMs;
    this.baseBackoffMs = options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
    this.maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
    this.logger = options.logger ?? console;
  }

  get enabledSources(): string[] {
    return this.states.map((state) => state.source.name);
  }

  hasSource(name: string): boolean {
    return this.states.some((state) => state.source.name === name);
  }

  /** Backoff for the Nth consecutive failure (1-indexed), capped at 15 min by default. */
  private backoffFor(failures: number): number {
    const exponent = Math.min(Math.max(failures - 1, 0), 30);
    return Math.min(this.baseBackoffMs * 2 ** exponent, this.maxBackoffMs);
  }

  private async pollState(state: SourceState, nowMs: number): Promise<boolean> {
    try {
      const observations = await state.source.fetchObservations();
      if (!Array.isArray(observations)) {
        throw new Error(`source "${state.source.name}" did not return an array`);
      }
      await this.storeObservations(observations);

      state.lastPollAtMs = nowMs;
      state.lastResult = 'ok';
      state.lastError = null;
      state.observationCount = observations.length;
      state.consecutiveFailures = 0;
      state.nextAttemptAtMs = nowMs + this.intervalMs;

      if (this.onAfterPoll) {
        try {
          await this.onAfterPoll({ source: state.source.name, observations });
        } catch (error) {
          // Watch/push failures must not turn a good poll into a source failure.
          this.logger.error(`[poller] post-poll hook failed for ${state.source.name}:`, error);
        }
      }
      return true;
    } catch (error) {
      state.lastPollAtMs = nowMs;
      state.lastResult = 'error';
      state.lastError = errorMessage(error);
      state.consecutiveFailures += 1;
      const delay = this.backoffFor(state.consecutiveFailures);
      state.nextAttemptAtMs = nowMs + delay;
      this.logger.error(
        `[poller] source "${state.source.name}" failed (attempt ${state.consecutiveFailures}); ` +
          `retrying in ${Math.round(delay / 1000)}s: ${state.lastError}`,
      );
      return false;
    }
  }

  /**
   * Poll every source that is due at `nowMs` (defaults to the injected clock).
   * First call polls all sources. Returns per-source success flags.
   */
  async pollDue(nowMs: number = this.clock()): Promise<Record<string, boolean>> {
    const results: Record<string, boolean> = {};
    for (const state of this.states) {
      const due = state.nextAttemptAtMs === null || nowMs >= state.nextAttemptAtMs;
      if (!due) continue;
      results[state.source.name] = await this.pollState(state, nowMs);
    }
    return results;
  }

  /**
   * Force-poll one named source immediately, ignoring its next due time. Used
   * after a student report so the override appears without waiting a full
   * poll interval. Returns false if the source is disabled or the poll failed.
   */
  async refreshSource(name: string, nowMs: number = this.clock()): Promise<boolean> {
    const state = this.states.find((candidate) => candidate.source.name === name);
    if (!state) return false;
    return this.pollState(state, nowMs);
  }

  getHealth(nowMs: number = this.clock()): SourceHealth[] {
    return this.states.map((state) => ({
      name: state.source.name,
      enabled: true,
      lastPollAt: state.lastPollAtMs === null ? null : new Date(state.lastPollAtMs).toISOString(),
      lastResult: state.lastResult,
      lastError: state.lastError,
      observationCount: state.observationCount,
      consecutiveFailures: state.consecutiveFailures,
      nextPollAt:
        state.nextAttemptAtMs === null ? null : new Date(state.nextAttemptAtMs).toISOString(),
    }));
  }

  private scheduleNext(): void {
    if (!this.running) return;
    let earliest: number | null = null;
    for (const state of this.states) {
      if (state.nextAttemptAtMs === null) continue;
      if (earliest === null || state.nextAttemptAtMs < earliest) {
        earliest = state.nextAttemptAtMs;
      }
    }
    if (earliest === null) return;
    const delay = Math.max(0, earliest - this.clock());
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.running) void this.tick();
    }, delay);
    // Do not keep a test process or a shutting-down server alive for a timer.
    this.timer.unref?.();
  }

  private async tick(): Promise<void> {
    if (!this.running) return;
    try {
      await this.pollDue();
    } catch (error) {
      // pollDue itself catches per-source errors; this is a last-resort guard.
      this.logger.error('[poller] unexpected loop error:', error);
    } finally {
      if (this.running) this.scheduleNext();
    }
  }

  /** Start the background loop. Polls immediately, then at each due time. */
  start(): void {
    if (this.running) return;
    this.running = true;
    void this.tick();
  }

  stop(): void {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
