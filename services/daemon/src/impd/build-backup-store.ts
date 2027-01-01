import { isRecord } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { Transactions } from '../core/tables/create-transactions';
import { listImps, readImpById } from '../platform/db/list-imps';
import type { ImpDatabase } from '../platform/db/open-database';
import { readImageArtifact } from '../services/images/storage/create-image';
import type { BackupServiceDeps } from './create-parts';
import { toBackupHostImp } from './to-backup-host-imp';

interface BackupStoreDeps {
  readonly db: ImpDatabase;
  readonly transactions: Pick<Transactions, 'read' | 'write'>;
}

// The rows of the host that backups reads and writes
export function buildBackupStore(deps: BackupStoreDeps): BackupServiceDeps['store'] {
  const db = deps.db;
  const transactions = deps.transactions;

  return {
    listImps: async (trx) => {
      const queries = trx === undefined ? db : transactions.read(trx);

      const imps = await listImps(queries);

      return imps.map((imp) => toBackupHostImp(imp));
    },

    readImp: async (id) => {
      const imp = await readImpById(db, id);

      return imp === undefined ? undefined : toBackupHostImp(imp);
    },

    readDiskRevision: async (impID) => {
      const row = await db
        .selectFrom('backup_disk_revisions')
        .select('revision')
        .where('imp_id', '=', impID)
        .executeTakeFirst();

      return row?.revision ?? null;
    },

    listDiskRevisions: async (trx) => {
      const rows = await transactions
        .read(trx)
        .selectFrom('imps')
        .innerJoin('backup_disk_revisions', 'backup_disk_revisions.imp_id', 'imps.id')
        .select(['imps.id', 'imps.state', 'imps.vm_id', 'backup_disk_revisions.revision'])
        .where('imps.backup', '=', 1)
        .execute();

      return rows.map((row) => ({
        impID: row.id,
        isAtRest: row.state !== 'running' && row.vm_id === null,
        revision: row.revision,
      }));
    },

    requireDiskCopy: async (trx, id) => {
      const row = await transactions
        .read(trx)
        .selectFrom('artifacts')
        .select(['storage_key', 'meta'])
        .where('id', '=', id)
        .executeTakeFirstOrThrow();

      const revision = parseMeta(row.meta)?.['backupDiskRevision'];

      return {
        storageKey: row.storage_key,
        revision: typeof revision === 'number' ? revision : null,
      };
    },

    writeCopyRevision: (trx, id, revision) =>
      transactions.write(trx, async (active) => {
        active.markMutation();

        const row = await active.db
          .selectFrom('artifacts')
          .select('meta')
          .where('id', '=', id)
          .executeTakeFirstOrThrow();

        const meta = parseMeta(row.meta);

        invariant(meta, `The copy ${id} of a disk has notes.`);

        await active.db
          .updateTable('artifacts')
          .set({ meta: JSON.stringify({ ...meta, backupDiskRevision: revision }) })
          .where('id', '=', id)
          .execute();
      }),

    requireImageFiles: async (trx, id) => {
      const image = await readImageArtifact(transactions.read(trx), id);

      invariant(image, `The run holds the files ${id}.`);

      return {
        id,
        storageKey: image.storageKey,
        origin: image.sourceImpID,
        createdAtMs: image.createdAt.getTime(),
      };
    },

    readLastSuccessMs: async () => {
      const row = await db
        .selectFrom('backup_last_success')
        .select('finished_at_ms')
        .where('id', '=', 1)
        .executeTakeFirst();

      return row?.finished_at_ms ?? null;
    },

    writeLastSuccess: (trx, success) =>
      transactions.write(trx, async (active) => {
        active.markMutation();

        const values = { snapshot_id: success.snapshotID, finished_at_ms: success.finishedAtMs };

        await active.db
          .insertInto('backup_last_success')
          .values({ id: 1, ...values })
          .onConflict((conflict) => conflict.column('id').doUpdateSet(values))
          .execute();
      }),
  };
}

function parseMeta(text: string | null): Record<string, unknown> | null {
  const meta: unknown = text === null ? null : JSON.parse(text);

  return isRecord(meta) ? meta : null;
}
