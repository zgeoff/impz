import type { ImpDatabase } from '../../platform/db/open-database';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import { buildOperationHolder } from '../../vm/storage/artifacts/build-operation-holder';
import { toStageKey } from '../../vm/storage/artifacts/to-stage-key';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { buildHistoryName } from './build-history-name';

// Removes the history that a start's mark wrote, row and files, so its room is free for the history
// the seal writes in its place. Only the start holds it, so no retention pass can be removing it.
// A cut between the row and the files leaves files with no row, which the mark's undo removes.
export async function removeMarkHistory(
  deps: Readonly<{ db: ImpDatabase; storage: Pick<StorageBackend, 'removeArtifact'> }>,
  operationId: string,
): Promise<void> {
  const artifactId = `ch-${buildHistoryName(operationId, 'mark')}`;

  await deps.storage.removeArtifact(toStageKey(operationId));

  const isRowLeft = await withImpTransaction(deps.db, async (trx) => {
    await trx
      .deleteFrom('artifact_holders')
      .where('artifact_id', '=', artifactId)
      .where('holder', '=', buildOperationHolder(operationId))
      .execute();

    await trx
      .deleteFrom('artifacts')
      .where('id', '=', artifactId)
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('artifact_holders')
              .select('artifact_id')
              .where('artifact_id', '=', artifactId),
          ),
        ),
      )
      .execute();

    const left = await trx
      .selectFrom('artifacts')
      .select('id')
      .where('id', '=', artifactId)
      .executeTakeFirst();

    return left !== undefined;
  });

  // a history that something else holds keeps its files, and retention removes them once let go
  if (!isRowLeft) {
    await deps.storage.removeArtifact(artifactId);
  }
}
