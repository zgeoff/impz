import invariant from 'tiny-invariant';
import { buildConflictError } from '../core/errors/build-not-found-error';
import { appendImpEvent } from '../core/events/append-imp-event';
import type { LoggedCheckpoint } from '../core/events/imp-log-entry';
import { writeArtifactHold } from '../core/files/artifacts/write-artifact-hold';
import type { ArtifactHold } from '../core/files/artifacts/write-artifact-hold';
import { buildCheckpointReader } from '../core/files/build-checkpoint-reader';
import { readImpById } from '../core/rows/list-imps';
import type { ImpQueries, ImpTransaction } from '../platform/db/open-database';

// The rows that checkpoints reads and writes through one connection
export function buildCheckpointStore(db: ImpQueries) {
  return {
    ...buildCheckpointReader(db),
    listImpIDs: async (): Promise<string[]> => {
      const imps = await db.selectFrom('imps').select('id').execute();

      return imps.map((imp) => imp.id);
    },

    // an event of an imp that has no row any more has no reader
    appendEvent: async (
      atMs: number,
      ev: 'CheckpointAdded' | 'CheckpointRemoved',
      checkpoint: Readonly<LoggedCheckpoint>,
    ): Promise<void> => {
      const imp = await readImpById(db, checkpoint.impId);

      if (imp !== undefined) {
        await appendImpEvent(db, { ev, name: imp.name, checkpoint, imp }, atMs);
      }
    },
  };
}

export function buildCopiedCheckpointStore(trx: ImpTransaction) {
  return {
    ...buildCheckpointStore(trx),
    giveFiles: async (id: string, impID: string, hold: ArtifactHold): Promise<void> => {
      // a backup from before checkpoints kept the imp they were taken of names none
      await trx
        .updateTable('artifacts')
        .set({ origin_imp_id: impID })
        .where('id', '=', id)
        .where('origin_imp_id', 'is', null)
        .execute();

      const held = await writeArtifactHold(trx, id, hold);

      if (hold.label !== undefined && held === 'label-taken') {
        throw buildConflictError('checkpoint', hold.label);
      }

      invariant(held === 'held', `copied checkpoint ${id} is ${held}`);
    },
  };
}
