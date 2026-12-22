import { toSettledResult } from '@zgeoff/std';

export async function runWithStack<T>(
  body: (stack: Readonly<AsyncDisposableStack>) => Promise<T>,
): Promise<T> {
  const stack = new AsyncDisposableStack();

  // a body that throws before it returns a promise still has its stack released
  const outcome = await toSettledResult(Promise.try(body, stack));

  if (outcome.status === 'fulfilled') {
    await stack.disposeAsync();

    return outcome.value;
  }

  await stack.disposeAsync().catch((releaseError: unknown) => {
    throw new SuppressedError(releaseError, outcome.reason, 'the release failed after the body');
  });

  throw outcome.reason;
}
