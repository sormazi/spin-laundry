/**
 * Local mirror of this device's active watches (server-side state lives in
 * the `watches` table). Lets the UI show "Watching — tap to cancel" and call
 * DELETE /api/watches/:id without needing a list endpoint. Synced across tabs
 * with the storage event.
 */

import { useEffect, useState } from 'react';
import type { MachineType, WatchKind } from '@spin/shared';

export const WATCHES_CHANGED_EVENT = 'spin:local-watches-changed';
const STORAGE_KEY = 'spin:watches';

export interface LocalWatch {
  id: string;
  kind: WatchKind;
  roomId: string | null;
  machineType: MachineType | null;
  machineId: string | null;
  createdAt: string;
}

let cache: LocalWatch[] | null = null;

function isLocalWatch(value: unknown): value is LocalWatch {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<LocalWatch>;
  return (
    typeof candidate.id === 'string' &&
    (candidate.kind === 'next_free' || candidate.kind === 'cycle_done') &&
    (candidate.roomId === null || typeof candidate.roomId === 'string') &&
    (candidate.machineType === null ||
      candidate.machineType === 'washer' ||
      candidate.machineType === 'dryer') &&
    (candidate.machineId === null || typeof candidate.machineId === 'string') &&
    typeof candidate.createdAt === 'string'
  );
}

function readStorage(): LocalWatch[] {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(isLocalWatch) : [];
  } catch {
    return [];
  }
}

function write(watches: LocalWatch[]): void {
  cache = watches;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(watches));
  } catch {
    // Storage unavailable; cache still serves this tab.
  }
  window.dispatchEvent(new Event(WATCHES_CHANGED_EVENT));
}

export function loadLocalWatches(): LocalWatch[] {
  if (cache === null) cache = readStorage();
  return [...cache];
}

export function addLocalWatch(watch: LocalWatch): void {
  const existing = loadLocalWatches().filter((item) => item.id !== watch.id);
  write([...existing, watch]);
}

export function removeLocalWatch(id: string): void {
  write(loadLocalWatches().filter((item) => item.id !== id));
}

export function useLocalWatches(): LocalWatch[] {
  const [watches, setWatches] = useState<LocalWatch[]>(() => loadLocalWatches());
  useEffect(() => {
    const refresh = () => setWatches(loadLocalWatches());
    const onStorage = (event: StorageEvent) => {
      if (event.key === STORAGE_KEY || event.key === null) {
        cache = null;
        refresh();
      }
    };
    window.addEventListener(WATCHES_CHANGED_EVENT, refresh);
    window.addEventListener('storage', onStorage);
    refresh();
    return () => {
      window.removeEventListener(WATCHES_CHANGED_EVENT, refresh);
      window.removeEventListener('storage', onStorage);
    };
  }, []);
  return watches;
}
