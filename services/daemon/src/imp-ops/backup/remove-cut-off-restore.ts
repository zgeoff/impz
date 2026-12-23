import { rmSync } from 'node:fs';
import { getErrorMessage } from '@impz/shared';
import { CREATE_CUT_OFF_ERROR } from '../../imps/imps/create-cut-off-error';
import type { Imps } from '../../imps/imps/imp-service';
import { readImpById } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { buildBackupPaths } from '../../vm/storage/build-imp-paths';

interface CutOffRestoreDeps {
  readonly db: ImpDatabase;
  readonly imps: Pick<Imps, 'destroyImpId'>;
  readonly paths: Pick<ReturnType<typeof buildBackupPaths>, 'restoreDir'>;
}

// Logs a failure instead of throwing it, so impd starts either way.
export async function removeCutOffRestore(
  deps: CutOffRestoreDeps,
  restoringImpID: string | null,
): Promise<void> {
  try {
    rmSync(deps.paths.restoreDir, { recursive: true, force: true });

    const imp = restoringImpID === null ? undefined : await readImpById(deps.db, restoringImpID);

    // a start clears this error, so an imp that still has it never ran
    if (imp?.state !== 'error' || imp.error !== CREATE_CUT_OFF_ERROR) {
      return;
    }

    await deps.imps.destroyImpId(imp.id);

    getImpdLogger('backup')
      .with({ imp: imp.name })
      .info('removed: impd stopped partway through its restore; run the restore again');
  } catch (error) {
    getImpdLogger('backup').warning('what a cut-off restore left is still here: {error}', {
      error: getErrorMessage(error),
    });
  }
}
