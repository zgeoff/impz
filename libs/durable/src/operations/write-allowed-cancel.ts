import type { DurableTransaction } from '../durable-tables';
import type { JsonValue } from '../json-value';
import { decideRecovery } from './decide-recovery';
import type { OperationDefinition } from './define-operation';
import { readOperation } from './read-operation';
import { writeCancelRequest } from './write-cancel-request';

interface AllowedCancelInput<TTrx> {
  readonly id: string;
  readonly definitions: ReadonlyMap<string, OperationDefinition<JsonValue, TTrx>>;
  readonly check: ((trx: TTrx) => Promise<boolean>) | undefined;
}

// Stores the cancel unless the caller's check or a final step that has started refuses it
export async function writeAllowedCancel<TTrx extends DurableTransaction>(
  trx: TTrx,
  input: AllowedCancelInput<TTrx>,
): Promise<boolean | 'TOO_LATE'> {
  const id = input.id;
  const check = input.check;

  if (check !== undefined && !(await check(trx))) {
    return false;
  }

  const operation = await readOperation(trx, id);

  if (operation === null) {
    return false;
  }

  const definition = input.definitions.get(operation.kind);

  if (
    definition === undefined ||
    definition.canCancel === false ||
    definition.canCancel?.(operation) === false ||
    decideRecovery(operation, definition) !== null
  ) {
    return 'TOO_LATE';
  }

  const final = operation.steps.find((step) => step.name === operation.finalStep);

  if (
    (operation.state !== 'queued' && operation.state !== 'running') ||
    (final !== undefined && final.state !== 'queued')
  ) {
    return 'TOO_LATE' as const;
  }

  return writeCancelRequest(trx, id);
}
