import type { DurableTransaction } from '../durable-tables';
import type { JsonValue } from '../json-value';
import type { OperationDefinition } from './define-operation';
import { probeFinalStarted } from './probe-final-started';
import { writeCancelRequest } from './write-cancel-request';

interface AllowedCancelInput<TTrx> {
  readonly id: string;
  readonly definitions: ReadonlyMap<string, OperationDefinition<JsonValue, TTrx>>;
  readonly check: ((trx: TTrx) => Promise<boolean>) | undefined;
}

// Stores the cancel unless the caller's check or a final step that has started refuses it
export function writeAllowedCancel<TTrx extends DurableTransaction>(
  trx: TTrx,
  input: Readonly<AllowedCancelInput<TTrx>>,
): Promise<boolean> {
  return writeCancelRequest(trx, input.id, async (queries) => {
    const isAllowed = await (input.check?.(queries) ?? true);
    const isFinalStarted = await probeFinalStarted(queries, input.id, input.definitions);

    return isAllowed && !isFinalStarted;
  });
}
