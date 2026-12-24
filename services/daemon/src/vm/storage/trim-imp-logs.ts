import { getErrorMessage } from '@impz/shared';
import { listImps } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { trimLogFile } from '../files/write-regular-file';
import type { StorageBackend } from './storage-backend';
import { buildImpVmPaths } from './vm-paths';

interface TrimImpLogsDeps {
  readonly db: ImpDatabase;
  readonly storage: Pick<StorageBackend, 'resolveImpPaths'>;
}

// A guest's serial console goes to its imp's log on the host, so a guest can write there without
// end.
export async function trimImpLogs(deps: TrimImpLogsDeps): Promise<void> {
  for (const imp of await listImps(deps.db)) {
    try {
      trimLogFile(buildImpVmPaths(deps.storage.resolveImpPaths(imp.id)).logFile);
    } catch (error) {
      getImpdLogger('disk')
        .with({ imp: imp.name })
        .warning('could not trim the log: {error}', { error: getErrorMessage(error) });
    }
  }
}
