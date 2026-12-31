import type { SeedDeps } from './types';

interface CheckpointForkHeldInput {
  readonly checkpointId: string;
  readonly impId: string;

  // the imp whose disk is cloned from the checkpoint
  readonly forkId: string;
}

// A checkpoint that its imp deleted while a fork's disk still needs it: no hold of its imp, and the
// hold of the fork.
export async function seedCheckpointForkHeld(
  deps: SeedDeps,
  input: Readonly<CheckpointForkHeldInput>,
): Promise<void> {
  await deps.db
    .insertInto('artifact_holders')
    .values({ artifact_id: input.checkpointId, holder: `imp:${input.forkId}:disk` })
    .execute();

  await deps.db
    .deleteFrom('file_holds')
    .where('artifact_id', '=', input.checkpointId)
    .where('holder', '=', `checkpoints:${input.impId}`)
    .execute();
}
