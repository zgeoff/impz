import { OperationError } from '@impz/client';
import { waitForImpChange } from '@impz/client/internal';
import type { ToolContext } from './define-tool';

// how long the sleep's own call waits for its end
const CALL_WAIT_SECONDS = 25;

// the two waits stay under the minute after which many MCP clients give up on a call
const LATE_WAIT_MS = 25_000;

type SleepContext = Readonly<Pick<ToolContext, 'client' | 'after' | 'waitSignal'>>;

// Puts an imp to sleep and says how it went, or that it is still pending once the wait is over:
// after 50 s, a cancel, or when the server stops.
export async function runSleep(context: SleepContext, reference: string): Promise<string> {
  const changed = await context.client.imps.sleep({
    name: reference,
    waitSeconds: CALL_WAIT_SECONDS,
  });

  const timeout = new AbortController();

  const cancel = context.after(LATE_WAIT_MS, () => {
    timeout.abort();
  });

  const ends = AbortSignal.any([context.waitSignal, timeout.signal]);

  try {
    const imp = await waitForImpChange(context.client, changed, {
      wanted: 'sleeping',
      signal: ends,
    });

    return `${reference} is ${imp.state}.`;
  } catch (error) {
    if (changed.state === 'running' && ends.aborted && !(error instanceof OperationError)) {
      return `pending: impd is still saving ${reference}. Call imp_inspect to see its state.`;
    }

    throw error;
  } finally {
    cancel();
  }
}
