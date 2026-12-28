/**
 * HerculesSource — STUB for the vendor (CP Hercules) integration.
 * Note: not viable via the resident app; requires a vendor/NYU partnership.
 *
 * The vendor's live status API has not been discovered yet. This file isolates
 * everything that will need to change:
 *   - configuration from HERCULES_BASE_URL / HERCULES_AUTH_TOKEN /
 *     HERCULES_LOCATION_IDS (parseHerculesConfig)
 *   - `inferFromLastVend`: turns "last paid at" + cycle length into state/end
 *   - `mapHerculesResponse`: pure response-to-observation mapping
 *   - `HerculesSource.fetchObservations`: the network call (currently returns [])
 *
 * Search for `TODO(discovery)` to find every placeholder. The source must
 * never throw from fetchObservations in a way that crashes the poller.
 */

import { z } from 'zod';
import type {
  HerculesMachineRef,
  MachineObservation,
  MachineState,
  StatusSource,
} from '@spin/shared';

export const HERCULES_SOURCE_NAME = 'hercules';

export interface HerculesConfig {
  baseUrl?: string;
  authToken?: string;
  locationIds: string[];
}

export type HerculesEnv = Record<string, string | undefined>;

export interface HerculesLogger {
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
}

function cleanEnvValue(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

/** Read Hercules configuration from env variables. Missing values stay undefined. */
export function parseHerculesConfig(env: HerculesEnv = process.env): HerculesConfig {
  return {
    baseUrl: cleanEnvValue(env.HERCULES_BASE_URL),
    authToken: cleanEnvValue(env.HERCULES_AUTH_TOKEN),
    locationIds: (env.HERCULES_LOCATION_IDS ?? '')
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part.length > 0),
  };
}

export function isHerculesConfigured(config: HerculesConfig): boolean {
  return Boolean(config.baseUrl && config.authToken && config.locationIds.length > 0);
}

