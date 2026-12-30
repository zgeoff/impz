import type { Operation } from '@impz/durable';
import invariant from 'tiny-invariant';
import { findStuckCreate } from './find-stuck-create';

// The create as its caller sees it. One whose clean-up is stuck has ended for its caller, though
// impd still tries to remove what is left of it.
export function toVisibleCreate(operation: Operation): Operation {
  const stuck = findStuckCreate(operation);

  if (stuck === null) {
    return operation;
  }

  invariant(operation.ending !== null, `create ${operation.id} cleans up with no ending`);

  return {
    ...operation,
    state: operation.ending,
    error: { code: stuck.code, message: stuck.message },
    endedAt: stuck.atMs,
  };
}
