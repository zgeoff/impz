import { waitFor } from './wait-for';

// Waits for a real stretch of time to pass, for a journey whose contract is a dwell that outlasts
// a timer inside impd or the CLI.
export async function waitUntilElapsed(durationMs: number): Promise<void> {
  const deadlineMs = performance.now() + durationMs;

  await waitFor(
    `${String(durationMs)} ms to pass`,
    () => {
      if (performance.now() < deadlineMs) {
        throw new Error('the dwell has not ended');
      }
    },
    { intervalMs: 100, timeoutMs: durationMs + 10_000 },
  );
}