function toEpochMs(value: string | Date | number | null | undefined): number | null {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

export interface InferredVendStatus {
  state: 'free' | 'in_use' | 'unknown';
  /** ISO timestamp while in_use; null otherwise. */
  estimatedEndAt: string | null;
}

/**
 * Infer a machine's state from the vendor's "last vend" timestamp and a cycle
 * length. If the cycle is still running, the machine is in_use with an end
 * time; once the cycle has elapsed (or if inputs are invalid), it is free (or
 * unknown when inputs cannot be interpreted).
 *
 * This is exported because the vendor backend may only expose transaction
 * times, not live status.
 */
export function inferFromLastVend(
  lastVendAt: string | Date | null | undefined,
  cycleMinutes: number,
  now: Date | string | number = new Date(),
): InferredVendStatus {
  const lastMs = toEpochMs(lastVendAt);
  const nowMs = toEpochMs(now);
  if (lastMs === null || nowMs === null || !Number.isFinite(cycleMinutes) || cycleMinutes <= 0) {
    return { state: 'unknown', estimatedEndAt: null };
  }
  const endMs = lastMs + cycleMinutes * 60_000;
  if (endMs > nowMs) {
    return { state: 'in_use', estimatedEndAt: new Date(endMs).toISOString() };
  }
  return { state: 'free', estimatedEndAt: null };
}

// TODO(discovery): RESPONSE MAPPING — replace this placeholder schema with the
// real vendor response shape captured by tools/discovery. The fixture in
// `fixtures/hercules-placeholder.json` documents the currently assumed shape.
const rawMachineSchema = z
  .object({
    id: z.union([z.string(), z.number()]).transform(String),
    location_id: z.union([z.string(), z.number()]).transform(String).optional().nullable(),
    status: z.string().optional().nullable(),
    last_vend_at: z.string().optional().nullable(),
    estimated_end_at: z.string().optional().nullable(),
    cycle_minutes: z.number().optional().nullable(),
  })
  .passthrough();

const rawResponseSchema = z
  .object({
    machines: z.array(rawMachineSchema),
  })
  .passthrough();

// TODO(discovery): RESPONSE MAPPING — confirm the vendor's status vocabulary.
// This is a guess based on common laundry APIs; adjust after capture.
const PLACEHOLDER_STATUS_MAP: Record<string, MachineState> = {
  available: 'free',
  free: 'free',
  idle: 'free',
  in_use: 'in_use',
  inuse: 'in_use',
  busy: 'in_use',
  finishing: 'finishing',
  out_of_order: 'broken',
  outoforder: 'broken',
  broken: 'broken',
  offline: 'unknown',
  unknown: 'unknown',
};

/**
 * Pure mapping from a placeholder vendor payload to Spin observations.
 * Unknown/malformed payloads map to [] rather than throwing; machines whose
 * external id is not in `machinesByExternalId` are skipped.
 *
 * TODO(discovery): RESPONSE MAPPING — update this function once the real
 * payload shape and status values are known, and extend its unit tests.
 */
export function mapHerculesResponse(
  raw: unknown,
  machinesByExternalId: ReadonlyMap<string, HerculesMachineRef>,
  now: Date | string | number = new Date(),
): MachineObservation[] {
  const nowMs = toEpochMs(now);
  if (nowMs === null) throw new RangeError('mapHerculesResponse: invalid "now" value');
  const parsed = rawResponseSchema.safeParse(raw);
  if (!parsed.success) return [];
  const observedAt = new Date(nowMs).toISOString();
  const observations: MachineObservation[] = [];

  for (const rawMachine of parsed.data.machines) {
    const machine = machinesByExternalId.get(rawMachine.id);
    if (!machine) continue;

    const cycleMinutes =
      typeof rawMachine.cycle_minutes === 'number' &&
      Number.isFinite(rawMachine.cycle_minutes) &&
      rawMachine.cycle_minutes > 0
        ? rawMachine.cycle_minutes
        : machine.cycleMinutes;

    const rawStatus = rawMachine.status?.trim().toLowerCase().replace(/[\s-]+/g, '_');
    const directState = rawStatus ? PLACEHOLDER_STATUS_MAP[rawStatus] : undefined;
    const hasLastVend = Boolean(rawMachine.last_vend_at);
    const lastVend = rawMachine.last_vend_at ?? undefined;

    let state: MachineState;
    let confidence: number;
    let estimatedEndAt: string | null = null;

    if (directState) {
      state = directState;
      confidence = 0.85;
      if (state === 'in_use' || state === 'finishing') {
        const explicitEndMs = toEpochMs(rawMachine.estimated_end_at);
        if (explicitEndMs !== null) {
          estimatedEndAt = new Date(explicitEndMs).toISOString();
        } else {
          const inferred = inferFromLastVend(lastVend, cycleMinutes, nowMs);
          if (inferred.estimatedEndAt) estimatedEndAt = inferred.estimatedEndAt;
        }
      }
    } else if (rawStatus) {
      // Unrecognised status string: surface unknown instead of guessing.
      state = 'unknown';
      confidence = 0.4;
    } else if (hasLastVend) {
      // No status at all, only a transaction time: use the heuristic.
      const inferred = inferFromLastVend(lastVend, cycleMinutes, nowMs);
      if (inferred.state === 'unknown') continue;
      state = inferred.state;
      estimatedEndAt = inferred.estimatedEndAt;
      confidence = 0.75;
    } else {
      // Nothing actionable for this machine.
      continue;
    }

    observations.push({
      machineId: machine.id,
      state,
      ...(estimatedEndAt ? { estimatedEndAt } : {}),
      observedAt,
      source: HERCULES_SOURCE_NAME,
      confidence,
    });
  }

  return observations;
}

export interface HerculesSourceOptions {
  config?: HerculesConfig;
  env?: HerculesEnv;
  machinesByExternalId?: () => ReadonlyMap<string, HerculesMachineRef>;
  now?: () => Date;
  logger?: HerculesLogger;
  fetchImpl?: typeof fetch;
}

export class HerculesSource implements StatusSource {
  readonly name = HERCULES_SOURCE_NAME;
  private readonly config: HerculesConfig;
  private readonly machinesByExternalId: () => ReadonlyMap<string, HerculesMachineRef>;
  private readonly now: () => Date;
  private readonly logger: HerculesLogger;
  private readonly fetchImpl: typeof fetch;
  private loggedMissingConfig = false;
  private loggedUndiscovered = false;

  constructor(options: HerculesSourceOptions = {}) {
    this.config = options.config ?? parseHerculesConfig(options.env ?? process.env);
    this.machinesByExternalId = options.machinesByExternalId ?? (() => new Map());
    this.now = options.now ?? (() => new Date());
    this.logger = options.logger ?? console;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async fetchObservations(): Promise<MachineObservation[]> {
    try {
      if (!isHerculesConfigured(this.config)) {
        if (!this.loggedMissingConfig) {
          this.loggedMissingConfig = true;
          this.logger.warn(
            '[hercules] not configured: set HERCULES_BASE_URL, HERCULES_AUTH_TOKEN, and ' +
              'HERCULES_LOCATION_IDS to enable it. Returning no observations (machines will show unknown).',
          );
        }
        return [];
      }

      if (!this.loggedUndiscovered) {
        this.loggedUndiscovered = true;
        this.logger.warn(
          '[hercules] configured, but the vendor API has not been discovered yet. ' +
            'See tools/discovery/ and the TODO(discovery) markers in src/sources/hercules.ts. ' +
            'Returning no observations for now.',
        );
      }

      // TODO(discovery): BASE URL — confirm the real scheme, host, and API
      // version from captures (HERCULES_BASE_URL is expected to include it).
      // e.g. const baseUrl = this.config.baseUrl!.replace(/\/+$/, '');
      //
      // TODO(discovery): ENDPOINT(S) — replace this placeholder URL with the
      // real location/machine status endpoint(s) observed in the vendor app.
      // One request per id in this.config.locationIds, or a single bulk call.
      // e.g. const url = `${baseUrl}/api/v1/locations/${locationId}/machines`;
      //
      // TODO(discovery): AUTH — confirm how HERCULES_AUTH_TOKEN is sent
      // (Authorization: Bearer vs another header) and any required extra
      // headers (app version, device id, content-type).
      // e.g. const headers = { Authorization: `Bearer ${this.config.authToken!}` };
      //
      // TODO(discovery): RESPONSE MAPPING — pass the parsed JSON through
      // mapHerculesResponse(raw, machinesByExternalId, this.now()).
      //
      // Deliberately no network call until discovery is complete:
      //   const response = await this.fetchImpl(url, { headers, signal: AbortSignal.timeout(10_000) });
      //   if (!response.ok) throw new Error(`vendor API returned HTTP ${response.status}`);
      //   const raw: unknown = await response.json();
      //   return mapHerculesResponse(raw, this.machinesByExternalId(), this.now());
      void this.fetchImpl;
      void this.machinesByExternalId;
      return [];
    } catch (error) {
      // Never let a vendor/network/mapping error escape into the poller.
      this.logger.error('[hercules] fetch failed; returning no observations:', error);
      return [];
    }
  }
}
