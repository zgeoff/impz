import { onTestFinished, spyOn } from 'bun:test';
import type { MutationStatus, QueryClient } from '@tanstack/react-query';
import invariant from 'tiny-invariant';

// Arm immediately before submission. Let the first attempt run, then hold the next
// attempt in TanStack's own pause state instead of waiting out its delay.
export function holdMutationRetry(client: QueryClient) {
  const cache = client.getMutationCache();
  const canRun = cache.canRun.bind(cache);

  const paused = Promise.withResolvers<{
    readonly delay: number;
    readonly status: MutationStatus;
    readonly resume: () => Promise<unknown>;
  }>();

  const unsubscribe = cache.subscribe((event) => {
    if (event.type !== 'added') {
      return;
    }

    unsubscribe();

    const target = event.mutation;
    const delay = target.options.retryDelay;

    invariant(typeof delay === 'number', 'the mutation must specify its retry delay');

    target.setOptions({
      ...target.options,
      retryDelay: (failures) => (failures === 0 ? 0 : delay),
    });

    const gate = spyOn(cache, 'canRun').mockImplementation((mutation) => {
      if (mutation !== target || mutation.state.failureCount === 0) {
        return canRun(mutation);
      }

      paused.resolve({
        delay,
        get status() {
          return target.state.status;
        },
        resume: () => {
          gate.mockRestore();

          return target.continue();
        },
      });

      return false;
    });

    onTestFinished(() => {
      gate.mockRestore();
    });
  });

  onTestFinished(unsubscribe);

  return paused.promise;
}
