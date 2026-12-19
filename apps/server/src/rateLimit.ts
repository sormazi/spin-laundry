/**
 * In-memory sliding-window rate limiting for report endpoints, keyed per
 * device and per IP. In-memory is deliberate for the single-process MVP; a
 * multi-instance deployment would move this to a shared store.
 */

export type RateLimitResult =
  | { allowed: true }
  | { allowed: false; scope: 'device' | 'ip'; retryAfterSec: number };

class SlidingWindowLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  private prune(key: string, nowMs: number): number[] {
    const cutoff = nowMs - this.windowMs;
    const existing = this.hits.get(key);
    if (!existing) return [];
    // Keep entries strictly newer than the cutoff; at cutoff they have expired.
    const active = existing.filter((timestamp) => timestamp > cutoff);
    if (active.length === 0) this.hits.delete(key);
    else this.hits.set(key, active);
    return active;
  }

  /** Returns 0 when allowed, otherwise seconds until the next slot opens. */
  check(key: string, nowMs: number): number {
    const active = this.prune(key, nowMs);
    if (active.length < this.limit) return 0;
    const oldest = active[0];
    if (oldest === undefined) return 0;
    const waitMs = oldest + this.windowMs - nowMs;
    return Math.max(1, Math.ceil(waitMs / 1000));
  }

  record(key: string, nowMs: number): void {
    const active = this.prune(key, nowMs);
    active.push(nowMs);
    this.hits.set(key, active);
  }
}

export interface ReportRateLimiterOptions {
  perDevice: number;
  perIp: number;
  windowMs: number;
}

export class ReportRateLimiter {
  private readonly devices: SlidingWindowLimiter;
  private readonly ips: SlidingWindowLimiter;

  constructor(options: ReportRateLimiterOptions) {
    this.devices = new SlidingWindowLimiter(options.perDevice, options.windowMs);
    this.ips = new SlidingWindowLimiter(options.perIp, options.windowMs);
  }

  /**
   * Atomically check both limits and record a hit only if both allow it.
   * A denied IP check does not consume the device's quota.
   */
  consume(deviceId: string, ip: string, nowMs: number): RateLimitResult {
    const deviceKey = `device:${deviceId}`;
    const ipKey = `ip:${ip}`;

    const deviceWait = this.devices.check(deviceKey, nowMs);
    if (deviceWait > 0) return { allowed: false, scope: 'device', retryAfterSec: deviceWait };

    const ipWait = this.ips.check(ipKey, nowMs);
    if (ipWait > 0) return { allowed: false, scope: 'ip', retryAfterSec: ipWait };

    this.devices.record(deviceKey, nowMs);
    this.ips.record(ipKey, nowMs);
    return { allowed: true };
  }
}
