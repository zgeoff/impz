const BASE_BACKOFF_MS = 10_000;
const MAX_BACKOFF_MS = 600_000;

// The time after which a seal that has failed `failures` times in a row may run again: 10 s after
// the first failure, doubling, never more than 10 min.
export function buildSealRetryAtMs(failures: number, nowMs: number): number {
  return nowMs + Math.min(BASE_BACKOFF_MS * 2 ** (failures - 1), MAX_BACKOFF_MS);
}
