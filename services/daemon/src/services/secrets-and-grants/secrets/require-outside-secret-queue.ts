import { AsyncLocalStorage } from 'node:async_hooks';
import invariant from 'tiny-invariant';

// answers whether any queue that the current work started in is still held
const scope = new AsyncLocalStorage<() => boolean>();

export function requireOutsideSecretQueue(): void {
  invariant(
    scope.getStore()?.() !== true,
    "Grants are applied inside a secret's queue. A follower waits for requests that may wait for the same queue, so apply them once the queue's work has ended.",
  );
}

export async function runInSecretQueue<T>(work: () => Promise<T>): Promise<T> {
  const isOuterHeld = scope.getStore() ?? (() => false);
  let isHeld = true;

  try {
    return await scope.run(() => isHeld || isOuterHeld(), work);
  } finally {
    isHeld = false;
  }
}
