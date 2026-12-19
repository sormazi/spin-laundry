/**
 * Tappable machine card for the room grid. Shows label, state as text + color
 * + symbol, a live countdown for in-use/finishing machines, and a small
 * "updated Ns ago" plus source indicator. States: free = green, finishing =
 * amber, in_use = red, broken = grey with strikethrough, unknown = dashed.
 */
import type { CSSProperties } from 'react';
import type { MachineStatusView } from '@spin/shared';
import { STATE_LABELS, STATE_SYMBOLS, sourceLabel } from '../labels';
import { formatTimeLeft, formatUpdatedAgo } from '../time';

interface MachineCardProps {
  machine: MachineStatusView;
  nowMs: number;
  onSelect: (machine: MachineStatusView) => void;
  style?: CSSProperties;
}

function detailText(machine: MachineStatusView, nowMs: number): string {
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

export function MachineCard({ machine, nowMs, onSelect, style }: MachineCardProps) {
  const detail = detailText(machine, nowMs);
  const ageText = formatUpdatedAgo(machine.lastUpdated, nowMs);
  const source = sourceLabel(machine.source);
  const stateLabel = STATE_LABELS[machine.state];
  const ariaLabel = `${machine.label}, ${machine.type}, ${stateLabel}. ${detail}. ${ageText}. Source ${source}. Open details.`;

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
      <span className="machine-meta">
        <span className="machine-updated">{ageText}</span>
        <span className="machine-source" title={`Source: ${machine.source ?? 'none'}`}>
          {source}
        </span>
      </span>
    </button>
  );
}
