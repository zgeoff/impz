import invariant from 'tiny-invariant';
import type { CopyPath } from '../../core/definition/define-copy-part';
import type { ImpQueries } from '../../platform/db/open-database';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { writeArtifactHold } from '../../platform/db/write-artifact-hold';
import { buildConflictError } from '../../platform/errors/build-not-found-error';
import {
  appendCheckpointEvent,
  listCheckpoints,
  readCheckpoint,
  readCheckpointById,
} from './checkpoint-record';
import type { CheckpointRecord } from './checkpoint-record';
import { checkpointsCopyPart } from './checkpoints-copy-part';

// The label that artifacts keep for a sleep is not free to a checkpoint now, and a checkpoint that
// carried it before comes back without a label.
const RESERVED_LABEL = 'sleep';

// What the copies of an imp need from its checkpoints
export const checkpointCopies = {
  readCopied,
  writeCopied,
  findCheckpoint: readCheckpoint,
};

// The checkpoints that a copy on the path brings along, oldest first
async function readCopied(
  path: CopyPath,
  db: ImpQueries,
  impID: string,
): Promise<readonly CheckpointRecord[]> {
  const listed = await listCheckpoints(db, impID);

  return checkpointsCopyPart.pick(path, listed.toReversed()).value ?? [];
}

// Makes saved files a checkpoint of the imp, in the transaction that writes the imp's row
async function writeCopied(
  trx: ImpTransaction,
  impID: string,
  checkpoint: Readonly<{ id: string; label: string | null }>,
  atMs: number,
): Promise<void> {
  const id = checkpoint.id;
  const label = checkpoint.label === RESERVED_LABEL ? null : checkpoint.label;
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
