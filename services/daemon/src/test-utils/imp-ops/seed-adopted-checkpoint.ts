import invariant from 'tiny-invariant';
import {
  appendCheckpointEvent,
  readCheckpointById,
} from '../../features/checkpoints/checkpoint-record';
import type { CheckpointRecord } from '../../features/checkpoints/checkpoint-record';
import type { ImpDatabase } from '../../platform/db/open-database';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';

export interface NewCheckpoint {
  readonly id: string;
  readonly impId: string;
  readonly label: string | null;
  readonly sizeBytes: number | null;

  readonly diskBytes?: number;

  readonly createdAt?: Date;
}

// Writes a checkpoint as a release before saved files left it, with its files at the key
// `<impId>/<id>`: its artifact row, the imp's holder, the label's tag, and the event.
export function seedAdoptedCheckpoint(
  db: ImpDatabase,
  checkpoint: NewCheckpoint,
): Promise<CheckpointRecord> {
  return withImpTransaction(db, async (trx, at) => {
    const createdAt = checkpoint.createdAt?.getTime() ?? at;

    await trx
      .insertInto('artifacts')
      .values({
        id: checkpoint.id,
        kind: 'checkpoint',
        origin_imp_id: checkpoint.impId,
        parent_id: null,
        storage_key: `${checkpoint.impId}/${checkpoint.id}`,
        digest: null,
        seal_error: null,
        source_digest: null,
        state: 'ready',
        parts: JSON.stringify(['disk']),
        meta: JSON.stringify({ diskBytes: checkpoint.diskBytes ?? 32 * 1024 ** 3 }),
        size_bytes: checkpoint.sizeBytes ?? 0,
        created_at: createdAt,
        last_used_at: createdAt,
        seal_deferred: 1,
      })
      .execute();

    await trx
      .insertInto('artifact_holders')
      .values({ artifact_id: checkpoint.id, holder: `imp:${checkpoint.impId}` })
      .execute();

    if (checkpoint.label !== null) {
      await trx
        .insertInto('artifact_tags')
        .values({
          scope: `imp:${checkpoint.impId}`,
          name: checkpoint.label,
          artifact_id: checkpoint.id,
          alias_of: null,
          ref: null,
          created_at: null,
        })
        .execute();
    }

    const created = await readCheckpointById(trx, checkpoint.id);

    invariant(created, `checkpoint ${checkpoint.id} was written and is gone`);

    await appendCheckpointEvent(trx, at, 'CheckpointAdded', created);

    return created;
  });
}
