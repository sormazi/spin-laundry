/**
 * Tests for environment parsing, especially the STATUS_SOURCES list.
 */
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_STATUS_SOURCES,
  parseEnv,
  parseStatusSources,
} from './env.js';

describe('parseStatusSources', () => {
  it('defaults to report (production self-reporting)', () => {
    expect(parseStatusSources(undefined)).toEqual([...DEFAULT_STATUS_SOURCES]);
    expect(parseStatusSources('')).toEqual(['report']);
    expect(parseEnv({}).statusSources).toEqual(['report']);
  });

  it('parses a comma-separated list, trims, lowercases, and dedupes', () => {
    expect(parseStatusSources(' Hercules , report ,hercules ')).toEqual(['hercules', 'report']);
    expect(parseStatusSources('report')).toEqual(['report']);
  });

  it('rejects unknown or empty lists loudly', () => {
    expect(() => parseStatusSources('simulated,magic')).toThrow(/Unknown source "magic"/);
    expect(() => parseStatusSources(' , , ')).toThrow(/empty/i);
  });
});

describe('parseEnv', () => {
  it('uses documented defaults and treats empty strings as unset', () => {
    const env = parseEnv({
      DATABASE_PATH: '',
      PORT: '',
      HERCULES_BASE_URL: '',
      HERCULES_AUTH_TOKEN: '',
      HERCULES_LOCATION_IDS: '',
      PAY_DEEPLINK_URL: '',
      VAPID_PUBLIC_KEY: '',
      VAPID_PRIVATE_KEY: '',
    });
    expect(env.port).toBe(3000);
    expect(env.host).toBe('0.0.0.0');
    expect(env.databasePath).toMatch(/apps\/server\/data\/spin\.sqlite$/);
    expect(env.statusSources).toEqual(['report']);
    expect(env.pollIntervalSec).toBe(90);
    expect(env.staleAfterSec).toBe(600);
    expect(env.reportOverrideSec).toBe(600);
    expect(env.finishingThresholdSec).toBe(300);
    expect(env.collectGraceSec).toBe(600);
    expect(env.collectNudgeMin).toBe(10);
    expect(env.hercules).toEqual({
      baseUrl: undefined,
      authToken: undefined,
      locationIds: [],
    });
    expect(env.payDeeplinkUrl).toBeNull();
    expect(env.vapid).toEqual({
      publicKey: undefined,
      privateKey: undefined,
      subject: 'mailto:spin@example.com',
    });
    expect(env.reportRateLimit).toEqual({ perDevice: 10, perIp: 30, windowSec: 600 });
  });

  it('parses overrides, VAPID, pay link, and Hercules env', () => {
    const env = parseEnv({
      PORT: '4100',
      HOST: '127.0.0.1',
      DATABASE_PATH: '/tmp/spin-test.sqlite',
      STATUS_SOURCES: 'hercules, report',
      POLL_INTERVAL_SEC: '30',
      STALE_AFTER_SEC: '120',
      REPORT_OVERRIDE_SEC: '45',
      FINISHING_THRESHOLD_SEC: '60',
      COLLECT_GRACE_SEC: '120',
      COLLECT_NUDGE_MIN: '5',
      HERCULES_BASE_URL: 'https://vendor.example',
      HERCULES_AUTH_TOKEN: 'token-123',
      HERCULES_LOCATION_IDS: 'loc-1, loc-2 ,',
      PAY_DEEPLINK_URL: 'https://vendor.example/pay',
      VAPID_PUBLIC_KEY: 'pub',
      VAPID_PRIVATE_KEY: 'priv',
      VAPID_SUBJECT: 'mailto:ops@example.com',
      REPORT_RATE_LIMIT_PER_DEVICE: '4',
      REPORT_RATE_LIMIT_PER_IP: '20',
      REPORT_RATE_WINDOW_SEC: '120',
    });
    expect(env.port).toBe(4100);
    expect(env.host).toBe('127.0.0.1');
    expect(env.statusSources).toEqual(['hercules', 'report']);
    expect(env.pollIntervalSec).toBe(30);
    expect(env.staleAfterSec).toBe(120);
    expect(env.reportOverrideSec).toBe(45);
    expect(env.finishingThresholdSec).toBe(60);
    expect(env.collectGraceSec).toBe(120);
    expect(env.collectNudgeMin).toBe(5);
    expect(env.hercules).toEqual({
      baseUrl: 'https://vendor.example',
      authToken: 'token-123',
      locationIds: ['loc-1', 'loc-2'],
    });
    expect(env.payDeeplinkUrl).toBe('https://vendor.example/pay');
    expect(env.vapid).toEqual({
      publicKey: 'pub',
      privateKey: 'priv',
      subject: 'mailto:ops@example.com',
    });
    expect(env.reportRateLimit).toEqual({ perDevice: 4, perIp: 20, windowSec: 120 });
  });

  it('reports invalid values clearly', () => {
    expect(() => parseEnv({ PORT: 'not-a-port' })).toThrow(/Invalid environment configuration/);
    expect(() => parseEnv({ STATUS_SOURCES: 'simulated,nope' })).toThrow(/Unknown source "nope"/);
    expect(() => parseEnv({ PAY_DEEPLINK_URL: 'not a url' })).toThrow(/PAY_DEEPLINK_URL/);
  });
});
