/**
 * Browser storage helpers: anonymous device id, last selected room, and
 * personal "I just started this" countdown timestamps. All localStorage access
 * is wrapped so private browsing / disabled storage never crashes the app.
 */

export const DEVICE_ID_KEY = 'spin:deviceId';
export const LAST_ROOM_KEY = 'spin:lastRoom';
const PERSONAL_PREFIX = 'spin:personalStart:';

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

/** Epoch ms when the student tapped "I just started this", or null. */
export function readPersonalStart(machineId: string): number | null {
  const raw = safeGet(`${PERSONAL_PREFIX}${machineId}`);
  if (!raw) return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

export function writePersonalStart(machineId: string, timestampMs: number): void {
  safeSet(`${PERSONAL_PREFIX}${machineId}`, String(timestampMs));
}

export function clearPersonalStart(machineId: string): void {
  safeRemove(`${PERSONAL_PREFIX}${machineId}`);
}
