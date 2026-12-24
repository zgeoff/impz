import type { DurableTransaction } from '../durable-tables';
import { probeCancelRequested } from './probe-cancel-requested';
import { writeStepStart } from './write-step-start';

// Starts the step, unless a cancel is stored. Both sit in one transaction, so no cancel lands between
// the check and the start.
export async function writeUncancelledStepStart<TTrx extends DurableTransaction>(
  trx: TTrx,
  input: Parameters<typeof writeStepStart<TTrx>>[1],
): Promise<boolean> {
  const isCancelled = await probeCancelRequested(trx, input.operation.id);

  if (isCancelled) {
    return false;
  }

  await writeStepStart(trx, input);

  return true;
}
