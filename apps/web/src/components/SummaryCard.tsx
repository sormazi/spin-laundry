/**
 * Home's live summary card for the currently selected room. Shows the
 * "{n} washers free · {n} dryers free · next washer in ~{n} min" line, two
 * free-count tiles, and the large "Open room" call to action.
 */
import type { RoomStatusResponse } from '@spin/shared';
import { summarizeRoom } from '../time';

export interface SummaryRoomInfo {
  id: string;
  buildingName: string;
  roomName: string;
  floor: string;
}

interface SummaryCardProps {
  room: SummaryRoomInfo;
  status: RoomStatusResponse | null;
  loading: boolean;
  error: string | null;
  nowMs: number;
  onRetry: () => void;
}

export function SummaryCard({ room, status, loading, error, nowMs, onRetry }: SummaryCardProps) {
  const summary = status ? summarizeRoom(status, nowMs) : null;

  return (
    <section className="summary-card" aria-labelledby="summary-room-name" aria-live="polite">
      <div className="summary-head">
        <div>
          <p className="eyebrow">{room.buildingName}</p>
          <h2 id="summary-room-name">{room.roomName}</h2>
        </div>
        <span className="floor-chip">Floor {room.floor}</span>
      </div>

      {status && summary ? (
        <>
          <p className="summary-line">{summary.text}</p>
          <div className="summary-stats">
            <div className="stat stat-washer">
              <span className="stat-value">{summary.freeWashers}</span>
              <span className="stat-label">
                washer{summary.freeWashers === 1 ? '' : 's'} free
              </span>
            </div>
            <div className="stat stat-dryer">
              <span className="stat-value">{summary.freeDryers}</span>
              <span className="stat-label">dryer{summary.freeDryers === 1 ? '' : 's'} free</span>
            </div>
          </div>
        </>
      ) : loading ? (
        <div className="summary-loading" aria-label="Loading live status">
          <span className="skeleton skeleton-line" />
          <span className="skeleton skeleton-tiles" />
        </div>
      ) : error ? (
        <div className="inline-error" role="alert">
          <p>{error}</p>
          <button type="button" className="text-btn" onClick={onRetry}>
            Try again
          </button>
        </div>
      ) : (
        <p className="summary-line muted">Live status is not available yet.</p>
      )}

      <a className="primary-btn summary-cta" href={`#/room/${encodeURIComponent(room.id)}`}>
        <span>Open room</span>
        <span aria-hidden="true" className="cta-arrow">
          →
        </span>
      </a>
    </section>
  );
}
