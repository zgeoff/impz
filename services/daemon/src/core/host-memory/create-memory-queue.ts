import { AsyncLocalStorage } from 'node:async_hooks';
import invariant from 'tiny-invariant';
import { createPrioritySemaphore } from '../../platform/process/priority-semaphore';
import type { PrioritySemaphore } from '../../platform/process/priority-semaphore';
import { requireOutsideTransaction } from '../tables/require-outside-transaction';

// A boot may ask from its own turn. Work on a victim belongs to the host, outside that
// turn and the caller's operation. Capture the host scope once while wiring impd.
export function createMemoryQueue(): PrioritySemaphore {
  const queue = createPrioritySemaphore(1);
  const runApart = AsyncLocalStorage.snapshot();

  const grants = new AsyncLocalStorage<{ active: boolean }>();

  return {
    run: (priority, task, signal) => {
      requireOutsideTransaction();
      invariant(grants.getStore()?.active !== true, 'nested memory grant');

      return queue.run(
        priority,
        () =>
          runApart(async () => {
            const grant = { active: true };

            try {
              return await grants.run(grant, task);
            } finally {
              grant.active = false;
            }
          }),
        signal,
      );
    },
  };
}
