import type { ImpContract, Operation, OperationState, OperationStep } from '@impz/api';
import { UnknownProcedureError } from '../connection/unknown-procedure-error';
import type { CallOptions } from '../types';
import { OperationError } from './operation-error';

export interface WaitForOperationOptions {
  // called once for each step, in order, when the wait first sees that the step has started
  readonly onStep?: (step: OperationStep) => void;

  // ends the wait and leaves the operation running
  readonly signal?: AbortSignal;
}

interface WaitInput {
  readonly id: string;
  readonly revision?: number | undefined;
}

interface OperationWaits {
  readonly wait: (input: WaitInput, options?: CallOptions) => Promise<Operation>;
}

interface DeclaredOperations {
  readonly operations: OperationWaits;
}

interface OmittedOperations {
  readonly imps: unknown;
  readonly operations?: never;
}

// a build without Events and operations has a client with no `operations`
type OperationsClient = 'operations' extends keyof ImpContract
  ? DeclaredOperations
  : OmittedOperations;

const OPEN_STATES: ReadonlySet<OperationState> = new Set(['queued', 'running']);

// Waits for the operation to end, however long it takes. Returns it once it succeeded, and throws
// an OperationError when it ended any other way.
export async function waitForOperation(
  client: OperationsClient,
  id: string,
  options: WaitForOperationOptions = {},
): Promise<Operation> {
  const callOptions = options.signal === undefined ? {} : { signal: options.signal };
  const operations = requireOperations(client);

  const seen = new Set<string>();

  // no operation keeps this revision once it has started
  let revision = 0;

  for (;;) {
    // a caller's own fetch may ignore the signal, and impd answers an ended wait at once
    options.signal?.throwIfAborted();

    const operation = await operations.wait({ id, revision }, callOptions);

    revision = operation.revision;

    for (const step of operation.steps) {
      if (step.state !== 'queued' && !seen.has(step.name)) {
        seen.add(step.name);
        options.onStep?.(step);
      }
    }

    if (operation.state === 'succeeded') {
      return operation;
    }

    if (!OPEN_STATES.has(operation.state)) {
      throw new OperationError(operation);
    }
  }
}

function requireOperations(client: DeclaredOperations | OmittedOperations): OperationWaits {
  if (client.operations === undefined) {
    throw new UnknownProcedureError('operations.wait');
  }

  return client.operations;
}
