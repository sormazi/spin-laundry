/**
 * Environment parsing and validation. All configuration is read here once and
 * passed around as a typed Env object; empty-string env vars are treated as
 * unset so a copied .env.example works out of the box.
 */

import { z } from 'zod';
import { DEFAULT_DB_PATH } from './paths.js';

export const SOURCE_NAMES = ['simulated', 'hercules', 'report'] as const;
export type SourceName = (typeof SOURCE_NAMES)[number];

export const DEFAULT_STATUS_SOURCES: readonly SourceName[] = ['report'];
export const DEFAULT_POLL_INTERVAL_SEC = 90;
export const DEFAULT_STALE_AFTER_SEC = 600;
export const DEFAULT_REPORT_OVERRIDE_SEC = 600;
export const DEFAULT_FINISHING_THRESHOLD_SEC = 300;
export const DEFAULT_COLLECT_GRACE_SEC = 600;
export const DEFAULT_COLLECT_NUDGE_MIN = 10;
export const CLIENT_STATUS_POLL_SEC = 20;

export interface Env {
  port: number;
  host: string;
  databasePath: string;
  statusSources: SourceName[];
  pollIntervalSec: number;
  staleAfterSec: number;
  reportOverrideSec: number;
  finishingThresholdSec: number;
  collectGraceSec: number;
  collectNudgeMin: number;
  hercules: {
    baseUrl?: string;
    authToken?: string;
    locationIds: string[];
  };
  payDeeplinkUrl: string | null;
  vapid: {
    publicKey?: string;
    privateKey?: string;
    subject: string;
  };
  reportRateLimit: {
    perDevice: number;
    perIp: number;
    windowSec: number;
  };
}

type RawEnv = Record<string, string | undefined>;

/**
 * Parse a comma-separated STATUS_SOURCES value. Unknown names and empty lists
 * are rejected loudly so a typo cannot silently disable every source.
 */
export function parseStatusSources(
  value: string | undefined,
  fallback: readonly SourceName[] = DEFAULT_STATUS_SOURCES,
): SourceName[] {
  if (value === undefined || value.trim() === '') return [...fallback];
  const names = value
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part.length > 0);
  if (names.length === 0) {
    throw new Error(
      `STATUS_SOURCES is empty. Use a comma-separated list of: ${SOURCE_NAMES.join(', ')}`,
    );
  }
  const result: SourceName[] = [];
  for (const name of names) {
    if (!(SOURCE_NAMES as readonly string[]).includes(name)) {
      throw new Error(
        `Unknown source "${name}" in STATUS_SOURCES. Allowed values: ${SOURCE_NAMES.join(', ')}`,
      );
    }
    const typed = name as SourceName;
    if (!result.includes(typed)) result.push(typed);
  }
  return result;
}

function stripEmpty(raw: RawEnv): RawEnv {
  const cleaned: RawEnv = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (trimmed !== '') cleaned[key] = trimmed;
  }
  return cleaned;
}

const rawEnvSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  HOST: z.string().min(1).default('0.0.0.0'),
  DATABASE_PATH: z.string().min(1).default(DEFAULT_DB_PATH),
  STATUS_SOURCES: z.string().optional(),
  POLL_INTERVAL_SEC: z.coerce.number().int().min(1).max(86_400).default(DEFAULT_POLL_INTERVAL_SEC),
  STALE_AFTER_SEC: z.coerce.number().int().min(1).max(604_800).default(DEFAULT_STALE_AFTER_SEC),
  REPORT_OVERRIDE_SEC: z.coerce
    .number()
    .int()
    .min(0)
    .max(604_800)
    .default(DEFAULT_REPORT_OVERRIDE_SEC),
  FINISHING_THRESHOLD_SEC: z.coerce
    .number()
    .int()
    .min(0)
    .max(3600)
    .default(DEFAULT_FINISHING_THRESHOLD_SEC),
  COLLECT_GRACE_SEC: z.coerce
    .number()
    .int()
    .min(0)
    .max(86_400)
    .default(DEFAULT_COLLECT_GRACE_SEC),
  COLLECT_NUDGE_MIN: z.coerce
    .number()
    .int()
    .min(0)
    .max(1440)
    .default(DEFAULT_COLLECT_NUDGE_MIN),
  HERCULES_BASE_URL: z.string().url('must be a valid URL').optional(),
  HERCULES_AUTH_TOKEN: z.string().min(1).optional(),
  HERCULES_LOCATION_IDS: z.string().optional(),
  PAY_DEEPLINK_URL: z.string().url('must be a valid URL').optional(),
  VAPID_PUBLIC_KEY: z.string().min(1).optional(),
  VAPID_PRIVATE_KEY: z.string().min(1).optional(),
  VAPID_SUBJECT: z.string().min(1).default('mailto:spin@example.com'),
  REPORT_RATE_LIMIT_PER_DEVICE: z.coerce.number().int().min(1).max(10_000).default(10),
  REPORT_RATE_LIMIT_PER_IP: z.coerce.number().int().min(1).max(10_000).default(30),
  REPORT_RATE_WINDOW_SEC: z.coerce.number().int().min(1).max(86_400).default(600),
});

/** Parse and validate environment variables. Never reads process.env itself. */
export function parseEnv(source: RawEnv = process.env): Env {
  const cleaned = stripEmpty(source);
  const parsed = rawEnvSchema.safeParse(cleaned);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${details}`);
  }
  const raw = parsed.data;

  let statusSources: SourceName[];
  try {
    statusSources = parseStatusSources(raw.STATUS_SOURCES);
  } catch (error) {
    throw new Error(error instanceof Error ? error.message : String(error));
  }

  const locationIds = (raw.HERCULES_LOCATION_IDS ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

  return {
    port: raw.PORT,
    host: raw.HOST,
    databasePath: raw.DATABASE_PATH,
    statusSources,
    pollIntervalSec: raw.POLL_INTERVAL_SEC,
    staleAfterSec: raw.STALE_AFTER_SEC,
    reportOverrideSec: raw.REPORT_OVERRIDE_SEC,
    finishingThresholdSec: raw.FINISHING_THRESHOLD_SEC,
    collectGraceSec: raw.COLLECT_GRACE_SEC,
    collectNudgeMin: raw.COLLECT_NUDGE_MIN,
    hercules: {
      baseUrl: raw.HERCULES_BASE_URL,
      authToken: raw.HERCULES_AUTH_TOKEN,
      locationIds,
    },
    payDeeplinkUrl: raw.PAY_DEEPLINK_URL ?? null,
    vapid: {
      publicKey: raw.VAPID_PUBLIC_KEY,
      privateKey: raw.VAPID_PRIVATE_KEY,
      subject: raw.VAPID_SUBJECT,
    },
    reportRateLimit: {
      perDevice: raw.REPORT_RATE_LIMIT_PER_DEVICE,
      perIp: raw.REPORT_RATE_LIMIT_PER_IP,
      windowSec: raw.REPORT_RATE_WINDOW_SEC,
    },
  };
}
