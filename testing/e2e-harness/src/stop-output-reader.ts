import type { BackgroundWork } from '@zgeoff/std';

// Call it once the child has exited, which ends the output, so the reader has only the rest of it to
// take.
export async function stopOutputReader(
  reader: Pick<BackgroundWork, 'stop'>,
  timeoutMs = 5000,
): Promise<void> {
  const outcome = await reader.stop(timeoutMs);

  if (outcome.unfinished.length > 0) {
    throw new Error(`still running after its child exited: ${outcome.unfinished.join(', ')}`);
  }
}
