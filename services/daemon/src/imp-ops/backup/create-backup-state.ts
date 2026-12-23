import { mkdirSync, readFileSync } from 'node:fs';
import * as z from 'zod';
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

  // the imp that a restore is creating, until its disk and grants are whole or it is gone again
  restoringImpID: z.string().nullable().default(null),
});

type BackupState = z.infer<typeof BackupStateSchema>;

export interface BackupStateFile {
  readonly readState: () => BackupState;
  readonly writeState: (change: Partial<BackupState>) => void;
}

export function createBackupState(
  paths: Pick<ReturnType<typeof buildBackupPaths>, 'directoryPath' | 'state'>,
): BackupStateFile {
  const readState = (): BackupState => {
    try {
      return BackupStateSchema.parse(JSON.parse(readFileSync(paths.state, 'utf8')));
    } catch {
      return BackupStateSchema.parse({});
    }
  };

  const writeState = (change: Partial<BackupState>): void => {
    mkdirSync(paths.directoryPath, { recursive: true });
    writeFileDurably(paths.state, JSON.stringify({ ...readState(), ...change }));
  };

  return { readState, writeState };
}
