import { listImps } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { trimLogFile } from '../../vm/files/write-regular-file';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { buildImpVmPaths } from '../../vm/storage/vm-paths';

interface TrimImpLogsDeps {
  readonly db: ImpDatabase;
  readonly storage: Pick<StorageBackend, 'resolveImpPaths'>;
}

// A guest's serial console goes to its imp's log on the host, so a guest can write there without
// end.
export async function trimImpLogs(deps: TrimImpLogsDeps): Promise<void> {
  for (const imp of await listImps(deps.db)) {
    trimLogFile(buildImpVmPaths(deps.storage.resolveImpPaths(imp.id)).logFile);
  }
}
