import { defineReconciler } from '@impz/durable';
import type { ReconcileResult, ReconcilerDefinition } from '@impz/durable';
import { getErrorMessage } from '@impz/shared';
import type { ImpDatabase } from '../../../platform/db/open-database';
import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import type { StorageBackend } from '../storage-backend';

const RETENTION_INTERVAL_MS = 30_000;

export interface ArtifactRetentionDeps {
  readonly db: ImpDatabase;
  readonly storage: Pick<StorageBackend, 'removeArtifact'>;
}

export function createArtifactRetention(
  deps: Readonly<ArtifactRetentionDeps>,
): ReconcilerDefinition<ImpTransaction> {
  const logger = getImpdLogger('artifact');

  const markOrphans = (): Promise<number> =>
    deps.db.transaction().execute(async (trx) => {
      const marked = await trx
        .updateTable('artifacts')
        .set({ state: 'removing' })
        .where('state', '=', 'ready')
        .where((eb) =>
          eb.not(
            eb.exists(
              eb
                .selectFrom('artifact_tags')
                .select('artifact_tags.artifact_id')
                .whereRef('artifact_tags.artifact_id', '=', 'artifacts.id'),
            ),
          ),
        )
        .where((eb) =>
          eb.not(
            eb.exists(
              eb
                .selectFrom('artifact_holders')
                .select('artifact_holders.artifact_id')
                .whereRef('artifact_holders.artifact_id', '=', 'artifacts.id'),
            ),
          ),
        )

        // a child row names its parent, so the parent stays until the child's row is gone
        .where((eb) =>
          eb.not(
            eb.exists(
              eb
                .selectFrom('artifacts as child')
                .select('child.id')
                .whereRef('child.parent_id', '=', 'artifacts.id'),
            ),
          ),
        )
        .executeTakeFirst();

      return Number(marked.numUpdatedRows);
    });

  const logMarked = (marked: number): void => {
    if (marked > 0) {
      logger.info('marked {count} artifact(s) for removal', { count: marked });
    }
  };

  const probeChild = async (id: string): Promise<boolean> => {
    const child = await deps.db
      .selectFrom('artifacts')
      .select('id')
      .where('parent_id', '=', id)
      .executeTakeFirst();

    return child !== undefined;
  };

  const removeRow = (row: Readonly<{ id: string; parent_id: string | null }>): Promise<void> =>
    deps.db.transaction().execute(async (trx) => {
      await trx.deleteFrom('artifacts').where('id', '=', row.id).execute();

      if (row.parent_id !== null) {
        await trx
          .deleteFrom('artifact_holders')
          .where('artifact_id', '=', row.parent_id)
          .where('holder', '=', `artifact:${row.id}`)
          .execute();
      }
    });

  const runPass = async (): Promise<ReconcileResult> => {
    const marked = await markOrphans();

    logMarked(marked);

    const removing = await deps.db
      .selectFrom('artifacts')
      .select(['id', 'storage_key', 'parent_id'])
      .where('state', '=', 'removing')
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .execute();

    const failures: string[] = [];
    let removed = 0;

    for (const row of removing) {
      try {
        const isParent = await probeChild(row.id);

        if (isParent) {
          continue;
        }

        await deps.storage.removeArtifact(row.storage_key);

        await removeRow(row);

        removed += 1;

        logger.info('removed artifact {artifactId}', { artifactId: row.id });
      } catch (error) {
        logger.warning('could not remove the files of artifact {artifactId}: {error}', {
          artifactId: row.id,
          error: getErrorMessage(error),
        });

        failures.push(`${row.id}: ${getErrorMessage(error)}`);
      }
    }

    if (failures.length > 0) {
      throw new Error(failures.join('; '));
    }

    return {
      outcome: marked + removed > 0 ? 'changed' : 'unchanged',
      summary: `marked ${String(marked)} and removed ${String(removed)} artifact(s)`,
    };
  };

  const passes: {
    running: Promise<ReconcileResult> | undefined;
    queued: Promise<ReconcileResult> | undefined;
  } = { running: undefined, queued: undefined };

  const startPass = async (): Promise<ReconcileResult> => {
    const pass = runPass();

    passes.running = pass;

    try {
      return await pass;
    } finally {
      if (passes.running === pass) {
        passes.running = undefined;
      }
    }
  };

  const queuePass = async (running: Promise<ReconcileResult>): Promise<ReconcileResult> => {
    // the callers of the running pass hear of its failure
    await Promise.allSettled([running]);

    passes.queued = undefined;

    return startPass();
  };

  return defineReconciler<ImpTransaction>({
    name: 'artifact-retention',
    intervalMs: RETENTION_INTERVAL_MS,

    // A pass covers the whole host, so callers that arrive during one share the next. They never join
    // the running pass, which can have read its rows before the caller released its artifact.
    reconcile: () => {
      if (passes.queued !== undefined) {
        return passes.queued;
      }

      if (passes.running === undefined) {
        return startPass();
      }

      passes.queued = queuePass(passes.running);

      return passes.queued;
    },
  });
}
