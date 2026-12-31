import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import type { WakeParams } from '../../../vm/runtime/wake-params';
import { writeImpFact } from '../../state/write-imp-fact';

export interface WakeRunning {
  readonly params: WakeParams;

  // impd's clock, the time of the event
  readonly at: number;
  readonly firecrackerVersion: string;
  readonly marks: Readonly<Record<string, number>>;

  // set by a wake whose guest took a new identity
  readonly restoredFrom?: 'fork';
}

// The imp's row commits to running in the transaction that ends the step that sees the guest.
export async function writeWakeRunning(
  trx: ImpTransaction,
  running: Readonly<WakeRunning>,
): Promise<void> {
  const params = running.params;

  const changed = await writeImpFact(trx, {
    id: params.impId,
    at: running.at,
    fact: {
      kind: 'running',
      how: 'woke',
      detail: {
        durationMs: Object.values(running.marks).reduce((total, markMs) => total + markMs, 0),
        steps: running.marks,
        ...(running.restoredFrom !== undefined && { restoredFrom: running.restoredFrom }),
      },
      vmID: params.vmId,
      firecrackerVersion: running.firecrackerVersion,
    },
  });

  if (changed === null) {
    throw new Error(`imp ${params.impId} changed while its wake ran`);
  }
}
