import invariant from 'tiny-invariant';
import type { createForkOperation } from './create-fork-operation';
import type { VmOperations } from './vm-operations';

interface SettleDeps {
  readonly operations: Pick<VmOperations, 'readOperation'>;
  readonly fork: ReturnType<typeof createForkOperation>;
}

// what the finished fork says: its timings, or the error of the step that ended it
export async function settleFork(
  deps: Readonly<SettleDeps>,
  operationId: string,
): Promise<Readonly<Record<string, number>>> {
  const operation = await deps.operations.readOperation(operationId);

  invariant(operation !== null, `the fork operation ${operationId} has no row`);

  if (operation.state === 'succeeded') {
    return deps.fork.readTimings(operationId);
  }

  const message = operation.error?.message ?? `the fork ended ${operation.state}`;

  // an undo that could not finish leaves the operation open: a restart finishes it
  throw deps.fork.findFailure(operationId) ?? new Error(message);
}
