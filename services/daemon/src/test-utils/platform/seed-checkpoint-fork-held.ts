import type { SeedDeps } from './types';

interface CheckpointForkHeldInput {
  readonly checkpointId: string;
  readonly impId: string;

  // the imp whose disk is cloned from the checkpoint
  readonly forkId: string;
}

// A checkpoint that its imp deleted while a fork's disk still needs it: no label, no hold of its
// imp, and the hold of the fork.
export async function seedCheckpointForkHeld(
  deps: SeedDeps,
  input: Readonly<CheckpointForkHeldInput>,
): Promise<void> {
  await deps.db
    .insertInto('artifact_holders')
    .values({ artifact_id: input.checkpointId, holder: `imp:${input.forkId}:disk` })
    .execute();

  await deps.db
    .deleteFrom('artifact_holders')
    .where('artifact_id', '=', input.checkpointId)
    .where('holder', '=', `imp:${input.impId}`)
    .execute();

  await deps.db.deleteFrom('artifact_tags').where('artifact_id', '=', input.checkpointId).execute();
}
