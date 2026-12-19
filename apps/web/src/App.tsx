/**
 * App shell: tiny hash router (#/, #/room/:id, #/about), public config fetch
 * (pay link + push availability + poll interval), and page dispatch. Hash
 * routing lets the production server serve one static index.html and makes
 * push notification links work from any PWA launch state.
 */
import { useEffect, useState } from 'react';
import type { PublicConfigResponse } from '@spin/shared';
import { fetchConfig } from './api';
import { AboutPage } from './pages/AboutPage';
import { HomePage } from './pages/HomePage';
import { RoomPage } from './pages/RoomPage';

type Route =
  | { name: 'home' }
  | { name: 'room'; roomId: string }
  | { name: 'about' };

const DEFAULT_CONFIG: PublicConfigResponse = {
  payDeeplinkUrl: null,
  pushEnabled: false,
  vapidPublicKey: null,
  clientPollIntervalSec: 20,
};

function parseRoute(hash: string): Route {
  const path = hash.replace(/^#/, '') || '/';
  if (path === '/about' || path.startsWith('/about?')) return { name: 'about' };
  const roomMatch = /^\/room\/([^/?#]+)/.exec(path);
  if (roomMatch?.[1]) {
    try {
      return { name: 'room', roomId: decodeURIComponent(roomMatch[1]) };
    } catch {
      return { name: 'home' };
    }
  }
  return { name: 'home' };
}

function useHashRoute(): Route {
  const [route, setRoute] = useState<Route>(() => parseRoute(window.location.hash));

  useEffect(() => {
    const onHashChange = (): void => setRoute(parseRoute(window.location.hash));
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  return route;
}

export function App() {
  const route = useHashRoute();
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

  const routeKey = route.name === 'room' ? `room:${route.roomId}` : route.name;

  useEffect(() => {
    window.scrollTo({ top: 0, behavior: 'auto' });
    if (route.name === 'home') document.title = 'Spin — NYU laundry availability';
    if (route.name === 'about') document.title = 'About & privacy — Spin';
    if (route.name === 'room') document.title = 'Laundry room — Spin';
  }, [routeKey, route.name]);

  if (route.name === 'about') return <AboutPage />;
  if (route.name === 'room') {
    return <RoomPage roomId={route.roomId} config={config} />;
  }
  return <HomePage intervalSec={config.clientPollIntervalSec || 20} />;
}
