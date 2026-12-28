import { appendCheckpointEvent, readCheckpointById } from '../../platform/db/checkpoint-record';
import type { CheckpointRecord } from '../../platform/db/checkpoint-record';
import type { ImpDatabase } from '../../platform/db/open-database';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import { buildConflictError } from '../../platform/errors/build-not-found-error';
import { ImpdError } from '../../platform/errors/impd-error';
import type { ArtifactService } from '../../vm/storage/artifacts/types';

interface CheckpointArtifactDeps {
  readonly db: ImpDatabase;
  readonly artifacts: Pick<ArtifactService, 'createArtifact'>;
}

interface CheckpointArtifactInput {
  readonly impId: string;
  readonly label: string | null;
  readonly diskBytes: number;
  readonly identity: CheckpointRecord['identity'];

  // the time the checkpoint had where it came from
  readonly createdAt?: Date;

  // the disk the checkpoint captures, when it is not the imp's own
  readonly diskImpId?: string;
}

// The caller holds the imp's freeze, so the capture is of a consistent disk. The imp holds the new
// checkpoint until the imp is destroyed, and its label is a tag in the imp's scope.
export async function createCheckpointArtifact(
  deps: CheckpointArtifactDeps,
  input: Readonly<CheckpointArtifactInput>,
): Promise<CheckpointRecord> {
  const created = await deps.artifacts.createArtifact({
    kind: 'checkpoint',
    origin: { impId: input.impId },
    source: { kind: 'imp-disk', impId: input.diskImpId ?? input.impId },
    meta: {
      diskBytes: input.diskBytes,
      ...(input.identity !== undefined && { identity: input.identity }),
    },
    ...(input.createdAt !== undefined && { createdAtMs: input.createdAt.getTime() }),
    ...(input.label !== null && { tag: { scope: { imp: input.impId }, name: input.label } }),
    holder: `imp:${input.impId}`,
  });

  if (created.kind === 'refused') {
    if (created.refusal.code === 'ARTIFACT_TAG_TAKEN') {
      throw buildConflictError('checkpoint', input.label ?? '');
    }

    if (created.refusal.code === 'ARTIFACT_TAG_RESERVED') {
      throw new ImpdError('BAD_REQUEST', { message: `a label must not be ${input.label ?? ''}` });
    }

    throw new Error(`the checkpoint was refused: ${created.refusal.code}`);
  }

  const record = await readCheckpointById(deps.db, created.artifact.id);

  if (record === undefined) {
    throw new Error(`checkpoint ${created.artifact.id} was written and is gone`);
  }

  await withImpTransaction(deps.db, (trx, at) =>
    appendCheckpointEvent(trx, at, 'CheckpointAdded', record),
  );

  return record;
}
