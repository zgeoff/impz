import invariant from 'tiny-invariant';
import type { CopyPath } from '../../core/definition/define-copy-part';
import type { ImpQueries } from '../../platform/db/open-database';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { writeArtifactHold } from '../../platform/db/write-artifact-hold';
import { buildConflictError } from '../../platform/errors/build-not-found-error';
import { buildImpHolder } from './build-imp-holder';
import {
  appendCheckpointEvent,
  listCheckpoints,
  readCheckpoint,
  readCheckpointById,
} from './checkpoint-record';
import type { CheckpointRecord } from './checkpoint-record';
import { checkpointsCopyPart } from './checkpoints-copy-part';

export const checkpointCopies = {
  readCopied,
  writeCopied,
  dropCopied,
  findCheckpoint: readCheckpoint,
};

// The checkpoints that a copy on the path brings along, oldest first
async function readCopied(
  path: Exclude<CopyPath, 'twin'>,
  db: ImpQueries,
  impID: string,
): Promise<readonly CheckpointRecord[]> {
  const listed = await listCheckpoints(db, impID);

  return checkpointsCopyPart.pick(path, listed.toReversed()).value ?? [];
}

// Makes saved files a checkpoint of the imp. The budget doesn't count here, because an imp keeps
// its checkpoints when it moves or comes back from a backup.
async function writeCopied(
  trx: ImpTransaction,
  impID: string,
  checkpoint: Readonly<{ id: string; label: string | null }>,
  atMs: number,
): Promise<void> {
  const id = checkpoint.id;
  const label = checkpoint.label;

  // a checkpoint belongs to the imp that its row names, whatever imp's disk it holds
  await trx.updateTable('artifacts').set({ origin_imp_id: impID }).where('id', '=', id).execute();

  const held = await writeArtifactHold(trx, id, {
    holder: buildImpHolder(impID),
    ...(label !== null && { label }),
  });

  if (label !== null && held === 'label-taken') {
    throw buildConflictError('checkpoint', label);
  }

  invariant(held === 'held', `copied checkpoint ${id} is ${held}`);

  const created = await readCheckpointById(trx, id);

  invariant(created, `copied checkpoint ${id} has no row`);

  await appendCheckpointEvent(trx, atMs, 'CheckpointAdded', created);
}

// Takes back every checkpoint that a cut copy gave the imp
async function dropCopied(trx: ImpTransaction, impID: string, atMs: number): Promise<void> {
  const checkpoints = await listCheckpoints(trx, impID);

  await trx.deleteFrom('file_holds').where('holder', '=', buildImpHolder(impID)).execute();

  for (const checkpoint of checkpoints) {
    await appendCheckpointEvent(trx, atMs, 'CheckpointRemoved', checkpoint);
  }
}
