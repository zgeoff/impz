import { rmSync } from 'node:fs';
import { getErrorMessage } from '@impz/shared';
import type { Log } from '../../core/tables/types';

// Removes the folder of what a restore that was cut off had downloaded. Run it while no restore
// runs. It logs a failure instead of throwing it, so impd starts either way, and the next run tries
// again.
export function removeRestoreFiles(folder: string, log: Pick<Log, 'warn'>): void {
  try {
    rmSync(folder, { recursive: true, force: true });
  } catch (error) {
    log.warn('the files of a cut-off restore are still here: {error}', {
      error: getErrorMessage(error),
    });
  }
}
