/**
 * Ticking wall clock for countdowns and "updated Ns ago" labels. Components
 * that need per-second updates call this once and pass the value down so the
 * app keeps a single interval per screen.
 */
import { useEffect, useState } from 'react';

export function useNow(intervalMs: number = 1000): number {
  const [now, setNow] = useState<number>(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(timer);
  }, [intervalMs]);
  return now;
}
