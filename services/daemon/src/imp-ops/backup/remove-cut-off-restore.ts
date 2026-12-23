import { rmSync } from 'node:fs';
import { getErrorMessage } from '@impz/shared';
import type { Imps } from '../../imps/imps/imp-service';
import { readImpById } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { buildBackupPaths } from '../../vm/storage/build-imp-paths';
import { createBackupState } from './create-backup-state';

interface CutOffRestoreDeps {
  readonly dataDir: string;
  readonly db: ImpDatabase;
  readonly imps: Pick<Imps, 'destroyImpId'>;
}

// Removes the imp a restore was creating when it was cut off, and the restore's downloaded files.
// Run it while no restore runs. It logs a failure instead of throwing it, so impd starts either way.
export async function removeCutOffRestore(deps: CutOffRestoreDeps): Promise<void> {
  const paths = buildBackupPaths(deps.dataDir);
  const state = createBackupState(paths);

  try {
    const impID = state.readState().restoringImpID;

    if (impID !== null) {
      const imp = await readImpById(deps.db, impID);

      // an imp that ran may hold work, even when its restore never finished
      const hasRun = imp !== undefined && (imp.awakeSince !== null || imp.awakeMs > 0);

      if (imp?.state === 'error' && !hasRun) {
        await deps.imps.destroyImpId(imp.id);

        getImpdLogger('backup')
          .with({ imp: imp.name })
          .info('removed: its restore was cut off partway; run the restore again');
      }

      state.writeState({ restoringImpID: null });
    }

    rmSync(paths.restoreDir, { recursive: true, force: true });
  } catch (error) {
    getImpdLogger('backup').warning('what a cut-off restore left is still here: {error}', {
      error: getErrorMessage(error),
    });
  }
}
