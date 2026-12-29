import type { JoinedTransaction } from '../../../platform/db/with-imp-transaction';
import type { StopWrite } from './types';

const stoppedImps = new WeakMap<JoinedTransaction, string>();

export async function withForcedStopRows(
  trx: JoinedTransaction,
  impId: string,
  write: StopWrite,
): Promise<void> {
  stoppedImps.set(trx, impId);

  try {
    await write(trx);
  } finally {
    stoppedImps.delete(trx);
  }
}

export function isForcedStopWrite(
  trx: JoinedTransaction | undefined,
  impId: string,
): trx is JoinedTransaction {
  return trx !== undefined && stoppedImps.get(trx) === impId;
}
