/**
 * Polls GET /api/rooms/:id/status every `intervalSec` (default 20s) while the
 * tab is visible, and refreshes immediately when the tab becomes visible
 * again. Keeps the last good payload on refresh errors so the UI can show a
 * stale-data banner instead of blanking out.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { RoomStatusResponse } from '@spin/shared';
import { fetchRoomStatus } from '../api';

export interface RoomStatusState {
  data: RoomStatusResponse | null;
  error: string | null;
  loading: boolean;
  refresh: () => void;
}

export function useRoomStatus(roomId: string | null, intervalSec: number = 20): RoomStatusState {
  const [data, setData] = useState<RoomStatusResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(Boolean(roomId));
  const [reloadToken, setReloadToken] = useState(0);
  const lastRoomRef = useRef<string | null>(null);

  useEffect(() => {
    if (!roomId) {
      lastRoomRef.current = null;
      setData(null);
      setError(null);
      setLoading(false);
      return;
    }

    const roomChanged = lastRoomRef.current !== roomId;
    lastRoomRef.current = roomId;
    if (roomChanged) {
      setData(null);
      setError(null);
    }
    setLoading(true);

    let cancelled = false;
    let inFlight = false;

    const load = async (): Promise<void> => {
      if (cancelled || inFlight) return;
      inFlight = true;
      try {
        const next = await fetchRoomStatus(roomId);
        if (cancelled) return;
        setData(next);
        setError(null);
      } catch (caught) {
        if (cancelled) return;
        setError(caught instanceof Error ? caught.message : 'Could not load live status.');
      } finally {
        inFlight = false;
        if (!cancelled) setLoading(false);
      }
    };

    void load();
    const periodMs = Math.max(5, intervalSec) * 1000;
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, periodMs);

    const onVisibilityChange = (): void => {
      if (document.visibilityState === 'visible') void load();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [roomId, intervalSec, reloadToken]);

  const refresh = useCallback(() => {
    setReloadToken((token) => token + 1);
  }, []);

  return { data, error, loading, refresh };
}
