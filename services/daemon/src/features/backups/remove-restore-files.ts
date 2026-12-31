import { rmSync } from 'node:fs';
import { getErrorMessage } from '@impz/shared';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { buildBackupPaths } from '../../vm/storage/build-imp-paths';

// Removes what a restore that was cut off had downloaded. Run it while no restore runs. It logs a
// failure instead of throwing it, so impd starts either way, and the next run tries again.
export function removeRestoreFiles(dataDir: string): void {
  try {
    rmSync(buildBackupPaths(dataDir).restoreDir, { recursive: true, force: true });
  } catch (error) {
    getImpdLogger('backup').warning('the files of a cut-off restore are still here: {error}', {
      error: getErrorMessage(error),
    });
  }
}
