import { mkdirSync, readFileSync } from 'node:fs';
import { getErrorMessage } from '@impz/shared';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import type { Files, Hold, Holder } from '../../core/files/types';
import { isRefused } from '../../core/tables/refused';
import type { FilesID } from '../../core/tables/types';
import type { BackupPorts, BackupStore, Transact } from './types';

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
  deps: Pick<BackupPorts, 'paths' | 'writeFileDurably'>,
): BackupStateFile {
  const paths = deps.paths;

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

    deps.writeFileDurably(paths.state, JSON.stringify({ ...readState(), ...change }));
  };

  return { readState, writeState };
}

export async function readLastBackupAt(
  store: Pick<BackupStore, 'readLastSuccessMs'>,
  state: Pick<BackupStateFile, 'readState'>,
): Promise<Date | null> {
  const finishedAtMs = await store.readLastSuccessMs();

  return finishedAtMs === null
    ? state.readState({ allowUnreadable: true }).lastRunAt
    : new Date(finishedAtMs);
}

interface BackupSuccessDeps {
  readonly transact: Transact;
  readonly store: Pick<BackupStore, 'listDiskRevisions' | 'writeCopyRevision' | 'writeLastSuccess'>;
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
  await deps.transact(async (trx) => {
    const live = await deps.store.listDiskRevisions(trx);

    const byID = new Map(live.map((disk) => [disk.impID, disk]));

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
      const copy = success.copies.get(impID);
      const disk = byID.get(impID);

      invariant(copy);

      if (disk?.isAtRest !== true || copy.revision !== disk.revision) {
        continue;
      }

      await deps.store.writeCopyRevision(trx, copy.id, disk.revision);

      const refusal = await deps.files.holdFiles(trx, copy.id, {
        holder: deps.keptHolder,
        label: impID,
      });

      invariant(!isRefused(refusal), refusal?.message);
    }

    await deps.store.writeLastSuccess(trx, success);
    await deps.files.dropFiles(trx, deps.runHold);
  });
}
