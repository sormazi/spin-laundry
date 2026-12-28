/**
 * Tiny client-side router supporting both path deep links (/r/:roomId,
 * /m/:machineId?action=start, /admin/posters, /rooms, /about) and legacy
 * hash routes (#/room/:id, #/about). Deep links are served index.html by the
 * production server and handled here without a reload.
 */
import { useEffect, useState } from 'react';

export type Route =
  | { name: 'home'; launch: boolean }
  | { name: 'room'; roomId: string }
  | { name: 'machine'; machineId: string; action: 'start' | null }
  | { name: 'admin' }
  | { name: 'about' };

const ROUTE_EVENT = 'spin:route-change';

function safeDecode(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function parseHash(hash: string): Route | null {
  if (!hash.startsWith('#/')) return null;
  const path = hash.slice(1).split('?')[0] ?? '/';
  if (path === '/about') return { name: 'about' };
  if (path === '/admin/posters') return { name: 'admin' };
  const roomMatch = /^\/room\/([^/?#]+)/.exec(path);
  if (roomMatch?.[1]) {
    const roomId = safeDecode(roomMatch[1]);
    if (roomId) return { name: 'room', roomId };
  }
  return { name: 'home', launch: false };
}

export function parseLocation(pathname: string, search: string, hash: string): Route {
  const hashRoute = parseHash(hash);
  if (hashRoute) return hashRoute;

  const path = pathname.replace(/\/+$/, '') || '/';
  if (path === '/about') return { name: 'about' };
  if (path === '/admin/posters') return { name: 'admin' };
  if (path === '/rooms') return { name: 'home', launch: false };
  if (path === '/') return { name: 'home', launch: true };

  const roomMatch = /^\/r\/([^/]+)$/.exec(path);
  if (roomMatch?.[1]) {
    const roomId = safeDecode(roomMatch[1]);
    if (roomId) return { name: 'room', roomId };
    return { name: 'home', launch: false };
  }

  const machineMatch = /^\/m\/([^/]+)$/.exec(path);
  if (machineMatch?.[1]) {
    const machineId = safeDecode(machineMatch[1]);
    if (machineId) {
      const action = new URLSearchParams(search).get('action') === 'start' ? 'start' : null;
      return { name: 'machine', machineId, action };
    }
    return { name: 'home', launch: false };
  }

  return { name: 'home', launch: false };
}

function currentRoute(): Route {
  return parseLocation(window.location.pathname, window.location.search, window.location.hash);
}

export function navigate(to: string, options: { replace?: boolean } = {}): void {
  const url = new URL(to, window.location.origin);
  // Keep hash routes working if someone passes one; path routes use history.
  if (url.pathname === window.location.pathname && url.search === window.location.search) {
    if (url.hash !== window.location.hash) {
      if (options.replace) window.history.replaceState(null, '', url);
      else window.history.pushState(null, '', url);
      window.dispatchEvent(new Event(ROUTE_EVENT));
      return;
    }
  }
  if (options.replace) window.history.replaceState(null, '', url);
  else window.history.pushState(null, '', url);
  window.dispatchEvent(new Event(ROUTE_EVENT));
}

export function useRoute(): Route {
  const [route, setRoute] = useState<Route>(() => currentRoute());

  useEffect(() => {
    const update = (): void => setRoute(currentRoute());
    window.addEventListener('popstate', update);
    window.addEventListener('hashchange', update);
    window.addEventListener(ROUTE_EVENT, update);
    return () => {
      window.removeEventListener('popstate', update);
      window.removeEventListener('hashchange', update);
      window.removeEventListener(ROUTE_EVENT, update);
    };
  }, []);

  return route;
}
