/**
 * Web Push delivery via the `web-push` library. VAPID keys come from env; if
 * either key is missing (or invalid) push is cleanly disabled: the API still
 * runs and the web app hides notification affordances.
 */

import * as webpush from 'web-push';
import type { Env } from './env.js';
import type { Db } from './db.js';

export interface PushPayload {
  title: string;
  body: string;
  url: string;
  tag?: string;
}

export interface PushSendResult {
  sent: number;
  removed: number;
  failed: number;
}

export interface PushService {
  readonly enabled: boolean;
  readonly publicKey: string | null;
  sendToDevice(db: Db, deviceId: string, payload: PushPayload): Promise<PushSendResult>;
}

interface SubscriptionRow {
  id: number;
  endpoint: string;
  keys: string;
}

interface PushLogger {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
}

interface StoredKeys {
  p256dh?: unknown;
  auth?: unknown;
}

export function createPushService(env: Env, logger: PushLogger = console): PushService {
  const { publicKey, privateKey, subject } = env.vapid;
  if (!publicKey || !privateKey) {
    return {
      enabled: false,
      publicKey: null,
      async sendToDevice() {
        return { sent: 0, removed: 0, failed: 0 };
      },
    };
  }

  try {
    webpush.setVapidDetails(subject, publicKey, privateKey);
  } catch (error) {
    logger.error(
      '[push] VAPID configuration is invalid; push notifications are disabled:',
      error instanceof Error ? error.message : error,
    );
    return {
      enabled: false,
      publicKey: null,
      async sendToDevice() {
        return { sent: 0, removed: 0, failed: 0 };
      },
    };
  }

  return {
    enabled: true,
    publicKey,
    async sendToDevice(db: Db, deviceId: string, payload: PushPayload): Promise<PushSendResult> {
      const subscriptions = db
        .prepare('SELECT id, endpoint, keys FROM push_subscriptions WHERE device_id = ?')
        .all(deviceId) as SubscriptionRow[];
      const result: PushSendResult = { sent: 0, removed: 0, failed: 0 };
      if (subscriptions.length === 0) return result;

      const body = JSON.stringify(payload);
      for (const row of subscriptions) {
        try {
          const parsed = JSON.parse(row.keys) as StoredKeys;
          if (typeof parsed.p256dh !== 'string' || typeof parsed.auth !== 'string') {
            throw new Error('stored subscription keys are malformed');
          }
          await webpush.sendNotification(
            {
              endpoint: row.endpoint,
              keys: { p256dh: parsed.p256dh, auth: parsed.auth },
            },
            body,
            { TTL: 300 },
          );
          result.sent += 1;
        } catch (error) {
          const statusCode = (error as { statusCode?: number }).statusCode;
          if (statusCode === 404 || statusCode === 410) {
            // The browser dropped this subscription; stop trying to use it.
            db.prepare('DELETE FROM push_subscriptions WHERE id = ?').run(row.id);
            result.removed += 1;
          } else {
            result.failed += 1;
            logger.warn(
              '[push] failed to send a notification:',
              error instanceof Error ? error.message : error,
            );
          }
        }
      }
      return result;
    },
  };
}
