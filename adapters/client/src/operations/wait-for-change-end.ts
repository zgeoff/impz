import type { Changed, Operation } from '@impz/api';
import { ORPCError } from '@orpc/client';
import type { CallOptions } from '../types';
import { waitForOperation } from './wait-for-operation';

export interface ChangeWaitOptions {
  readonly signal?: AbortSignal | undefined;

  // how the caller waits for an operation, to show its progress
  readonly waitFor?: ((id: string) => Promise<Operation>) | undefined;
}

// Waits for the end of a change that impd answered. Returns the operation that it followed, or null
// for a change that was done when impd answered. Throws an ORPCError or an OperationError, with the
// code and the message, when the change failed.
export async function waitForChangeEnd(
  client: Parameters<typeof waitForOperation>[0],
  changed: Changed<unknown>,
  options: ChangeWaitOptions = {},
): Promise<Operation | null> {
  if (changed.state === 'succeeded') {
    return null;
  }

  if (changed.state !== 'running' || changed.operationID === null) {
    throw new ORPCError(changed.error?.code ?? changed.state, {
      message: changed.error?.message ?? `the change ended ${changed.state}`,
    });
  }

  const callOptions: CallOptions = options.signal === undefined ? {} : { signal: options.signal };
  const waitFor = options.waitFor ?? ((id: string) => waitForOperation(client, id, callOptions));

  const ended = await waitFor(changed.operationID);

  return ended;
}
