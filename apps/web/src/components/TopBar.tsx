/**
 * Sticky top bar. Home shows the Spin brand on the left; inner pages show a
 * large back link on the left and a compact centered brand. All targets are
 * sized for thumbs (min 44px).
 */
import type { ReactNode } from 'react';

interface TopBarProps {
  back?: { href: string; label: string };
  right?: ReactNode;
}

function Brand({ compact = false }: { compact?: boolean }) {
  return (
    <a className={`brand${compact ? ' brand-compact' : ''}`} href="#/" aria-label="Spin home">
      <img src="/icon.svg" alt="" width={32} height={32} className="brand-mark" />
      <span className="brand-word">Spin</span>
    </a>
  );
}

export function TopBar({ back, right }: TopBarProps) {
  return (
    <header className="topbar">
      <div className={`topbar-inner${back ? ' has-back' : ''}`}>
        {back ? (
          <a className="back-link" href={back.href}>
            <span aria-hidden="true" className="back-arrow">
              ←
            </span>
            <span>{back.label}</span>
          </a>
        ) : (
          <Brand />
        )}
        {back && <Brand compact />}
        <div className="topbar-right">
          {right ?? (
            <a className="top-link" href="#/about">
              About &amp; privacy
            </a>
          )}
        </div>
      </div>
    </header>
  );
}
