import { listImps } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { parseStorageKey } from './parse-storage-key';
import type { LiveStorage } from './storage-backend';

// An artifact row of any state names its files, so the sweep never takes the files of a `removing`
// row before retention has. A new artifact's folder is outside the sweep.
export async function readLiveStorage(db: ImpDatabase): Promise<LiveStorage> {
  const imps = await listImps(db);
  const rows = await db.selectFrom('artifacts').select('storage_key').execute();

  const checkpointIds = new Set<string>();
  const imageDigests = new Set<string>();

  for (const row of rows) {
    const parsed = parseStorageKey(row.storage_key);

    if (parsed.kind === 'legacy-checkpoint') {
      checkpointIds.add(parsed.checkpointId);
    }

    if (parsed.kind === 'legacy-image') {
      imageDigests.add(parsed.digest);
    }
  }

  return { impIds: new Set(imps.map((imp) => imp.id)), checkpointIds, imageDigests };
}
