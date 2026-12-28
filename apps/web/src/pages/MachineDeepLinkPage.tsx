/**
 * /m/:machineId deep link (used by per-machine QR stickers and push
 * notifications): looks up the machine's room, then opens the room view with
 * that machine's sheet selected. ?action=start focuses the start action.
 */
import { useEffect, useState } from 'react';
import type { MachineLookupResponse, PublicConfigResponse } from '@spin/shared';
import { fetchMachineLookup } from '../api';
import { TopBar } from '../components/TopBar';
import { RoomPage } from './RoomPage';

interface MachineDeepLinkPageProps {
  machineId: string;
  action: 'start' | null;
  config: PublicConfigResponse;
}

export function MachineDeepLinkPage({ machineId, action, config }: MachineDeepLinkPageProps) {
  const [lookup, setLookup] = useState<MachineLookupResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLookup(null);
    setError(null);
    fetchMachineLookup(machineId)
      .then((next) => {
        if (!cancelled) setLookup(next);
      })
      .catch((caught: unknown) => {
        if (!cancelled) {
          setError(caught instanceof Error ? caught.message : 'Could not find that machine.');
        }
      });
    return () => {
      cancelled = true;
    };
  }, [machineId]);

  if (lookup) {
    return (
      <RoomPage
        roomId={lookup.roomId}
        config={config}
        initialMachineId={lookup.id}
        initialAction={action}
      />
    );
  }

  return (
    <div className="app-shell">
      <TopBar back={{ href: '/rooms', label: 'Rooms' }} />
      <main className="page room-page">
        {error ? (
          <section className="error-state" role="alert">
            <div className="error-icon" aria-hidden="true">
              !
            </div>
            <h1>We couldn’t find this machine</h1>
            <p>{error}</p>
            <div className="error-actions">
              <a className="primary-btn" href="/rooms">
                Back to rooms
              </a>
            </div>
          </section>
        ) : (
          <div className="room-skeleton" aria-label="Loading machine">
            <span className="skeleton skeleton-title" />
            <span className="skeleton skeleton-line" />
            <div className="skeleton-grid">
              {Array.from({ length: 4 }).map((_, index) => (
                <span key={index} className="skeleton skeleton-card" />
              ))}
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
