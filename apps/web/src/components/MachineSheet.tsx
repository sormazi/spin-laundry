/**
 * Bottom sheet for one machine: "I just started this" (with a persisted
 * personal countdown and an optional "notify me when done" watch), "Status
 * looks wrong", "Report broken" (plus "It's working again" when broken), and
 * the external "Pay in vendor app" deep link. Spin never handles payments.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  MachineStatusView,
  PublicConfigResponse,
  ReportKind,
  ReportResponse,
  RoomInfo,
  WatchResponse,
} from '@spin/shared';
import { ApiError, createWatch, deleteWatch, subscribePush } from '../api';
import { STATE_LABELS, STATE_SYMBOLS, machineTypeLabel, sourceLabel } from '../labels';
import { addLocalWatch, removeLocalWatch, useLocalWatches } from '../localWatches';
import { payAppUrl } from '../pay';
import { ensurePushSubscription } from '../push';
import { clearPersonalStart, readPersonalStart, writePersonalStart } from '../storage';
import { formatCountdown, formatTimeLeft, formatUpdatedAgo } from '../time';

interface MachineSheetProps {
  machine: MachineStatusView;
  room: RoomInfo;
  config: PublicConfigResponse;
  nowMs: number;
  onClose: () => void;
  onReport: (machineId: string, kind: ReportKind) => Promise<ReportResponse>;
}

type NoticeTone = 'success' | 'error' | 'info';

interface SheetNotice {
  tone: NoticeTone;
  text: string;
}

export function MachineSheet({
  machine,
  room,
  config,
  nowMs,
  onClose,
  onReport,
}: MachineSheetProps) {
  const sheetRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const [pendingAction, setPendingAction] = useState<ReportKind | null>(null);
  const [watchBusy, setWatchBusy] = useState(false);
  const [notice, setNotice] = useState<SheetNotice | null>(null);
  const [personalStart, setPersonalStart] = useState<number | null>(() =>
    readPersonalStart(machine.id),
  );
  const localWatches = useLocalWatches();
  const activeDoneWatch = localWatches.find(
    (watch) => watch.kind === 'cycle_done' && watch.machineId === machine.id,
  );

  const pushAvailable = config.pushEnabled && config.vapidPublicKey !== null;
  const busy = pendingAction !== null || watchBusy;

  // Lock background scroll, close on Escape, trap Tab inside the dialog, and
  // restore focus to the card that opened the sheet.
  useEffect(() => {
    const previousOverflow = document.body.style.overflow;
    const previousActive = document.activeElement as HTMLElement | null;
    document.body.style.overflow = 'hidden';
    closeRef.current?.focus();

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key !== 'Tab' || !sheetRef.current) return;
      const focusable = Array.from(
        sheetRef.current.querySelectorAll<HTMLElement>(
          'button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((element) => element.offsetParent !== null);
      if (focusable.length === 0) return;
      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener('keydown', onKeyDown);
      previousActive?.focus?.();
    };
  }, [onClose]);

  const serverRemainingMs =
    (machine.state === 'in_use' || machine.state === 'finishing') && machine.estimatedEndAt
      ? Date.parse(machine.estimatedEndAt) - nowMs
      : null;

  const personalRemainingMs = useMemo(() => {
    if (personalStart === null) return null;
    return personalStart + machine.cycleMinutes * 60_000 - nowMs;
  }, [personalStart, machine.cycleMinutes, nowMs]);

  const personalExpired = personalRemainingMs !== null && personalRemainingMs <= 0;
  const showPersonalCountdown = personalStart !== null && personalRemainingMs !== null;
  const showDoneNotify =
    pushAvailable &&
    (activeDoneWatch !== undefined ||
      (personalStart !== null && !personalExpired) ||
      machine.state === 'in_use' ||
      machine.state === 'finishing');

  const payUrl = payAppUrl(config);

  const handleReport = async (kind: ReportKind): Promise<void> => {
    if (busy) return;
    setPendingAction(kind);
    setNotice(null);
    try {
      const response = await onReport(machine.id, kind);
      if (!response.applied) {
        setNotice({
          tone: 'info',
          text: 'Report saved, but student reports are not enabled on this server right now.',
        });
        return;
      }
      if (kind === 'started') {
        const startedAt = Date.now();
        writePersonalStart(machine.id, startedAt);
        setPersonalStart(startedAt);
        setNotice({
          tone: 'success',
          text: `Countdown started for ${machine.cycleMinutes} minutes.`,
        });
      } else if (kind === 'wrong') {
        setNotice({
          tone: 'success',
          text: 'Thanks — we’ll show this machine as unknown for the next 10 minutes.',
        });
      } else if (kind === 'broken') {
        setNotice({
          tone: 'success',
          text: 'Thanks — we’ve marked this machine broken for the next 10 minutes.',
        });
      } else {
        setNotice({
          tone: 'success',
          text: 'Thanks — we’ve marked this machine as working for the next 10 minutes.',
        });
      }
    } catch (error) {
      setNotice({
        tone: 'error',
        text: error instanceof Error ? error.message : 'Could not send your report. Try again.',
      });
    } finally {
      setPendingAction(null);
    }
  };

  const handleNotifyDone = async (): Promise<void> => {
    if (busy || !pushAvailable || !config.vapidPublicKey) return;
    setWatchBusy(true);
    setNotice(null);
    try {
      if (activeDoneWatch) {
        try {
          await deleteWatch(activeDoneWatch.id);
        } catch (error) {
          if (!(error instanceof ApiError && error.status === 404)) throw error;
        }
        removeLocalWatch(activeDoneWatch.id);
        setNotice({ tone: 'info', text: 'Cycle-done notification cancelled.' });
        return;
      }

      const subscription = await ensurePushSubscription(config.vapidPublicKey);
      await subscribePush(subscription);
      const response: WatchResponse = await createWatch({
        kind: 'cycle_done',
        machineId: machine.id,
      });
      addLocalWatch({
        id: response.watch.id,
        kind: 'cycle_done',
        roomId: null,
        machineType: null,
        machineId: machine.id,
        createdAt: response.watch.createdAt,
      });
      setNotice({
        tone: 'success',
        text: 'We’ll notify you when this cycle is done.',
      });
    } catch (error) {
      setNotice({
        tone: 'error',
        text: error instanceof Error ? error.message : 'Could not set up the notification.',
      });
    } finally {
      setWatchBusy(false);
    }
  };

  const handleClosePersonal = (): void => {
    clearPersonalStart(machine.id);
    setPersonalStart(null);
    setNotice({ tone: 'info', text: 'Personal countdown cleared.' });
  };

  const statusLine =
    serverRemainingMs !== null && Number.isFinite(serverRemainingMs)
      ? formatTimeLeft(serverRemainingMs)
      : machine.state === 'free'
        ? 'Ready to use'
        : machine.state === 'broken'
          ? 'Out of order'
          : machine.state === 'unknown'
            ? 'No recent data'
            : 'Running';

  return (
    <div
      className="sheet-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={sheetRef}
        className="sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="sheet-title"
        aria-describedby="sheet-status-line"
        aria-busy={busy}
      >
        <div className="sheet-handle" aria-hidden="true" />
        <header className="sheet-header">
          <div>
            <p className="eyebrow">
              {machineTypeLabel(machine.type)} · {room.name}
            </p>
            <h2 id="sheet-title" className="sheet-title">
              {machine.label}
              <span className={`state-pill state-${machine.state}`}>
                <span className="state-pill-mark" aria-hidden="true">
                  {STATE_SYMBOLS[machine.state]}
                </span>
                {STATE_LABELS[machine.state]}
              </span>
            </h2>
          </div>
          <button
            ref={closeRef}
            type="button"
            className="sheet-close"
            onClick={onClose}
            aria-label="Close machine details"
          >
            <span aria-hidden="true">✕</span>
          </button>
        </header>

        <p id="sheet-status-line" className="sheet-status-line">
          <strong>{statusLine}</strong>
          <span>
            {formatUpdatedAgo(machine.lastUpdated, nowMs)} · source {sourceLabel(machine.source)}
          </span>
        </p>

        {showPersonalCountdown && personalRemainingMs !== null && (
          <div className="personal-countdown" role="timer" aria-label="Your personal laundry countdown">
            <div>
              <p className="personal-label">Your countdown</p>
              <p className="personal-time">
                {personalRemainingMs > 0 ? formatCountdown(personalRemainingMs) : 'Done'}
              </p>
              <p className="personal-sub">
                {personalRemainingMs > 0
                  ? 'left on your cycle'
                  : 'Your cycle should be finished.'}
              </p>
            </div>
            <button type="button" className="text-btn" onClick={handleClosePersonal}>
              Clear
            </button>
          </div>
        )}

        {notice && (
          <p
            className={`sheet-message tone-${notice.tone}`}
            role={notice.tone === 'error' ? 'alert' : 'status'}
          >
            {notice.text}
          </p>
        )}

        <div className="sheet-actions">
          <button
            type="button"
            className="action-btn action-primary"
            onClick={() => void handleReport('started')}
            disabled={busy}
          >
            <span className="action-title">
              {pendingAction === 'started' ? 'Starting…' : 'I just started this'}
            </span>
            <span className="action-sub">
              Start a {machine.cycleMinutes}-minute personal countdown
            </span>
          </button>

          {showDoneNotify && (
            <button
              type="button"
              className={`action-btn action-notify${activeDoneWatch ? ' is-active' : ''}`}
              onClick={() => void handleNotifyDone()}
              disabled={busy}
              aria-pressed={activeDoneWatch !== undefined}
            >
              <span className="action-title">
                {watchBusy
                  ? 'Working…'
                  : activeDoneWatch
                    ? 'Watching for cycle end — tap to cancel'
                    : 'Notify me when done'}
              </span>
              <span className="action-sub">
                {activeDoneWatch
                  ? 'You’ll get a push notification when this machine frees up.'
                  : 'Send a push notification when this machine is free.'}
              </span>
            </button>
          )}

          <button
            type="button"
            className="action-btn"
            onClick={() => void handleReport('wrong')}
            disabled={busy}
          >
            <span className="action-title">
              {pendingAction === 'wrong' ? 'Sending…' : 'Status looks wrong'}
            </span>
            <span className="action-sub">Show this machine as unknown for 10 minutes</span>
          </button>

          <button
            type="button"
            className="action-btn"
            onClick={() => void handleReport('broken')}
            disabled={busy}
          >
            <span className="action-title">
              {pendingAction === 'broken' ? 'Sending…' : 'Report broken'}
            </span>
            <span className="action-sub">Let other students know it’s out of order</span>
          </button>

          {machine.state === 'broken' && (
            <button
              type="button"
              className="action-btn"
              onClick={() => void handleReport('fixed')}
              disabled={busy}
            >
              <span className="action-title">
                {pendingAction === 'fixed' ? 'Sending…' : 'It’s working again'}
              </span>
              <span className="action-sub">Mark this machine as fixed for 10 minutes</span>
            </button>
          )}

          <a
            className="action-btn action-pay"
            href={payUrl}
            target="_blank"
            rel="noopener noreferrer"
          >
            <span className="action-title">
              Pay in vendor app <span aria-hidden="true">↗</span>
            </span>
            <span className="action-sub">
              Opens the vendor app or app store. Payments never happen in Spin.
            </span>
          </a>
        </div>

        <p className="sheet-footnote">
          Spin never handles payments, cards, or vendor account details.
        </p>
      </div>
    </div>
  );
}
