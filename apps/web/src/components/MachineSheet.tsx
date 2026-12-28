/**
 * Bottom sheet for one machine. Primary action: one-tap "Start this machine"
 * with cycle presets from the machine's cycle_minutes and a remembered
 * "notify me when done" toggle. Prominent one-tap corrections: It's free,
 * In use (~Nm), Broken, Collected. Also keeps the personal countdown, manual
 * done watch, and the external "Pay in vendor app" link. Spin never handles
 * payments.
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
import {
  BASIS_LABELS,
  BASIS_SYMBOLS,
  STATE_LABELS,
  STATE_SYMBOLS,
  machineTypeLabel,
  sourceLabel,
} from '../labels';
import { addLocalWatch, removeLocalWatch, useLocalWatches } from '../localWatches';
import { payAppUrl } from '../pay';
import { ensurePushSubscription, needsIosInstallHint } from '../push';
import {
  clearPersonalStart,
  readNotifyOnStart,
  readPersonalCycleMinutes,
  readPersonalStart,
  writeNotifyOnStart,
  writePersonalStart,
} from '../storage';
import {
  formatAgeShort,
  formatCountdown,
  formatTimeLeft,
  formatUpdatedAgo,
} from '../time';

interface MachineSheetProps {
  machine: MachineStatusView;
  room: RoomInfo;
  config: PublicConfigResponse;
  nowMs: number;
  onClose: () => void;
  onReport: (
    machineId: string,
    kind: ReportKind,
    cycleMinutes?: number,
  ) => Promise<ReportResponse>;
  /** Deep link /m/:id?action=start focuses the primary start action. */
  focusStart?: boolean;
}

type NoticeTone = 'success' | 'error' | 'info';

interface SheetNotice {
  tone: NoticeTone;
  text: string;
}

/** Default plus common shorter cycles pulled from the machine's cycle_minutes. */
export function cyclePresets(cycleMinutes: number): number[] {
  const presets = new Set<number>([cycleMinutes]);
  for (const preset of [30, 45, 60]) {
    if (preset < cycleMinutes) presets.add(preset);
  }
  return [...presets].sort((a, b) => a - b);
}

