/**
 * Compact live summary line for the room view, e.g.
 * "3 washers free · 1 dryer free · next washer in ~6 min".
 */
import type { RoomStatusResponse } from '@spin/shared';
import { summarizeRoom } from '../time';

export function SummaryBar({ status, nowMs }: { status: RoomStatusResponse; nowMs: number }) {
  const summary = summarizeRoom(status, nowMs);
  return (
    <div className="summary-bar" role="status" aria-live="polite">
      <span className="summary-bar-dot" aria-hidden="true" />
      <p>{summary.text}</p>
    </div>
  );
}
