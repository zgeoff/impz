const FIRST_DELAY_MS = 1000;
const LONGEST_DELAY_MS = 60_000;

// How long the receiver waits before its next call to a sender that has not answered: 1 s for the
// first, doubling to 60 s, with no limit on the number of calls.
export function pickAskDelay(attempt: number): number {
  return Math.min(FIRST_DELAY_MS * 2 ** attempt, LONGEST_DELAY_MS);
}
