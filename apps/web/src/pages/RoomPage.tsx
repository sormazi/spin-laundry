/**
 * Room view: live summary, "notify me when a washer/dryer frees up in this
 * room" controls, an invite-your-floor share button, a position-aware grid of
 * machine cards, and the machine sheet. Polls status every 20s while visible
 * (via useRoomStatus) and ticks a local clock every second for countdowns.
 */
import { useCallback, useEffect, useState, type CSSProperties } from 'react';
import type {
  MachineStatusView,
  MachineType,
  PublicConfigResponse,
  ReportKind,
  ReportResponse,
} from '@spin/shared';
import {
  ApiError,
  createWatch,
  deleteWatch,
  sendReport,
  subscribePush,
} from '../api';
import { MachineCard } from '../components/MachineCard';
import { MachineSheet } from '../components/MachineSheet';
import { SummaryBar } from '../components/SummaryBar';
import { TopBar } from '../components/TopBar';
import { useLocalWatches, addLocalWatch, removeLocalWatch } from '../localWatches';
import { useNow } from '../hooks/useNow';
import { useRoomStatus } from '../hooks/useRoomStatus';
import { needsIosInstallHint, ensurePushSubscription } from '../push';
import { machineTypeLabel } from '../labels';
import { incrementHelpedLoads } from '../storage';

interface RoomPageProps {
  roomId: string;
  config: PublicConfigResponse;
  initialMachineId?: string | null;
  initialAction?: 'start' | null;
}

interface PageNotice {
  tone: 'success' | 'error' | 'info';
  text: string;
}

function MachineSection({
  type,
  machines,
  nowMs,
  onSelect,
}: {
  type: MachineType;
  machines: MachineStatusView[];
  nowMs: number;
  onSelect: (machine: MachineStatusView) => void;
}) {
  if (machines.length === 0) return null;
  const minY = Math.min(...machines.map((machine) => machine.positionY));
  const columns = Math.max(1, ...machines.map((machine) => machine.positionX + 1));
  const freeCount = machines.filter((machine) => machine.state === 'free').length;

  return (
    <section className="machine-section" aria-labelledby={`section-${type}`}>
      <div className="section-head">
        <h2 id={`section-${type}`}>{machineTypeLabel(type)}s</h2>
        <span className="section-count">
          {freeCount} of {machines.length} free
        </span>
      </div>
      <div
        className="machine-grid"
        style={
          {
            '--machine-columns': Math.min(columns, 2),
            '--machine-columns-wide': columns,
          } as CSSProperties
        }
      >
        {machines.map((machine, index) => {
          const mobileColumns = Math.min(columns, 2);
          const wideStyle: CSSProperties = {
            gridColumn: machine.positionX + 1,
            gridRow: machine.positionY - minY + 1,
          };
          const style: CSSProperties = {
            ...({
              ['--machine-mobile-column' as string]: `${(machine.positionX % mobileColumns) + 1} / span 1`,
              ['--machine-mobile-row' as string]: `${Math.floor(index / mobileColumns) + 1} / span 1`,
              ['--machine-wide-column' as string]: `${wideStyle.gridColumn} / span 1`,
              ['--machine-wide-row' as string]: `${wideStyle.gridRow} / span 1`,
            } as CSSProperties),
          };
          return (
            <MachineCard
              key={machine.id}
              machine={machine}
              nowMs={nowMs}
              onSelect={onSelect}
              style={style}
            />
          );
        })}
      </div>
    </section>
  );
}

function RoomSkeleton() {
  return (
    <div className="room-skeleton" aria-label="Loading room status">
      <span className="skeleton skeleton-title" />
      <span className="skeleton skeleton-line" />
      <div className="skeleton-grid">
        {Array.from({ length: 8 }).map((_, index) => (
          <span key={index} className="skeleton skeleton-card" />
        ))}
      </div>
    </div>
  );
}

