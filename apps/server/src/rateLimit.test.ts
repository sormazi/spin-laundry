/**
 * Tests for the sliding-window report rate limiter (per device and per IP).
 */
import { describe, expect, it } from 'vitest';
import { ReportRateLimiter } from './rateLimit.js';

describe('ReportRateLimiter', () => {
  it('limits each device within the window and reports retryAfterSec', () => {
    const limiter = new ReportRateLimiter({ perDevice: 2, perIp: 100, windowMs: 60_000 });
    expect(limiter.consume('device-a', '1.1.1.1', 0)).toEqual({ allowed: true });
    expect(limiter.consume('device-a', '1.1.1.1', 10_000)).toEqual({ allowed: true });

    const denied = limiter.consume('device-a', '1.1.1.1', 20_000);
    expect(denied).toEqual({ allowed: false, scope: 'device', retryAfterSec: 40 });

    // Other devices are unaffected by device-a's quota.
    expect(limiter.consume('device-b', '1.1.1.1', 20_000)).toEqual({ allowed: true });

    // Once the oldest hit (t=0) expires, a slot opens.
    expect(limiter.consume('device-a', '1.1.1.1', 59_999)).toMatchObject({
      allowed: false,
      scope: 'device',
    });
    expect(limiter.consume('device-a', '1.1.1.1', 60_000)).toEqual({ allowed: true });
  });

  it('limits per IP across devices', () => {
    const limiter = new ReportRateLimiter({ perDevice: 5, perIp: 2, windowMs: 60_000 });
    expect(limiter.consume('device-a', '2.2.2.2', 0)).toEqual({ allowed: true });
    expect(limiter.consume('device-b', '2.2.2.2', 1_000)).toEqual({ allowed: true });
    const denied = limiter.consume('device-c', '2.2.2.2', 2_000);
    expect(denied).toEqual({ allowed: false, scope: 'ip', retryAfterSec: 58 });

    // A different IP is unaffected.
    expect(limiter.consume('device-c', '3.3.3.3', 2_000)).toEqual({ allowed: true });
  });

  it('does not consume device quota when the IP check denies the request', () => {
    const limiter = new ReportRateLimiter({ perDevice: 1, perIp: 1, windowMs: 60_000 });
    expect(limiter.consume('device-a', 'shared-ip', 0)).toEqual({ allowed: true });
    expect(limiter.consume('device-b', 'shared-ip', 1_000)).toMatchObject({
      allowed: false,
      scope: 'ip',
    });

    // device-b never recorded a hit, so after the IP window expires it can post once.
    expect(limiter.consume('device-b', 'shared-ip', 60_001)).toEqual({ allowed: true });
    const second = limiter.consume('device-b', 'shared-ip', 60_002);
    expect(second).toMatchObject({ allowed: false, scope: 'device' });
  });

  it('reports a minimum retry of one second', () => {
    const limiter = new ReportRateLimiter({ perDevice: 1, perIp: 100, windowMs: 500 });
    expect(limiter.consume('d', 'ip', 0)).toEqual({ allowed: true });
    const denied = limiter.consume('d', 'ip', 490);
    expect(denied).toEqual({ allowed: false, scope: 'device', retryAfterSec: 1 });
  });
});
