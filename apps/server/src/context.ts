/**
 * Application context wiring: opens SQLite, seeds if empty, constructs only
 * the enabled StatusSources, and connects poller, push, watch evaluation, and
 * report rate limiting. Tests can inject a clock, database, or source fakes.
 */

import type { StatusSource } from '@spin/shared';
import { openDatabase, pruneOldObservations, insertObservations, type Db } from './db.js';
import type { Env, SourceName } from './env.js';
import { Poller, type PollerLogger } from './poller.js';
import { createPushService, type PushService } from './push.js';
import { ReportRateLimiter } from './rateLimit.js';
import { ensureSeeded } from './seed.js';
import { HerculesSource } from './sources/hercules.js';
import { ReportSource } from './sources/report.js';
import { SimulatedSource } from './sources/simulated.js';
import {
  listAllMachines,
  machinesByExternalId,
  type ResolvedStatusOptions,
} from './statusService.js';
import { WatchService } from './watchService.js';

export type AppLogger = PollerLogger;

export interface AppContext {
  env: Env;
  db: Db;
  now: () => Date;
  sources: Map<SourceName, StatusSource>;
  enabledSources: SourceName[];
  poller: Poller;
  push: PushService;
  watches: WatchService;
  rateLimiter: ReportRateLimiter;
  getStatusOptions: () => ResolvedStatusOptions;
  seeded: boolean;
}

export interface CreateContextOptions {
  db?: Db;
  now?: () => Date;
  /** Set false to skip automatic seeding (tests that manage their own data). */
  seed?: boolean;
  /** Override individual sources by name (tests use spies/fakes). */
  sourceOverrides?: Partial<Record<SourceName, StatusSource>>;
  logger?: AppLogger;
}

export function createAppContext(
  env: Env,
  options: CreateContextOptions = {},
): AppContext {
  const logger = options.logger ?? console;
  const db = options.db ?? openDatabase(env.databasePath);
  const now = options.now ?? (() => new Date());

  let seeded = false;
  if (options.seed !== false) {
    const counts = ensureSeeded(db);
    if (counts) {
      seeded = true;
      logger.info(
        `[seed] loaded ${counts.buildings} buildings, ${counts.rooms} rooms, ${counts.machines} machines`,
      );
    }
  }

  const enabledSources: SourceName[] = [...env.statusSources];
  const getStatusOptions = (): ResolvedStatusOptions => ({
    staleAfterSec: env.staleAfterSec,
    reportOverrideSec: env.reportOverrideSec,
    finishingThresholdSec: env.finishingThresholdSec,
    collectGraceSec: env.collectGraceSec,
    enabledSources,
  });

  const sources = new Map<SourceName, StatusSource>();
  for (const name of enabledSources) {
    const override = options.sourceOverrides?.[name];
    if (override) {
      sources.set(name, override);
      continue;
    }
    switch (name) {
      case 'simulated':
        sources.set(
          name,
          new SimulatedSource({ listMachines: () => listAllMachines(db), now }),
        );
        break;
      case 'report':
        sources.set(name, new ReportSource(db, { now }));
        break;
      case 'hercules':
        sources.set(
          name,
          new HerculesSource({
            config: {
              baseUrl: env.hercules.baseUrl,
              authToken: env.hercules.authToken,
              locationIds: env.hercules.locationIds,
            },
            machinesByExternalId: () => machinesByExternalId(db),
            now,
            logger,
          }),
        );
        break;
    }
  }

  const push = createPushService(env, logger);
  const watches = new WatchService({
    db,
    push,
    now,
    statusOptions: getStatusOptions,
    collectNudgeMin: env.collectNudgeMin,
    logger,
  });

  const poller = new Poller({
    sources: [...sources.values()],
    storeObservations: (observations) => {
      insertObservations(db, observations);
      pruneOldObservations(db, now());
    },
    onAfterPoll: () => {
      void watches.evaluateDue();
    },
    now: () => now().getTime(),
    intervalMs: env.pollIntervalSec * 1000,
    logger,
  });

  const rateLimiter = new ReportRateLimiter({
    perDevice: env.reportRateLimit.perDevice,
    perIp: env.reportRateLimit.perIp,
    windowMs: env.reportRateLimit.windowSec * 1000,
  });

  return {
    env,
    db,
    now,
    sources,
    enabledSources,
    poller,
    push,
    watches,
    rateLimiter,
    getStatusOptions,
    seeded,
  };
}
