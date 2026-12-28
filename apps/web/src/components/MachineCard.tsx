/**
 * Tappable machine card for the room grid. Shows label, state as text + shape
 * + border, a live countdown for in-use/finishing/awaiting-pickup machines, a
 * "how we know" trust badge (timer / reported Nm ago / no recent data), and
 * an "updated Ns ago" line. Never color alone.
 */
import type { CSSProperties } from 'react';
import type { MachineStatusView, StatusBasis } from '@spin/shared';
import {
  BASIS_LABELS,
  BASIS_SYMBOLS,
  STATE_LABELS,
  STATE_SYMBOLS,
  sourceLabel,
} from '../labels';
import { formatAgeShort, formatCountdown, formatTimeLeft, formatUpdatedAgo } from '../time';

interface MachineCardProps {
  machine: MachineStatusView;
  nowMs: number;
  onSelect: (machine: MachineStatusView) => void;
  style?: CSSProperties;
}

function detailText(machine: MachineStatusView, nowMs: number): string {
  if (machine.state === 'done_awaiting_pickup') {
    const autoFreeMs = machine.autoFreeAt ? Date.parse(machine.autoFreeAt) : Number.NaN;
    if (Number.isFinite(autoFreeMs)) {
      return `free in ${formatCountdown(Math.max(0, autoFreeMs - nowMs))}`;
    }
    return 'Done — pick up';
  }

  const remainingMs =
    machine.state === 'in_use' || machine.state === 'finishing'
      ? machine.estimatedEndAt
        ? Date.parse(machine.estimatedEndAt) - nowMs
        : null
      : null;

  if (remainingMs !== null && Number.isFinite(remainingMs)) {
    return formatTimeLeft(remainingMs);
  }
  switch (machine.state) {
    case 'free':
      return 'Ready to use';
    case 'broken':
      return 'Out of order';
    case 'in_use':
      return 'Running';
    case 'finishing':
      return 'Almost done';
    case 'unknown':
    default:
      return 'No recent data';
  }
}

interface BasisInfo {
  key: StatusBasis;
  symbol: string;
  text: string;
}

function basisInfo(machine: MachineStatusView, nowMs: number): BasisInfo {
  if (machine.state === 'unknown' || machine.basis === 'none' || !machine.lastUpdated) {
    return { key: 'none', symbol: BASIS_SYMBOLS.none, text: BASIS_LABELS.none };
  }
  if (machine.basis === 'timer') {
    return { key: 'timer', symbol: BASIS_SYMBOLS.timer, text: BASIS_LABELS.timer };
  }
  return {
    key: 'report',
    symbol: BASIS_SYMBOLS.report,
    text: `reported ${formatAgeShort(machine.lastUpdated, nowMs)}`,
  };
}

export function MachineCard({ machine, nowMs, onSelect, style }: MachineCardProps) {
  const detail = detailText(machine, nowMs);
  const ageText = formatUpdatedAgo(machine.lastUpdated, nowMs);
  const source = sourceLabel(machine.source);
  const stateLabel = STATE_LABELS[machine.state];
  const basis = basisInfo(machine, nowMs);
  const ariaLabel = `${machine.label}, ${machine.type}, ${stateLabel}. ${detail}. How we know: ${basis.text}. ${ageText}. Source ${source}. Open details.`;

  return (
    <button
      type="button"
      className={`machine-card state-${machine.state}`}
      style={style}
      onClick={() => onSelect(machine)}
      aria-label={ariaLabel}
      aria-haspopup="dialog"
    >
      <span className="machine-head">
        <span className="machine-label">{machine.label}</span>
        <span className="machine-mark" aria-hidden="true">
          {STATE_SYMBOLS[machine.state]}
        </span>
      </span>
      <span className="machine-state">{stateLabel}</span>
      <span className="machine-detail">{detail}</span>
      <span className={`machine-basis basis-${basis.key}`} data-basis={basis.key}>
        <span className="machine-basis-icon" aria-hidden="true">
          {basis.symbol}
        </span>
        <span className="machine-basis-text">{basis.text}</span>
      </span>
      <span className="machine-meta">
        <span className="machine-updated">{ageText}</span>
        <span className="machine-source" title={`Source: ${machine.source ?? 'none'}`}>
          {source}
        </span>
      </span>
    </button>
  );
}
