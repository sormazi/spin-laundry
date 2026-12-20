/**
 * Human-readable labels and non-color symbols for machine states and sources.
 * State is always conveyed by text + a symbol + styling, never color alone.
 */
import type { MachineState } from '@spin/shared';

export const STATE_LABELS: Record<MachineState, string> = {
  free: 'Free',
  in_use: 'In use',
  finishing: 'Finishing',
  broken: 'Broken',
  unknown: 'Unknown',
};

export const STATE_SYMBOLS: Record<MachineState, string> = {
  free: '✓', // check mark: open
  in_use: '■', // solid square: occupied
  finishing: '◐', // half-filled circle: nearly done
  broken: '✕', // cross: out of order
  unknown: '?', // question mark: no data
};

export function stateLabel(state: MachineState): string {
  return STATE_LABELS[state];
}

/** Short, friendly source names shown as a small indicator on each card. */
export function sourceLabel(source: string | null): string {
  if (!source) return 'no source';
  if (source === 'simulated') return 'simulated';
  if (source === 'report') return 'student';
  if (source === 'hercules') return 'live feed';
  return source;
}

export function machineTypeLabel(type: 'washer' | 'dryer'): string {
  return type === 'washer' ? 'Washer' : 'Dryer';
}
