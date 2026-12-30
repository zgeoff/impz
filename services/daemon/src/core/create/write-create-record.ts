import { writeStepUndo } from '@impz/durable';
import type { JsonValue, Operation } from '@impz/durable';
import invariant from 'tiny-invariant';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';

interface CreateRecord {
  readonly step: 'disk' | 'boot';
  readonly record: JsonValue;
}

export async function writeCreateRecord(
  trx: ImpTransaction,
  operation: Readonly<Operation>,
  written: CreateRecord,
): Promise<void> {
  const step = operation.steps.find((candidate) => candidate.name === written.step);

  invariant(step !== undefined, `create ${operation.id} has no step ${written.step}`);

  await writeStepUndo(trx, {
    operationId: operation.id,
    position: step.position,
    record: written.record,
  });
}
