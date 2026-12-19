/**
 * Custom service worker (vite-plugin-pwa injectManifest): precaches the app
 * shell with Workbox and handles Web Push + notification clicks. Kept free of
 * WebWorker lib types so it typechecks alongside the DOM app code.
 */
import { cleanupOutdatedCaches, precacheAndRoute } from 'workbox-precaching';

interface ExtendableEventLike {
  waitUntil(promise: Promise<unknown>): void;
}

interface PushEventLike extends ExtendableEventLike {
  data: { text(): string; json(): unknown } | null;
}

interface NotificationClickEventLike extends ExtendableEventLike {
  notification: {
    data?: unknown;
    close(): void;
  };
}

interface WindowClientLike {
  url: string;
  focus(): Promise<unknown>;
  navigate?(url: string): Promise<unknown>;
}

interface ClientsLike {
  matchAll(options?: { type?: 'window'; includeUncontrolled?: boolean }): Promise<WindowClientLike[]>;
  openWindow(url: string): Promise<unknown>;
}

interface SpinServiceWorkerScope {
  __WB_MANIFEST: Parameters<typeof precacheAndRoute>[0];
  addEventListener(type: 'push', listener: (event: PushEventLike) => void): void;
  addEventListener(
    type: 'notificationclick',
    listener: (event: NotificationClickEventLike) => void,
  ): void;
  clients: ClientsLike;
  registration: {
    showNotification(title: string, options?: Record<string, unknown>): Promise<void>;
  };
  location: { origin: string };
}

declare const self: SpinServiceWorkerScope;

cleanupOutdatedCaches();
precacheAndRoute(self.__WB_MANIFEST);

interface PushPayload {
  title?: string;
  body?: string;
  url?: string;
  tag?: string;
}

self.addEventListener('push', (event) => {
  let payload: Required<Pick<PushPayload, 'title' | 'body' | 'url'>> & { tag?: string } = {
    title: 'Spin',
    body: 'Laundry update',
    url: '/',
  };
  if (event.data) {
    try {
      const parsed = event.data.json() as PushPayload;
      payload = {
        title: typeof parsed.title === 'string' ? parsed.title : payload.title,
        body: typeof parsed.body === 'string' ? parsed.body : payload.body,
        url: typeof parsed.url === 'string' ? parsed.url : payload.url,
        ...(typeof parsed.tag === 'string' ? { tag: parsed.tag } : {}),
      };
    } catch {
      const text = event.data.text();
      if (text) payload.body = text;
    }
  }

  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: payload.body,
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
      ...(payload.tag ? { tag: payload.tag } : {}),
      data: { url: payload.url },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification.data as { url?: string } | undefined;
  const relativeUrl = typeof data?.url === 'string' ? data.url : '/';
  const targetUrl = new URL(relativeUrl, self.location.origin).href;

  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const existing = windows.find((client) => client.url.startsWith(self.location.origin));
      if (existing) {
        await existing.focus();
        if (existing.navigate) await existing.navigate(targetUrl);
        return;
      }
      await self.clients.openWindow(targetUrl);
    })(),
  );
});
