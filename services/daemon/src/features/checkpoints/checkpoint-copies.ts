import invariant from 'tiny-invariant';
import type { CopyPath } from '../../core/definition/define-copy-part';
import { buildImpHolder } from './build-imp-holder';
import { listCheckpoints, readCheckpoint, readCheckpointById } from './checkpoint-record';
import type { CheckpointRecord } from './checkpoint-record';
import { checkpointsCopyPart } from './checkpoints-copy-part';
import type { CheckpointStore, CopiedCheckpointStore } from './types';

export const checkpointCopies = {
  readCopied,
  writeCopied,
  findCheckpoint: readCheckpoint,
};

// The checkpoints that a copy on the path brings along, oldest first
async function readCopied(
  path: Exclude<CopyPath, 'twin'>,
  store: Pick<CheckpointStore, 'listHeld'>,
  impID: string,
): Promise<readonly CheckpointRecord[]> {
  const listed = await listCheckpoints(store, impID);

  return checkpointsCopyPart.pick(path, listed.toReversed()).value ?? [];
}

// Makes saved files a checkpoint of the imp. The budget doesn't count here, because an imp keeps
// its checkpoints when it moves or comes back from a backup.
async function writeCopied(
  store: CopiedCheckpointStore,
  impID: string,
  checkpoint: Readonly<{ id: string; label: string | null }>,
  atMs: number,
): Promise<void> {
  const id = checkpoint.id;
  const label = checkpoint.label;

  await store.giveFiles(id, impID, {
    holder: buildImpHolder(impID),
    ...(label !== null && { label }),
  });

  const created = await readCheckpointById(store, id);

  invariant(created, `copied checkpoint ${id} has no row`);

  await store.appendEvent(atMs, 'CheckpointAdded', created);
}
