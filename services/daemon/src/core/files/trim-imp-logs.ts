import { listImps } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { trimVmLog } from '../../vm/storage/trim-vm-log';

interface TrimImpLogsDeps {
  readonly db: ImpDatabase;
  readonly storage: Pick<StorageBackend, 'resolveImpPaths'>;
}

// A guest's serial console goes to its imp's log on the host, so a guest can write there without
// end.
export async function trimImpLogs(deps: TrimImpLogsDeps): Promise<void> {
  for (const imp of await listImps(deps.db)) {
    trimVmLog(deps.storage.resolveImpPaths(imp.id));
  }
}
