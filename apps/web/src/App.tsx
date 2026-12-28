/**
 * App shell: client-side routing for deep links (/r/:roomId, /m/:machineId,
 * /admin/posters) plus legacy hash routes, public config fetch, and the
 * remembered-room launch redirect so returning students land on their grid.
 */
import { useEffect, useState } from 'react';
import type { PublicConfigResponse } from '@spin/shared';
import { fetchConfig } from './api';
import { loadLastRoom } from './storage';
import { navigate, useRoute } from './router';
import { AboutPage } from './pages/AboutPage';
import { AdminPostersPage } from './pages/AdminPostersPage';
import { HomePage } from './pages/HomePage';
import { MachineDeepLinkPage } from './pages/MachineDeepLinkPage';
import { RoomPage } from './pages/RoomPage';

const DEFAULT_CONFIG: PublicConfigResponse = {
  payDeeplinkUrl: null,
  pushEnabled: false,
  vapidPublicKey: null,
  clientPollIntervalSec: 20,
};

function useInternalLinks(): void {
  useEffect(() => {
    const onClick = (event: MouseEvent): void => {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      ) {
        return;
      }
      const target = event.target as Element | null;
      const anchor = target?.closest('a');
      if (!anchor) return;
      if (anchor.target === '_blank' || anchor.hasAttribute('download')) return;
      const href = anchor.getAttribute('href');
      if (!href || href.startsWith('#') || href.startsWith('mailto:') || href.startsWith('tel:')) {
        return;
      }
      let url: URL;
      try {
        url = new URL(href, window.location.origin);
      } catch {
        return;
      }
      if (url.origin !== window.location.origin) return;
      if (url.pathname.startsWith('/api/')) return;
      event.preventDefault();
      navigate(`${url.pathname}${url.search}${url.hash}`);
    };
    document.addEventListener('click', onClick);
    return () => document.removeEventListener('click', onClick);
  }, []);
}

export function App() {
  const route = useRoute();
  useInternalLinks();
  const [config, setConfig] = useState<PublicConfigResponse>(DEFAULT_CONFIG);

  useEffect(() => {
    let cancelled = false;
    fetchConfig()
      .then((next) => {
        if (!cancelled) setConfig(next);
      })
      .catch(() => {
        // Config is optional: defaults hide push and use the app-store fallback.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Launching "/" with a remembered room lands the student on their grid.
  const savedRoom = route.name === 'home' && route.launch ? loadLastRoom() : null;
  useEffect(() => {
    if (savedRoom) {
      navigate(`/r/${encodeURIComponent(savedRoom.roomId)}`, { replace: true });
    }
  }, [savedRoom]);

  const routeKey =
    route.name === 'room'
      ? `room:${route.roomId}`
      : route.name === 'machine'
        ? `machine:${route.machineId}:${route.action ?? ''}`
        : route.name;

  useEffect(() => {
    window.scrollTo({ top: 0, behavior: 'auto' });
    if (route.name === 'home') document.title = 'Spin — NYU laundry availability';
    if (route.name === 'about') document.title = 'About & privacy — Spin';
    if (route.name === 'room') document.title = 'Laundry room — Spin';
    if (route.name === 'machine') document.title = 'Machine — Spin';
    if (route.name === 'admin') document.title = 'Posters & QR codes — Spin';
  }, [routeKey, route.name]);

  if (route.name === 'home' && savedRoom) return null;
  if (route.name === 'about') return <AboutPage />;
  if (route.name === 'admin') return <AdminPostersPage />;
  if (route.name === 'room') return <RoomPage roomId={route.roomId} config={config} />;
  if (route.name === 'machine') {
    return (
      <MachineDeepLinkPage
        machineId={route.machineId}
        action={route.action}
        config={config}
      />
    );
  }
  return <HomePage intervalSec={config.clientPollIntervalSec || 20} />;
}
