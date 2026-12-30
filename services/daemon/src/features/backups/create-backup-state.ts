import { mkdirSync, readFileSync } from 'node:fs';
import { getErrorMessage } from '@impz/shared';
import { isRecord } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import type { Files, Hold, Holder } from '../../core/files/types';
import type { Transactions } from '../../core/tables/create-transactions';
import { isRefused } from '../../core/tables/refused';
import type { FilesID } from '../../core/tables/types';
import type { ImpQueries } from '../../platform/db/open-database';
import { writeFileDurably } from '../../platform/process/write-file-durably';
import type { buildBackupPaths } from '../../vm/storage/build-imp-paths';

const BackupStateSchema = z.object({
  lastRunAt: z.coerce.date().nullable().default(null),
  lastPruneAt: z.coerce.date().nullable().default(null),
  lastCheckAt: z.coerce.date().nullable().default(null),
  lastCheckError: z.string().nullable().default(null),

  // the backup that an unfinished restore of every imp reads, and the time the caller named
  openRestore: z
    .object({ id: z.string(), at: z.coerce.date().nullable() })
    .readonly()
    .nullable()
    .default(null),

  // the imps whose restore began and hasn't ended with a whole imp or none
  restoringImpIDs: z.array(z.string()).readonly().default([]),
});

type BackupState = z.infer<typeof BackupStateSchema>;

interface ReadBackupStateOptions {
  readonly allowUnreadable: true;
}

export interface BackupStateFile {
  readonly readState: (options?: ReadBackupStateOptions) => BackupState;
  readonly writeState: (change: Partial<BackupState>) => void;
}

export function createBackupState(
  paths: Pick<ReturnType<typeof buildBackupPaths>, 'directoryPath' | 'state'>,
): BackupStateFile {
  const readState: BackupStateFile['readState'] = (options) => {
    try {
      return BackupStateSchema.parse(JSON.parse(readFileSync(paths.state, 'utf8')));
    } catch (error) {
      if (
        options?.allowUnreadable ||
        (error instanceof Error && 'code' in error && error.code === 'ENOENT')
      ) {
        return BackupStateSchema.parse({});
      }

      throw new Error(`cannot read backup state: ${getErrorMessage(error)}`, { cause: error });
    }
  };

  const writeState = (change: Partial<BackupState>): void => {
    mkdirSync(paths.directoryPath, { recursive: true });
    writeFileDurably(paths.state, JSON.stringify({ ...readState(), ...change }));
  };

  return { readState, writeState };
}

export async function readBackupDiskRevision(
  db: ImpQueries,
  impID: string,
): Promise<number | null> {
  const row = await db
    .selectFrom('backup_disk_revisions')
    .select('revision')
    .where('imp_id', '=', impID)
    .executeTakeFirst();

  return row?.revision ?? null;
}

export async function readLastBackupAt(
  db: ImpQueries,
  state: Pick<BackupStateFile, 'readState'>,
): Promise<Date | null> {
  const row = await db
    .selectFrom('backup_last_success')
    .select('finished_at_ms')
    .where('id', '=', 1)
    .executeTakeFirst();

  return row === undefined
    ? state.readState({ allowUnreadable: true }).lastRunAt
    : new Date(row.finished_at_ms);
}

interface BackupSuccessDeps {
  readonly transactions: Pick<Transactions, 'transact' | 'read' | 'write'>;
  readonly files: Pick<Files, 'listFiles' | 'holdFiles' | 'dropFiles'>;
  readonly keptHolder: Holder;
  readonly runHold: Hold;
}

interface BackupSuccess {
  readonly snapshotID: string;
  readonly finishedAtMs: number;
  readonly archived: ReadonlySet<string>;
  readonly copies: ReadonlyMap<
    string,
    {
      readonly id: FilesID;
      readonly revision: number | null;
    }
  >;
}

export async function writeBackupSuccess(
  deps: Readonly<BackupSuccessDeps>,
  success: Readonly<BackupSuccess>,
): Promise<void> {
  await deps.transactions.transact(async (trx) => {
    const db = deps.transactions.read(trx);

    const live = await db
      .selectFrom('imps')
      .innerJoin('backup_disk_revisions', 'backup_disk_revisions.imp_id', 'imps.id')
      .select(['imps.id', 'imps.state', 'imps.vm_id', 'backup_disk_revisions.revision'])
      .where('imps.kind', '=', 'user')
      .where('imps.backup', '=', 1)
      .execute();

    const byID = new Map(live.map((imp) => [imp.id, imp]));

    const kept = await deps.files.listFiles({ holder: deps.keptHolder, kind: 'backup' }, trx);

    for (const file of kept) {
      for (const hold of file.holds) {
        if (
          hold.feature === 'backup' &&
          hold.key === 'kept' &&
          hold.label !== undefined &&
          (!byID.has(hold.label) || success.archived.has(hold.label))
        ) {
          await deps.files.dropFiles(trx, { holder: deps.keptHolder, label: hold.label }, file.id);
        }
      }
    }

    for (const impID of success.archived) {
      const disk = success.copies.get(impID);
      const imp = byID.get(impID);

      invariant(disk);

      if (
        imp === undefined ||
        imp.vm_id !== null ||
        imp.state === 'running' ||
        disk.revision !== imp.revision
      ) {
        continue;
      }

      const row = await db
        .selectFrom('artifacts')
        .select('meta')
        .where('id', '=', disk.id)
        .executeTakeFirstOrThrow();

      const meta: unknown = row.meta === null ? null : JSON.parse(row.meta);

      invariant(isRecord(meta));

      await deps.transactions.write(trx, async (active) => {
        active.markMutation();

        await active.db
          .updateTable('artifacts')
          .set({ meta: JSON.stringify({ ...meta, backupDiskRevision: disk.revision }) })
          .where('id', '=', disk.id)
          .execute();
      });

      const refusal = await deps.files.holdFiles(trx, disk.id, {
        holder: deps.keptHolder,
        label: impID,
      });

      invariant(!isRefused(refusal), refusal?.message);
    }

    await deps.transactions.write(trx, async (active) => {
      active.markMutation();

      const values = { snapshot_id: success.snapshotID, finished_at_ms: success.finishedAtMs };

      await active.db
        .insertInto('backup_last_success')
        .values({ id: 1, ...values })
        .onConflict((conflict) => conflict.column('id').doUpdateSet(values))
        .execute();
    });

    await deps.files.dropFiles(trx, deps.runHold);
  });
}
