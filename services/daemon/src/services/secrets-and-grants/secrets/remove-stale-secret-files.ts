import { getErrorMessage } from '@impz/shared';
import type { Log } from '../../../core/tables/types';
import { listFileRemovals, removeFileRemoval } from '../storage/list-file-removals';
import { listSecretRows } from '../storage/list-secrets';
import type { SecretTables } from '../storage/types';
import type { SecretFiles } from './secret-files';

interface StaleFileDeps {
  readonly storage: SecretTables;
  readonly files: Pick<SecretFiles, 'remove' | 'keepOrphansExcept'>;
  readonly log: Log;
}

export async function removeStaleSecretFiles(deps: StaleFileDeps, at: Date): Promise<void> {
  const rows = await listSecretRows(deps.storage);

  const valueFiles = new Set(rows.map((row) => row.value_file));

  const pending = await removeRecordedFiles(deps, valueFiles);

  // kept aside, not deleted: a value no row names may be a secret added after
  // the database copy that a restore put back
  const orphans = deps.files.keepOrphansExcept(new Set([...valueFiles, ...pending]), at);

  for (const file of orphans.files) {
    deps.log.info('kept secret value file {file}, which no database row names, in {directory}', {
      file,
      directory: orphans.directory ?? '',
    });
  }
}

async function removeRecordedFiles(
  deps: StaleFileDeps,
  valueFiles: ReadonlySet<string>,
): Promise<string[]> {
  const recorded = await listFileRemovals(deps.storage);

  const failed: string[] = [];

  for (const file of recorded) {
    try {
      if (!valueFiles.has(file)) {
        deps.files.remove(file);
      }

      await removeFileRemoval(deps.storage, file);
    } catch (error) {
      failed.push(file);

      deps.log.warn('could not remove an old secret value file: {error}', {
        error: getErrorMessage(error),
      });
    }
  }

  return failed;
}