export function RoomPage({
  roomId,
  config,
  initialMachineId = null,
  initialAction = null,
}: RoomPageProps) {
  const intervalSec = config.clientPollIntervalSec || 20;
  const { data, error, loading, refresh } = useRoomStatus(roomId, intervalSec);
  const nowMs = useNow(1000);
  const localWatches = useLocalWatches();
  const [selectedMachineId, setSelectedMachineId] = useState<string | null>(null);
  const [initialHandled, setInitialHandled] = useState(false);
  const [notice, setNotice] = useState<PageNotice | null>(null);
  const [watchBusy, setWatchBusy] = useState<MachineType | null>(null);

  const pushAvailable = config.pushEnabled && config.vapidPublicKey !== null;

  useEffect(() => {
    setSelectedMachineId(null);
    setInitialHandled(false);
    setNotice(null);
    setWatchBusy(null);
    window.scrollTo({ top: 0, behavior: 'auto' });
  }, [roomId, initialMachineId]);

  // Deep link (/m/:machineId): open that machine's sheet once room data loads.
  useEffect(() => {
    if (!data || initialHandled || !initialMachineId) return;
    setInitialHandled(true);
    if (data.machines.some((machine) => machine.id === initialMachineId)) {
      setSelectedMachineId(initialMachineId);
    }
  }, [data, initialHandled, initialMachineId]);

  useEffect(() => {
    if (!data) return;
    document.title = `${data.room.name} — Spin`;
  }, [data]);

  useEffect(() => {
    if (!notice || notice.tone === 'error') return;
    const timer = window.setTimeout(() => setNotice(null), 6500);
    return () => window.clearTimeout(timer);
  }, [notice]);

  // Drop local mirrors for watches the server has already resolved: only once
  // the status snapshot is newer than the watch (avoids racing a fresh watch
  // against pre-report status data).
  useEffect(() => {
    if (!data) return;
    const snapshotMs = Date.parse(data.serverTime);
    for (const watch of localWatches) {
      const createdMs = Date.parse(watch.createdAt);
      if (!Number.isFinite(snapshotMs) || !Number.isFinite(createdMs) || snapshotMs <= createdMs) {
        continue;
      }
      if (
        watch.kind === 'next_free' &&
        watch.roomId === roomId &&
        watch.machineType &&
        data.counts[watch.machineType].free > 0
      ) {
        removeLocalWatch(watch.id);
      } else if (watch.kind === 'cycle_done' && watch.machineId) {
        const machine = data.machines.find((item) => item.id === watch.machineId);
        if (
          machine &&
          (machine.state === 'free' || machine.state === 'done_awaiting_pickup')
        ) {
          removeLocalWatch(watch.id);
        }
      }
    }
  }, [data, localWatches, roomId]);

  const closeSheet = useCallback(() => setSelectedMachineId(null), []);

  const handleReport = useCallback(
    async (
      machineId: string,
      kind: ReportKind,
      cycleMinutes?: number,
    ): Promise<ReportResponse> => {
      const response = await sendReport(machineId, kind, cycleMinutes);
      incrementHelpedLoads();
      refresh();
      return response;
    },
    [refresh],
  );

  const handleNextFree = async (type: MachineType): Promise<void> => {
    if (!pushAvailable || !config.vapidPublicKey || watchBusy) return;
    const existing = localWatches.find(
      (watch) =>
        watch.kind === 'next_free' && watch.roomId === roomId && watch.machineType === type,
    );
    setWatchBusy(type);
    setNotice(null);
    try {
      if (existing) {
        try {
          await deleteWatch(existing.id);
        } catch (caught) {
          if (!(caught instanceof ApiError && caught.status === 404)) throw caught;
        }
        removeLocalWatch(existing.id);
        setNotice({ tone: 'info', text: `Stopped watching for a free ${type}.` });
        return;
      }

      const subscription = await ensurePushSubscription(config.vapidPublicKey);
      await subscribePush(subscription);
      const response = await createWatch({ kind: 'next_free', roomId, machineType: type });
      addLocalWatch({
        id: response.watch.id,
        kind: 'next_free',
        roomId,
        machineType: type,
        machineId: null,
        createdAt: response.watch.createdAt,
      });
      setNotice({
        tone: 'success',
        text: `We’ll notify you when a ${type} frees up in this room.`,
      });
    } catch (caught) {
      setNotice({
        tone: 'error',
        text: caught instanceof Error ? caught.message : 'Could not update notifications.',
      });
    } finally {
      setWatchBusy(null);
    }
  };

  const handleInvite = async (): Promise<void> => {
    const url = `${window.location.origin}/r/${encodeURIComponent(roomId)}`;
    const building = data?.room.buildingName ?? 'my building';
    const roomName = data?.room.name ?? 'laundry room';
    const text = `Check which washers and dryers are free in ${building} · ${roomName} on Spin before you haul:`;
    try {
      if (typeof navigator.share === 'function') {
        await navigator.share({
          title: 'Spin — laundry availability',
          text,
          url,
        });
        return;
      }
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(`${text} ${url}`);
        setNotice({ tone: 'success', text: 'Invite link copied — send it to your floor.' });
        return;
      }
      setNotice({ tone: 'info', text: `Share this link with your floor: ${url}` });
    } catch (caught) {
      if (caught instanceof DOMException && caught.name === 'AbortError') return;
      setNotice({ tone: 'info', text: `Share this link with your floor: ${url}` });
    }
  };

  const selectedMachine = data?.machines.find((machine) => machine.id === selectedMachineId) ?? null;
  const focusStart =
    initialAction === 'start' &&
    selectedMachine !== null &&
    selectedMachine.id === initialMachineId;

  return (
    <div className="app-shell">
      <TopBar
        back={{ href: '/rooms', label: 'Rooms' }}
        right={
          <a className="top-link" href="/about">
            Privacy
          </a>
        }
      />
      <main className="page room-page">
        {!data && loading && <RoomSkeleton />}

        {!data && !loading && error && (
          <section className="error-state" role="alert">
            <div className="error-icon" aria-hidden="true">
              !
            </div>
            <h1>We couldn’t load this room</h1>
            <p>{error}</p>
            <div className="error-actions">
              <button type="button" className="primary-btn" onClick={refresh}>
                Try again
              </button>
              <a className="secondary-btn" href="/rooms">
                Back to rooms
              </a>
            </div>
          </section>
        )}

        {data && (
          <>
            <header className="room-heading">
              <p className="eyebrow">
                {data.room.buildingName} · Floor {data.room.floor}
              </p>
              <h1>{data.room.name}</h1>
              <div className="room-actions">
                <button
                  type="button"
                  className="secondary-btn invite-btn"
                  onClick={() => void handleInvite()}
                >
                  <span aria-hidden="true">↗</span> Invite your floor
                </button>
              </div>
            </header>

            <SummaryBar status={data} nowMs={nowMs} />

            {error && (
              <div className="stale-banner" role="status">
                <span>Showing the last update — we couldn’t refresh.</span>
                <button type="button" className="text-btn" onClick={refresh}>
                  Retry
                </button>
              </div>
            )}

            {notice && (
              <div
                className={`notice notice-${notice.tone}`}
                role={notice.tone === 'error' ? 'alert' : 'status'}
              >
                <span>{notice.text}</span>
                <button
                  type="button"
                  className="notice-dismiss"
                  onClick={() => setNotice(null)}
                  aria-label="Dismiss message"
                >
                  ×
                </button>
              </div>
            )}

            {needsIosInstallHint() && (
              <p className="ios-hint">
                On iPhone or iPad, notifications only work after adding Spin to your Home Screen:
                tap Share, then “Add to Home Screen.”
              </p>
            )}

            {pushAvailable && (
              <section className="notify-panel" aria-labelledby="notify-heading">
                <div className="notify-head">
                  <h2 id="notify-heading">Notify me</h2>
                  <span className="live-hint">Updates every {intervalSec}s</span>
                </div>
                <div className="notify-buttons">
                  {(['washer', 'dryer'] as const).map((type) => {
                    const free = data.counts[type].free;
                    const active = localWatches.find(
                      (watch) =>
                        watch.kind === 'next_free' &&
                        watch.roomId === roomId &&
                        watch.machineType === type,
                    );
                    const disabled = watchBusy !== null || (!active && free > 0);
                    const label = active
                      ? `Watching this room for a free ${type} — tap to cancel`
                      : free > 0
                        ? `${machineTypeLabel(type)} free now`
                        : `Notify me when a ${type} frees up in this room`;
                    return (
                      <button
                        key={type}
                        type="button"
                        className={`notify-btn${active ? ' is-active' : ''}`}
                        onClick={() => void handleNextFree(type)}
                        disabled={disabled}
                        aria-pressed={active !== undefined}
                      >
                        <span className="notify-icon" aria-hidden="true">
                          {active ? '🔔' : free > 0 ? '✓' : '＋'}
                        </span>
                        <span>{watchBusy === type ? 'Working…' : label}</span>
                      </button>
                    );
                  })}
                </div>
              </section>
            )}

            <MachineSection
              type="washer"
              machines={data.machines.filter((machine) => machine.type === 'washer')}
              nowMs={nowMs}
              onSelect={(machine) => setSelectedMachineId(machine.id)}
            />
            <MachineSection
              type="dryer"
              machines={data.machines.filter((machine) => machine.type === 'dryer')}
              nowMs={nowMs}
              onSelect={(machine) => setSelectedMachineId(machine.id)}
            />

            <p className="page-footnote">
              Tap any machine to start it or correct its status. Spin never handles payments.{' '}
              <a href="/admin/posters">Posters &amp; QR codes</a> ·{' '}
              <a href="/about">How your data works</a>
            </p>

            {selectedMachine && (
              <MachineSheet
                machine={selectedMachine}
                room={data.room}
                config={config}
                nowMs={nowMs}
                onClose={closeSheet}
                onReport={handleReport}
                focusStart={focusStart}
              />
            )}
          </>
        )}
      </main>
    </div>
  );
}
