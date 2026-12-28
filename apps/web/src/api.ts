/**
 * Typed fetch wrapper for the Spin API. Every request carries the anonymous
 * X-Device-Id header. Non-2xx responses become ApiError with the server's
 * human-readable message and machine-readable error code.
 */

import type {
  BuildingsResponse,
  MachineLookupResponse,
  PublicConfigResponse,
  PushSubscribeResponse,
  ReportKind,
  ReportResponse,
  RoomStatusResponse,
  WatchResponse,
} from '@spin/shared';
import { getDeviceId } from './storage';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: unknown;
  readonly retryAfterSec: number | null;

  constructor(
    status: number,
    code: string,
    message: string,
    details: unknown = null,
    retryAfterSec: number | null = null,
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.retryAfterSec = retryAfterSec;
  }
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'DELETE';
  body?: unknown;
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'X-Device-Id': getDeviceId(),
  };
  let body: string | undefined;
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.body);
  }

  let response: Response;
  try {
    response = await fetch(path, {
      method: options.method ?? 'GET',
      headers,
      body,
      cache: 'no-store',
    });
  } catch {
    throw new ApiError(
      0,
      'network_error',
      'Could not reach Spin. Check your connection and try again.',
    );
  }

  if (response.status === 204) return undefined as T;

  const text = await response.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }

  if (!response.ok) {
    const record =
      parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
    const message =
      typeof record.message === 'string'
        ? record.message
        : `Something went wrong (HTTP ${response.status}).`;
    const code = typeof record.error === 'string' ? record.error : 'request_failed';
    const retryAfterSec =
      typeof record.retryAfterSec === 'number' ? record.retryAfterSec : null;
    throw new ApiError(response.status, code, message, parsed, retryAfterSec);
  }

  return parsed as T;
}

export function fetchBuildings(): Promise<BuildingsResponse> {
  return request<BuildingsResponse>('/api/buildings');
}

export function fetchRoomStatus(roomId: string): Promise<RoomStatusResponse> {
  return request<RoomStatusResponse>(`/api/rooms/${encodeURIComponent(roomId)}/status`);
}

export function fetchConfig(): Promise<PublicConfigResponse> {
  return request<PublicConfigResponse>('/api/config');
}

export function sendReport(
  machineId: string,
  kind: ReportKind,
  cycleMinutes?: number,
): Promise<ReportResponse> {
  return request<ReportResponse>(`/api/machines/${encodeURIComponent(machineId)}/reports`, {
    method: 'POST',
    body: cycleMinutes === undefined ? { kind } : { kind, cycleMinutes },
  });
}

export function fetchMachineLookup(machineId: string): Promise<MachineLookupResponse> {
  return request<MachineLookupResponse>(`/api/machines/${encodeURIComponent(machineId)}`);
}

export type CreateWatchInput =
  | { kind: 'next_free'; roomId: string; machineType: 'washer' | 'dryer' }
  | { kind: 'cycle_done'; machineId: string };

export function createWatch(input: CreateWatchInput): Promise<WatchResponse> {
  return request<WatchResponse>('/api/watches', { method: 'POST', body: input });
}

export function deleteWatch(watchId: string): Promise<void> {
  return request<void>(`/api/watches/${encodeURIComponent(watchId)}`, { method: 'DELETE' });
}

export function subscribePush(subscription: PushSubscriptionJSON): Promise<PushSubscribeResponse> {
  return request<PushSubscribeResponse>('/api/push/subscribe', {
    method: 'POST',
    body: {
      endpoint: subscription.endpoint,
      keys: subscription.keys,
    },
  });
}