export function MachineSheet({
  machine,
  room,
  config,
  nowMs,
  onClose,
  onReport,
  focusStart = false,
}: MachineSheetProps) {
  const sheetRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const startRef = useRef<HTMLButtonElement>(null);
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [watchBusy, setWatchBusy] = useState(false);
  const [notice, setNotice] = useState<SheetNotice | null>(null);
  const [personalStart, setPersonalStart] = useState<number | null>(() =>
    readPersonalStart(machine.id),
  );
  const [personalCycleMinutes, setPersonalCycleMinutes] = useState<number | null>(() =>
    readPersonalCycleMinutes(machine.id),
  );
  const [selectedCycle, setSelectedCycle] = useState<number>(() => machine.cycleMinutes);
  const [notifyOnStart, setNotifyOnStart] = useState<boolean>(() => readNotifyOnStart());
  const localWatches = useLocalWatches();
  const activeDoneWatch = localWatches.find(
    (watch) => watch.kind === 'cycle_done' && watch.machineId === machine.id,
  );

  const pushAvailable = config.pushEnabled && config.vapidPublicKey !== null;
  const busy = pendingAction !== null || watchBusy;
  const presets = cyclePresets(machine.cycleMinutes);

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
          'button:not([disabled]), a[href], input:not([disabled]), [tabindex]:not([tabindex="-1"])',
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

  // Deep links with ?action=start focus the primary action instead of Close.
  useEffect(() => {
    if (focusStart) startRef.current?.focus();
  }, [focusStart]);

  const serverRemainingMs =
    (machine.state === 'in_use' || machine.state === 'finishing') && machine.estimatedEndAt
      ? Date.parse(machine.estimatedEndAt) - nowMs
      : null;

  const effectivePersonalCycle = personalCycleMinutes ?? machine.cycleMinutes;
  const personalRemainingMs = useMemo(() => {
    if (personalStart === null) return null;
    return personalStart + effectivePersonalCycle * 60_000 - nowMs;
  }, [personalStart, effectivePersonalCycle, nowMs]);

  const personalExpired = personalRemainingMs !== null && personalRemainingMs <= 0;
  const showPersonalCountdown = personalStart !== null && personalRemainingMs !== null;
  const showDoneNotify =
    pushAvailable &&
    (activeDoneWatch !== undefined ||
      (personalStart !== null && !personalExpired) ||
      machine.state === 'in_use' ||
      machine.state === 'finishing');

  const payUrl = payAppUrl(config);

  const handleStart = async (): Promise<void> => {
    if (busy) return;
    setPendingAction('start');
    setNotice(null);
    try {
      const response = await onReport(machine.id, 'started', selectedCycle);
      const startedAt = Date.now();
      writePersonalStart(machine.id, startedAt, selectedCycle);
      setPersonalStart(startedAt);
      setPersonalCycleMinutes(selectedCycle);

      if (!response.applied) {
        setNotice({
          tone: 'info',
          text: 'Countdown saved on this device, but student reports are not enabled on this server right now.',
        });
        return;
      }

      let extra = '';
      if (pushAvailable && notifyOnStart && config.vapidPublicKey) {
        try {
          const subscription = await ensurePushSubscription(config.vapidPublicKey);
          await subscribePush(subscription);
          const watchResponse: WatchResponse = await createWatch({
            kind: 'cycle_done',
            machineId: machine.id,
          });
          addLocalWatch({
            id: watchResponse.watch.id,
            kind: 'cycle_done',
            roomId: null,
            machineType: null,
            machineId: machine.id,
            createdAt: watchResponse.watch.createdAt,
          });
          extra = ' We’ll notify you when it’s done.';
        } catch (notifyError) {
          extra = ` Couldn’t turn on the done notification: ${
            notifyError instanceof Error ? notifyError.message : 'unknown error'
          }`;
        }
      }
      setNotice({
        tone: 'success',
        text: `Started — ${selectedCycle}-minute countdown running for everyone.${extra}`,
      });
    } catch (error) {
      setNotice({
        tone: 'error',
        text: error instanceof Error ? error.message : 'Could not start the machine. Try again.',
      });
    } finally {
      setPendingAction(null);
    }
  };

  const handleCorrection = async (kind: ReportKind, cycleMinutes?: number): Promise<void> => {
    if (busy) return;
    setPendingAction(kind);
    setNotice(null);
    try {
      const response = await onReport(machine.id, kind, cycleMinutes);
      if (!response.applied) {
        setNotice({
          tone: 'info',
          text: 'Report saved, but student reports are not enabled on this server right now.',
        });
        return;
      }
      if (kind === 'fixed') {
        if (personalStart !== null) {
          clearPersonalStart(machine.id);
          setPersonalStart(null);
          setPersonalCycleMinutes(null);
        }
        setNotice({
          tone: 'success',
          text: 'Thanks — marked free for the next 10 minutes.',
        });
      } else if (kind === 'started') {
        setNotice({
          tone: 'success',
          text: `Thanks — marked in use for about ${cycleMinutes ?? machine.cycleMinutes} minutes.`,
        });
      } else if (kind === 'broken') {
        setNotice({
          tone: 'success',
          text: 'Thanks — marked broken for the next 10 minutes.',
        });
      } else if (kind === 'collected') {
        if (personalStart !== null) {
          clearPersonalStart(machine.id);
          setPersonalStart(null);
          setPersonalCycleMinutes(null);
        }
        setNotice({
          tone: 'success',
          text: 'Thanks — marked collected. This machine is free now.',
        });
      } else {
        setNotice({
          tone: 'success',
          text: 'Thanks — showing this machine as unknown for the next 10 minutes.',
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
    setPersonalCycleMinutes(null);
    setNotice({ tone: 'info', text: 'Personal countdown cleared.' });
  };

  const basisKey =
    machine.state === 'unknown' || machine.basis === 'none' || !machine.lastUpdated
      ? 'none'
      : machine.basis;
  const basisText =
    basisKey === 'none'
      ? BASIS_LABELS.none
      : basisKey === 'timer'
        ? BASIS_LABELS.timer
        : `reported ${formatAgeShort(machine.lastUpdated, nowMs)}`;

  let statusLine: string;
  if (machine.state === 'done_awaiting_pickup') {
    const autoFreeMs = machine.autoFreeAt ? Date.parse(machine.autoFreeAt) - nowMs : Number.NaN;
    statusLine = Number.isFinite(autoFreeMs)
      ? `Done — free in ${formatCountdown(Math.max(0, autoFreeMs))} if not collected`
      : 'Done — awaiting pickup';
  } else if (serverRemainingMs !== null && Number.isFinite(serverRemainingMs)) {
    statusLine = formatTimeLeft(serverRemainingMs);
  } else if (machine.state === 'free') {
    statusLine = 'Ready to use';
  } else if (machine.state === 'broken') {
    statusLine = 'Out of order';
  } else if (machine.state === 'unknown') {
    statusLine = 'No recent data';
  } else {
    statusLine = 'Running';
  }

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
          <span className={`sheet-basis basis-${basisKey}`}>
            <span aria-hidden="true">{BASIS_SYMBOLS[basisKey]}</span> {basisText}
          </span>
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
                  ? `left on your ${effectivePersonalCycle}-minute cycle`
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
          <section className="sheet-section start-section" aria-labelledby="start-heading">
            <div className="sheet-section-head">
              <h3 id="start-heading">Loading a machine?</h3>
              {pushAvailable && (
                <label className="notify-toggle">
                  <input
                    type="checkbox"
                    checked={notifyOnStart}
                    onChange={(event) => {
                      const next = event.target.checked;
                      setNotifyOnStart(next);
                      writeNotifyOnStart(next);
                    }}
                    disabled={busy}
                  />
                  <span>Notify me when done</span>
                </label>
              )}
            </div>
            <div className="cycle-presets" role="group" aria-label="Cycle length">
              {presets.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  className={`preset-chip${selectedCycle === preset ? ' is-selected' : ''}`}
                  aria-pressed={selectedCycle === preset}
                  onClick={() => setSelectedCycle(preset)}
                  disabled={busy}
                >
                  {preset} min
                </button>
              ))}
            </div>
            <button
              ref={startRef}
              type="button"
              className="action-btn action-primary action-start"
              onClick={() => void handleStart()}
              disabled={busy}
            >
              <span className="action-title">
                {pendingAction === 'start' ? 'Starting…' : 'Start this machine'}
              </span>
              <span className="action-sub">
                {selectedCycle}-minute countdown for everyone in this room
                {pushAvailable && notifyOnStart ? ' · we’ll notify you when it’s done' : ''}
              </span>
            </button>
          </section>

          {pushAvailable && needsIosInstallHint() && (
            <p className="ios-hint">
              On iPhone or iPad, add Spin to your Home Screen to receive notifications.
            </p>
          )}

          <section className="sheet-section corrections-section" aria-labelledby="corrections-heading">
            <h3 id="corrections-heading">One-tap update</h3>
            <div className="correction-grid">
              <button
                type="button"
                className="correction-btn correction-free"
                onClick={() => void handleCorrection('fixed')}
                disabled={busy}
              >
                <span className="correction-title">
                  {pendingAction === 'fixed' ? 'Saving…' : "It's free"}
                </span>
                <span className="correction-sub">
                  <span aria-hidden="true">✓</span> Available now
                </span>
              </button>
              <button
                type="button"
                className="correction-btn correction-in-use"
                onClick={() => void handleCorrection('started', machine.cycleMinutes)}
                disabled={busy}
              >
                <span className="correction-title">
                  {pendingAction === 'started'
                    ? 'Saving…'
                    : `In use (~${machine.cycleMinutes}m)`}
                </span>
                <span className="correction-sub">
                  <span aria-hidden="true">■</span> Someone is using it
                </span>
              </button>
              <button
                type="button"
                className="correction-btn correction-broken"
                onClick={() => void handleCorrection('broken')}
                disabled={busy}
              >
                <span className="correction-title">
                  {pendingAction === 'broken' ? 'Saving…' : 'Broken'}
                </span>
                <span className="correction-sub">
                  <span aria-hidden="true">✕</span> Out of order
                </span>
              </button>
              <button
                type="button"
                className="correction-btn correction-collected"
                onClick={() => void handleCorrection('collected')}
                disabled={busy}
              >
                <span className="correction-title">
                  {pendingAction === 'collected' ? 'Saving…' : 'Collected'}
                </span>
                <span className="correction-sub">
                  <span aria-hidden="true">◉</span> Picked up — free now
                </span>
              </button>
            </div>
          </section>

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
                  ? 'You’ll get a push notification when this cycle is done.'
                  : 'Send a push notification when this machine is done.'}
              </span>
            </button>
          )}

          <button
            type="button"
            className="action-btn action-secondary"
            onClick={() => void handleCorrection('wrong')}
            disabled={busy}
          >
            <span className="action-title">
              {pendingAction === 'wrong' ? 'Sending…' : 'Status looks wrong'}
            </span>
            <span className="action-sub">Show this machine as unknown for 10 minutes</span>
          </button>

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
