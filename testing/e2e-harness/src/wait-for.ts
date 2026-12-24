import { waitFor as waitForAttempt } from '@zgeoff/testing';
import type { WaitForOptions } from '@zgeoff/testing';
import * as z from 'zod';

// A guest boots and a dev instance restarts in seconds, not the unit tests' milliseconds, so a
// journey polls slower and longer, and names what it waited for when it gives up. An answer that
// does not parse will not parse on the next try, so the wait ends there with the parse error.
export async function waitFor<T>(
  what: string,
  attempt: () => Promise<T> | T,
  options: Readonly<Omit<WaitForOptions, 'label'>> = {},
): Promise<T> {
  const outcome = await waitForAttempt(
    async () => {
      try {
        return { isRead: true, value: await attempt() } as const;
      } catch (error) {
        if (error instanceof z.ZodError || error instanceof SyntaxError) {
          return { isRead: false, error } as const;
        }

        throw error;
      }
    },
    { intervalMs: 500, timeoutMs: 60_000, ...options, label: what },
  );

  if (!outcome.isRead) {
    throw new Error(`cannot parse what was read for ${what}: ${outcome.error.message}`, {
      cause: outcome.error,
    });
  }

  return outcome.value;
}
