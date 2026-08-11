/**
 * Injectable clock.
 *
 * Expiry, spend windows and rate limits are all time-dependent policy checks,
 * so tests need to move time without sleeping.
 */

export interface Clock {
  /** Milliseconds since the Unix epoch. */
  now(): number;
  /** Seconds since the Unix epoch, floored. */
  nowSeconds(): number;
  /** ISO-8601 timestamp for the current instant. */
  nowIso(): string;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  nowSeconds: () => Math.floor(Date.now() / 1000),
  nowIso: () => new Date().toISOString(),
};

/** A clock that only moves when told to. */
export class FixedClock implements Clock {
  private current: number;

  constructor(startMs: number = Date.parse('2026-01-01T00:00:00Z')) {
    this.current = startMs;
  }

  now(): number {
    return this.current;
  }

  nowSeconds(): number {
    return Math.floor(this.current / 1000);
  }

  nowIso(): string {
    return new Date(this.current).toISOString();
  }

  advance(ms: number): void {
    this.current += ms;
  }

  set(ms: number): void {
    this.current = ms;
  }
}
