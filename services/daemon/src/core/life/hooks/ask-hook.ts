import { startRealTimer } from '../../../platform/process/start-real-timer';
import type { StartTimer } from '../../../platform/process/start-timer';

const HOOK_LIMIT_MS = 10_000;
const CANCELLED = 'the wait for the hook was cancelled';

interface Answered<T> {
  readonly kind: 'answer';
  readonly value: T;
}

interface NoAnswer {
  readonly kind: 'no answer';
  readonly error: Error;
}

interface AskOptions {
  readonly startTimer?: StartTimer | undefined;

  // ends the wait early, as the time limit does
  readonly cancelled?: AbortSignal | undefined;
}

// Waits for a hook no longer than its time limit. The hook's signal aborts when the wait ends without
// an answer. A hook that throws gives no answer either.
export async function askHook<T>(
  hook: (signal: AbortSignal) => Promise<T>,
  options: Readonly<AskOptions> = {},
): Promise<Answered<T> | NoAnswer> {
  const cancelled = options.cancelled;

  if (cancelled?.aborted === true) {
    return { kind: 'no answer', error: new Error(CANCELLED) };
  }

  const startTimer = options.startTimer ?? startRealTimer;

  const limit = new AbortController();

  const ended = Promise.withResolvers<NoAnswer>();

  const endWait = (why: string) => {
    const error = new Error(why);

    ended.resolve({ kind: 'no answer', error });
    limit.abort(error);
  };

  const cancel = () => {
    endWait(CANCELLED);
  };

  const stopTimer = startTimer(() => {
    endWait(`the hook gave no answer in ${String(HOOK_LIMIT_MS / 1000)} s`);
  }, HOOK_LIMIT_MS);

  cancelled?.addEventListener('abort', cancel, { once: true });

  const waitForAnswer = async (): Promise<Answered<T> | NoAnswer> => {
    try {
      return { kind: 'answer', value: await hook(limit.signal) };
    } catch (error) {
      return {
        kind: 'no answer',
        error: error instanceof Error ? error : new Error(String(error)),
      };
    }
  };

  try {
    return await Promise.race([ended.promise, waitForAnswer()]);
  } finally {
    stopTimer();
    cancelled?.removeEventListener('abort', cancel);
  }
}
