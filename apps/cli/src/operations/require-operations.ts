import type { Operation } from '@impz/client';
import { RefusedError } from '../cli/refused-error';

interface OperationRef {
  readonly id: string;
}

interface OperationCalls {
  readonly list: () => Promise<Operation[]>;
  readonly get: (input: OperationRef) => Promise<Operation>;
  readonly cancel: (input: OperationRef) => Promise<Operation>;
}

interface OperationsClient {
  readonly imps: unknown;

  // absent in a build without Events and operations
  readonly operations?: OperationCalls;
}

export function requireOperations(client: OperationsClient): OperationCalls {
  if (client.operations === undefined) {
    throw new RefusedError('MISSING_FEATURE', 'This impz build does not support operations.');
  }

  return client.operations;
}
