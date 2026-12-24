import type { ImpContract, Operation, OperationState, OperationStep } from '@impz/api';
import type { RouterContractClient } from '@orpc/contract';
import { OperationError } from './operation-error';

export interface WaitForOperationOptions {
  // called once for each step, in order, when the wait first sees that the step has started
  readonly onStep?: (step: OperationStep) => void;

  // ends the wait and leaves the operation running
  readonly signal?: AbortSignal;
}

interface OperationsClient {
  readonly operations: Pick<RouterContractClient<ImpContract>['operations'], 'wait'>;
}

const OPEN_STATES: ReadonlySet<OperationState> = new Set(['queued', 'running']);

// Waits for the operation to end, however long it takes. Returns it once it succeeded, and throws
// an OperationError when it ended any other way.
export async function waitForOperation(
  client: OperationsClient,
  id: string,
  options: WaitForOperationOptions = {},
): Promise<Operation> {
  const callOptions = options.signal === undefined ? {} : { signal: options.signal };

  const seen = new Set<string>();

  // no operation keeps this revision once it has started
  let revision = 0;

  for (;;) {
    // a caller's own fetch may ignore the signal, and impd answers an ended wait at once
    options.signal?.throwIfAborted();

    const operation = await client.operations.wait({ id, revision }, callOptions);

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
