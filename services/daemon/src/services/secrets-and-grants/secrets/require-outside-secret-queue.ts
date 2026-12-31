import { AsyncLocalStorage } from 'node:async_hooks';
import invariant from 'tiny-invariant';

const scope = new AsyncLocalStorage<{ isOpen: boolean }>();

export function requireOutsideSecretQueue(): void {
  invariant(
    scope.getStore()?.isOpen !== true,
    "Grants are applied inside a secret's queue. A follower waits for requests that may wait for the same queue, so apply them once the queue's work has ended.",
  );
}

export async function runInSecretQueue<T>(work: () => Promise<T>): Promise<T> {
  const current = { isOpen: true };

  try {
    return await scope.run(current, work);
  } finally {
    current.isOpen = false;
  }
}
