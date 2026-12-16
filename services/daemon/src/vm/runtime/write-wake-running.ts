import { writeImpStateChange } from '../../platform/db/update-imp-state';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import type { WakeParams } from './wake-params';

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

  const changed = await writeImpStateChange(trx, {
    id: params.impId,
    at: running.at,
    change: {
      reason: 'woke',
      detail: {
        durationMs: Object.values(running.marks).reduce((total, markMs) => total + markMs, 0),
        steps: running.marks,
        ...(running.restoredFrom !== undefined && { restoredFrom: running.restoredFrom }),
      },
      state: 'running',
      vmId: params.vmId,
      error: null,
      sleptAt: null,
      firecrackerVersion: running.firecrackerVersion,
    },
    expected: { state: 'sleeping', vmId: null },
  });

  if (changed === null) {
    throw new Error(`imp ${params.impId} changed while its wake ran`);
  }
}
