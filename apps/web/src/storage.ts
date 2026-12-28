/**
 * Browser storage helpers: anonymous device id, last selected room, personal
 * "I just started this" countdown timestamps, the remembered notify-on-start
 * preference, and the per-device helped-loads counter. All localStorage access
 * is wrapped so private browsing / disabled storage never crashes the app.
 */

export const DEVICE_ID_KEY = 'spin:deviceId';
export const LAST_ROOM_KEY = 'spin:lastRoom';
const PERSONAL_PREFIX = 'spin:personalStart:';
const PERSONAL_CYCLE_PREFIX = 'spin:personalCycle:';
const NOTIFY_ON_START_KEY = 'spin:notifyOnStart';
const HELPED_LOADS_KEY = 'spin:helpedLoads';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function safeGet(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeSet(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Storage unavailable (private mode / quota / disabled); keep running with memory state.
  }
}

function safeRemove(key: string): void {
  try {
    window.localStorage.removeItem(key);
  } catch {
    // ignore
  }
}

function generateUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0'));
  return `${hex.slice(0, 4).join('')}-${hex.slice(4, 6).join('')}-${hex.slice(6, 8).join('')}-${hex
    .slice(8, 10)
    .join('')}-${hex.slice(10, 16).join('')}`;
}

let cachedDeviceId: string | null = null;

/**
 * Return this browser's anonymous UUID, creating and persisting it on first
 * use. Sent as X-Device-Id on API requests; never contains personal data.
 */
export function getDeviceId(): string {
  if (cachedDeviceId) return cachedDeviceId;
  const stored = safeGet(DEVICE_ID_KEY);
  if (stored && UUID_RE.test(stored)) {
    cachedDeviceId = stored;
    return stored;
  }
  const created = generateUuid();
  safeSet(DEVICE_ID_KEY, created);
  cachedDeviceId = created;
  return created;
}

export interface LastRoom {
  buildingId: string;
  roomId: string;
}

export function loadLastRoom(): LastRoom | null {
  const raw = safeGet(LAST_ROOM_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<LastRoom>;
    if (typeof parsed.buildingId === 'string' && typeof parsed.roomId === 'string') {
      return { buildingId: parsed.buildingId, roomId: parsed.roomId };
    }
  } catch {
    // ignore malformed value
  }
  return null;
}

export function saveLastRoom(room: LastRoom): void {
  safeSet(LAST_ROOM_KEY, JSON.stringify(room));
}

/** Epoch ms when the student tapped "Start this machine", or null. */
export function readPersonalStart(machineId: string): number | null {
  const raw = safeGet(`${PERSONAL_PREFIX}${machineId}`);
  if (!raw) return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

/** Cycle length chosen when the personal countdown was started, or null. */
export function readPersonalCycleMinutes(machineId: string): number | null {
  const raw = safeGet(`${PERSONAL_CYCLE_PREFIX}${machineId}`);
  if (!raw) return null;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : null;
}

export function writePersonalStart(
  machineId: string,
  timestampMs: number,
  cycleMinutes?: number,
): void {
  safeSet(`${PERSONAL_PREFIX}${machineId}`, String(timestampMs));
  if (cycleMinutes !== undefined) {
    safeSet(`${PERSONAL_CYCLE_PREFIX}${machineId}`, String(cycleMinutes));
  }
}

export function clearPersonalStart(machineId: string): void {
  safeRemove(`${PERSONAL_PREFIX}${machineId}`);
  safeRemove(`${PERSONAL_CYCLE_PREFIX}${machineId}`);
}

/** Remembered "Notify me when done" toggle for one-tap starts (default on). */
export function readNotifyOnStart(): boolean {
  const raw = safeGet(NOTIFY_ON_START_KEY);
  if (raw === '0') return false;
  if (raw === '1') return true;
  return true;
}

export function writeNotifyOnStart(enabled: boolean): void {
  safeSet(NOTIFY_ON_START_KEY, enabled ? '1' : '0');
}

/** Per-device count of loads this browser has reported (no accounts). */
export function readHelpedLoads(): number {
  const raw = safeGet(HELPED_LOADS_KEY);
  if (!raw) return 0;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

export function incrementHelpedLoads(): number {
  const next = readHelpedLoads() + 1;
  safeSet(HELPED_LOADS_KEY, String(next));
  return next;
}
