/**
 * Printable adoption kit: a room poster (QR -> /r/:roomId) and a per-machine
 * QR sheet (QR -> /m/:machineId?action=start). Print-friendly and no auth in
 * v1. Clearly labelled "Only post with building permission."
 */
import { useEffect, useState } from 'react';
import * as QRCode from 'qrcode';
import type { BuildingSummary, RoomStatusResponse } from '@spin/shared';
import { fetchBuildings, fetchRoomStatus } from '../api';
import { TopBar } from '../components/TopBar';
import { machineTypeLabel } from '../labels';
import { loadLastRoom } from '../storage';

function QrImage({ value, size, label }: { value: string; size: number; label: string }) {
  const [src, setSrc] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    QRCode.toDataURL(value, { width: size, margin: 1, errorCorrectionLevel: 'M' })
      .then((url) => {
        if (!cancelled) setSrc(url);
      })
      .catch(() => {
        if (!cancelled) setSrc(null);
      });
    return () => {
      cancelled = true;
    };
  }, [value, size]);

  if (!src) {
    return (
      <span className="qr-placeholder" style={{ width: size, height: size }} aria-label={label}>
        QR
      </span>
    );
  }
  return <img src={src} alt={label} width={size} height={size} className="qr-image" />;
}

export function AdminPostersPage() {
  const [buildings, setBuildings] = useState<BuildingSummary[] | null>(null);
  const [selectedRoomId, setSelectedRoomId] = useState('');
  const [status, setStatus] = useState<RoomStatusResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetchBuildings()
      .then((response) => {
        if (cancelled) return;
        setBuildings(response.buildings);
        const rooms = response.buildings.flatMap((building) => building.rooms);
        const last = loadLastRoom();
        const initial = rooms.find((room) => room.id === last?.roomId) ?? rooms[0];
        if (initial) setSelectedRoomId(initial.id);
      })
      .catch((caught: unknown) => {
        if (!cancelled) {
          setError(caught instanceof Error ? caught.message : 'Could not load the rooms.');
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!selectedRoomId) return;
    let cancelled = false;
    setStatus(null);
    setError(null);
    fetchRoomStatus(selectedRoomId)
      .then((next) => {
        if (!cancelled) setStatus(next);
      })
      .catch((caught: unknown) => {
        if (!cancelled) {
          setError(caught instanceof Error ? caught.message : 'Could not load this room.');
        }
      });
    return () => {
      cancelled = true;
    };
  }, [selectedRoomId]);

  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  const roomUrl = selectedRoomId ? `${origin}/r/${encodeURIComponent(selectedRoomId)}` : '';

  return (
    <div className="app-shell">
      <TopBar
        back={{ href: '/rooms', label: 'Rooms' }}
        right={
          <a className="top-link" href="/about">
            About
          </a>
        }
      />
      <main className="page posters-page">
        <header className="room-heading">
          <p className="eyebrow">Adoption kit</p>
          <h1>Posters &amp; QR codes</h1>
          <p className="lede">
            Print a room poster and a per-machine QR sheet. Scanning a machine code opens
            “Start this machine” for that machine.
          </p>
        </header>

        <p className="poster-warning">
          <strong>Only post with building permission.</strong> Check with your building’s
          housing office before hanging anything in shared laundry rooms.
        </p>

        <section className="poster-controls no-print" aria-label="Poster controls">
          <label className="poster-room-select">
            <span>Room</span>
            <select
              value={selectedRoomId}
              onChange={(event) => setSelectedRoomId(event.target.value)}
              disabled={!buildings}
            >
              {(buildings ?? []).flatMap((building) =>
                building.rooms.map((room) => (
                  <option key={room.id} value={room.id}>
                    {building.name} · {room.name}
                  </option>
                )),
              )}
            </select>
          </label>
          <div className="poster-control-actions">
            <button type="button" className="primary-btn" onClick={() => window.print()}>
              Print this page
            </button>
            {selectedRoomId && (
              <a className="secondary-btn" href={`/r/${encodeURIComponent(selectedRoomId)}`}>
                Open room
              </a>
            )}
          </div>
        </section>

        {error && !status && (
          <section className="error-state" role="alert">
            <h2>Couldn’t load the poster</h2>
            <p>{error}</p>
          </section>
        )}

        {!status && !error && (
          <div className="room-skeleton" aria-label="Loading poster">
            <span className="skeleton skeleton-title" />
            <span className="skeleton skeleton-tiles" />
          </div>
        )}

        {status && (
          <>
            <section className="print-page room-poster" aria-labelledby="room-poster-title">
              <p className="poster-brand">Spin · Laundry availability</p>
              <p className="eyebrow">
                {status.room.buildingName} · Floor {status.room.floor}
              </p>
              <h2 id="room-poster-title">{status.room.name}</h2>
              <p className="poster-tagline">Check before you haul.</p>
              <p className="poster-copy">
                Scan to see which washers and dryers are free right now — no account needed.
              </p>
              <QrImage value={roomUrl} size={220} label={`QR code to open ${status.room.name}`} />
              <p className="poster-url">{roomUrl}</p>
              <p className="poster-note">Only post with building permission.</p>
            </section>

            <section className="print-page qr-sheet" aria-labelledby="qr-sheet-title">
              <header className="qr-sheet-head">
                <p className="eyebrow">
                  {status.room.buildingName} · {status.room.name}
                </p>
                <h2 id="qr-sheet-title">Scan to start a machine</h2>
                <p className="poster-copy">
                  Point your camera at the code on the machine you just loaded to start its
                  countdown for everyone.
                </p>
              </header>
              <div className="qr-grid">
                {status.machines.map((machine) => {
                  const machineUrl = `${origin}/m/${encodeURIComponent(machine.id)}?action=start`;
                  return (
                    <article className="qr-card" key={machine.id}>
                      <h3>{machine.label}</h3>
                      <p className="qr-card-meta">
                        {machineTypeLabel(machine.type)} · {machine.cycleMinutes} min
                      </p>
                      <QrImage
                        value={machineUrl}
                        size={132}
                        label={`QR code to start ${machine.label}`}
                      />
                      <p className="qr-caption">Scan to start</p>
                    </article>
                  );
                })}
              </div>
              <p className="poster-note">Only post with building permission.</p>
            </section>
          </>
        )}
      </main>
    </div>
  );
}
