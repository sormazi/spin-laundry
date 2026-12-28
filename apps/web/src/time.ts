/**
 * Time formatting and room summary helpers shared by the home and room views.
 */

import type { MachineType, RoomStatusResponse } from '@spin/shared';

/** "just now", "40s ago", "6m ago", "2h ago", "3d ago". */
export function formatAgeShort(iso: string | null, nowMs: number): string {
  if (!iso) return 'no update yet';
  const updatedMs = Date.parse(iso);
  if (!Number.isFinite(updatedMs)) return 'no update yet';
  const ageMs = Math.max(0, nowMs - updatedMs);
  const ageSec = Math.floor(ageMs / 1000);
  if (ageSec < 5) return 'just now';
  if (ageSec < 60) return `${ageSec}s ago`;
  const ageMin = Math.floor(ageSec / 60);
  if (ageMin < 60) return `${ageMin}m ago`;
  const ageHr = Math.floor(ageMin / 60);
  if (ageHr < 24) return `${ageHr}h ago`;
  const ageDays = Math.floor(ageHr / 24);
  return `${ageDays}d ago`;
}

/** "updated just now", "updated 40s ago", "updated 6m ago", "updated 2h ago". */
export function formatUpdatedAgo(iso: string | null, nowMs: number): string {
  if (!iso) return 'no update yet';
  const age = formatAgeShort(iso, nowMs);
  if (age === 'no update yet') return age;
  return `updated ${age}`;
}

/** mm:ss (or h m) countdown, rounding remaining fractions up so 0:00 means done. */
export function formatCountdown(remainingMs: number): string {
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) return '0:00';
  const totalSec = Math.ceil(remainingMs / 1000);
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, '0')}m`;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

/** "12:34 left" or "due now". */
export function formatTimeLeft(remainingMs: number): string {
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) return 'due now';
  return `${formatCountdown(remainingMs)} left`;
}

/** Whole minutes until an ISO time, rounded up, minimum 1. Null if invalid/non-positive. */
export function minutesUntil(iso: string | null, nowMs: number): number | null {
  if (!iso) return null;
  const targetMs = Date.parse(iso);
  if (!Number.isFinite(targetMs)) return null;
  const remainingMs = targetMs - nowMs;
  if (remainingMs <= 0) return null;
  return Math.max(1, Math.ceil(remainingMs / 60_000));
}

export interface RoomSummaryInfo {
  freeWashers: number;
  freeDryers: number;
  nextWasherMin: number | null;
  nextDryerMin: number | null;
  /** e.g. "3 washers free · 1 dryer free · next washer in ~6 min" */
  text: string;
}

function nextFreeMinutes(status: RoomStatusResponse, type: MachineType, nowMs: number): number | null {
  let best: number | null = null;
  for (const machine of status.machines) {
    if (machine.type !== type || machine.state === 'free' || machine.state === 'broken') continue;
    const target =
      machine.state === 'done_awaiting_pickup'
        ? machine.autoFreeAt ?? machine.estimatedEndAt
        : machine.estimatedEndAt;
    const minutes = minutesUntil(target, nowMs);
    if (minutes !== null && (best === null || minutes < best)) best = minutes;
  }
  return best;
}

export function summarizeRoom(status: RoomStatusResponse, nowMs: number): RoomSummaryInfo {
  const freeWashers = status.counts.washer.free;
  const freeDryers = status.counts.dryer.free;
  const nextWasherMin = nextFreeMinutes(status, 'washer', nowMs);
  const nextDryerMin = nextFreeMinutes(status, 'dryer', nowMs);

  const parts = [
    `${freeWashers} washer${freeWashers === 1 ? '' : 's'} free`,
    `${freeDryers} dryer${freeDryers === 1 ? '' : 's'} free`,
  ];
  if (nextWasherMin !== null) {
    parts.push(`next washer in ~${nextWasherMin} min`);
  } else if (freeWashers === 0 && nextDryerMin !== null) {
    parts.push(`next dryer in ~${nextDryerMin} min`);
  }

  return {
    freeWashers,
    freeDryers,
    nextWasherMin,
    nextDryerMin,
    text: parts.join(' · '),
  };
}
