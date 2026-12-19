/**
 * Browser Web Push helpers and platform quirks. Push is optional: callers
 * only show notification controls when /api/config reports pushEnabled.
 * iOS only delivers Web Push to PWAs installed on the Home Screen, which is
 * why the UI surfaces needsIosInstallHint() as a hint.
 */

export function pushApiSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window
  );
}

export function isIosDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent;
  if (/iPad|iPhone|iPod/.test(ua)) return true;
  // iPadOS 13+ reports as MacIntel but has touch points.
  return navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1;
}

export function isStandalone(): boolean {
  if (typeof window === 'undefined') return false;
  const iosStandalone = (navigator as Navigator & { standalone?: boolean }).standalone === true;
  return iosStandalone || window.matchMedia?.('(display-mode: standalone)').matches === true;
}

export function needsIosInstallHint(): boolean {
  return isIosDevice() && !isStandalone();
}

/** Convert a URL-safe base64 VAPID public key into bytes for PushManager. */
export function urlBase64ToUint8Array(base64: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64.length % 4)) % 4);
  const normalized = (base64 + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = window.atob(normalized);
  const buffer = new ArrayBuffer(raw.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error(message)), timeoutMs);
    promise.then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        window.clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

async function getServiceWorkerRegistration(): Promise<ServiceWorkerRegistration> {
  const existing = await navigator.serviceWorker.getRegistration();
  if (!existing) {
    throw new Error(
      'Notifications are not available in this preview. Reload the installed app, or try again after the app has finished loading.',
    );
  }
  return withTimeout(
    navigator.serviceWorker.ready,
    8000,
    'The notification service worker is still starting. Reload and try again.',
  );
}

/**
 * Ask for permission if needed, subscribe this browser to Web Push with the
 * server's VAPID public key, and return the subscription JSON to POST to
 * /api/push/subscribe. Must be called from a user gesture.
 */
export async function ensurePushSubscription(vapidPublicKey: string): Promise<PushSubscriptionJSON> {
  if (!pushApiSupported()) {
    throw new Error('This browser does not support notifications.');
  }
  if (Notification.permission === 'denied') {
    throw new Error(
      'Notifications are blocked for Spin. Allow them in your browser settings, then try again.',
    );
  }
  if (Notification.permission === 'default') {
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') {
      throw new Error('Notification permission was not granted.');
    }
  }

  const registration = await getServiceWorkerRegistration();
  let subscription = await registration.pushManager.getSubscription();
  if (!subscription) {
    subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(vapidPublicKey),
    });
  }
  const json = subscription.toJSON();
  if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) {
    throw new Error('The browser returned an incomplete push subscription. Try again.');
  }
  return json;
}
