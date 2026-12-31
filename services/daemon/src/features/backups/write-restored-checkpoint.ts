import invariant from 'tiny-invariant';
import { appendCheckpointEvent, readCheckpointById } from '../../platform/db/checkpoint-record';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { writeArtifactHold } from '../../platform/db/write-artifact-hold';
import { buildConflictError } from '../../platform/errors/build-not-found-error';
import type { RestoredCheckpoint } from './create-restored-files';

// The label that artifacts keep for a sleep is not free to a checkpoint now, and a checkpoint that
// carried it before comes back without a label.
const RESERVED_LABEL = 'sleep';

// Makes saved files a checkpoint of the restored imp, in the transaction that writes the imp's row
export async function writeRestoredCheckpoint(
  trx: ImpTransaction,
  impID: string,
  checkpoint: RestoredCheckpoint,
  atMs: number,
): Promise<void> {
  const id = checkpoint.id;
  const label = checkpoint.saved.label === RESERVED_LABEL ? null : checkpoint.saved.label;
  const holder = `imp:${impID}`;

  // a checkpoint belongs to the imp that its row names, whatever imp's disk it holds
  await trx.updateTable('artifacts').set({ origin_imp_id: impID }).where('id', '=', id).execute();

  const held = await writeArtifactHold(trx, id, { holder });

  invariant(held === 'held', `restored checkpoint ${id} is ${held}`);

  if (label !== null && (await writeArtifactHold(trx, id, { holder, label })) !== 'held') {
    throw buildConflictError('checkpoint', label);
  }

  const created = await readCheckpointById(trx, id);

  invariant(created, `restored checkpoint ${id} has no row`);

  await appendCheckpointEvent(trx, atMs, 'CheckpointAdded', created);
}
