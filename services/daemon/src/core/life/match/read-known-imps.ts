import { listImps } from '../../../platform/db/list-imps';
import type { ImpDatabase } from '../../../platform/db/open-database';
import type { KnownImp } from '../../../vm/runtime/vm-runtime';
import { readLegacyVmPids } from './read-legacy-vm-pids';

// Every imp that has a row, by ID, as the adoption of its VM needs it
export async function readKnownImps(db: ImpDatabase): Promise<ReadonlyMap<string, KnownImp>> {
  const imps = await listImps(db);
  const legacyPIDs = await readLegacyVmPids(db);

  return new Map(
    imps.map((imp) => [
      imp.id,
      { name: imp.name, jailUid: imp.jailUid, legacyPid: legacyPIDs.get(imp.id) ?? null },
    ]),
  );
}
