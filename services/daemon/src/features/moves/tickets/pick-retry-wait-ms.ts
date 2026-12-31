const FIRST_WAIT_MS = 1000;
const LONGEST_WAIT_MS = 60_000;

// The wait before the next try, which doubles with each failure in a row up to a minute
export function pickRetryWaitMs(failures: number): number {
  return Math.min(FIRST_WAIT_MS * 2 ** failures, LONGEST_WAIT_MS);
}
