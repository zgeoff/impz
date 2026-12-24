import { NO_END_MS } from './constants';
import type { LeaseRow } from './types';

// Taking a live lease again, or renewing it, never shortens it.
export function calculateLeaseEnd(
  live: LeaseRow | undefined,
  nowMs: number,
  ttlSeconds: number,
): number | null {
  const untilMs = nowMs + ttlSeconds * 1000;

  if (live === undefined) {
    return untilMs;
  }

  return live.until === null ? null : Math.max(live.until, untilMs);
}

// A hold longer than a Date can tell has no end.
export function calculateHoldEnd(nowMs: number, seconds: number): number | null {
  const untilMs = nowMs + seconds * 1000;

  return untilMs > NO_END_MS ? null : untilMs;
}

// the latest end of the leases, or null for none
export function calculateAwakeUntil(leases: readonly Pick<LeaseRow, 'until'>[]): number | null {
  return leases.length === 0 ? null : Math.max(...leases.map((lease) => lease.until ?? NO_END_MS));
}
