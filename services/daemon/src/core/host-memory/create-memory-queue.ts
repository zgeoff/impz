import { AsyncLocalStorage } from 'node:async_hooks';
import { createPrioritySemaphore } from '../../platform/process/priority-semaphore';
import type { PrioritySemaphore } from '../../platform/process/priority-semaphore';
import { requireOutsideTransaction } from '../tables/require-outside-transaction';

// A boot may ask from its own turn. Work on a victim belongs to the host, outside that
// turn and the caller's operation. Capture the host scope once while wiring impd.
export function createMemoryQueue(): PrioritySemaphore {
  const queue = createPrioritySemaphore(1);
  const runApart = AsyncLocalStorage.snapshot();

  return {
    run: (priority, task) => {
      requireOutsideTransaction();

      return queue.run(priority, () => runApart(task));
    },
  };
}
