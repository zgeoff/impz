import { rmSync } from 'node:fs';
import { getErrorMessage } from '@impz/shared';
import { createBackupState } from '../../features/backups/create-backup-state';
import type { Imps } from '../../imps/imps/imp-service';
import { readImpById } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { buildBackupPaths } from '../../vm/storage/build-imp-paths';

interface CutOffRestoreDeps {
  readonly dataDir: string;
  readonly db: ImpDatabase;
  readonly imps: Pick<Imps, 'destroyImpId'>;
}

// Removes each imp a restore was creating when it was cut off, and the restore's downloaded files.
// Run it while no restore runs. It logs a failure instead of throwing it, so impd starts either way,
// and the next run tries again.
export async function removeCutOffRestore(deps: CutOffRestoreDeps): Promise<void> {
  const paths = buildBackupPaths(deps.dataDir);
  const state = createBackupState(paths);
  let impIDs: readonly string[];

  try {
    impIDs = state.readState().restoringImpIDs;
  } catch (error) {
    getImpdLogger('backup').warning('cut-off restore cleanup skipped: {error}', {
      error: getErrorMessage(error),
    });

    return;
  }

  for (const impID of impIDs) {
    try {
      await removePartialImp(deps, impID);

      const left = state.readState().restoringImpIDs.filter((id) => id !== impID);

      state.writeState({ restoringImpIDs: left });
    } catch (error) {
      getImpdLogger('backup').warning('imp {impID} is partly restored and still here: {error}', {
        impID,
        error: getErrorMessage(error),
      });
    }
  }

  try {
    rmSync(paths.restoreDir, { recursive: true, force: true });
  } catch (error) {
    getImpdLogger('backup').warning('the files of a cut-off restore are still here: {error}', {
      error: getErrorMessage(error),
    });
  }
}

async function removePartialImp(deps: CutOffRestoreDeps, impID: string): Promise<void> {
  const imp = await readImpById(deps.db, impID);

  // an imp that ran may hold work, even when its restore never finished
  if (imp?.state !== 'error' || imp.awakeSince !== null || imp.awakeMs > 0) {
    return;
  }

  await deps.imps.destroyImpId(imp.id);

  getImpdLogger('backup')
    .with({ imp: imp.name })
    .info('removed: its restore was cut off partway; run the restore again');
}
