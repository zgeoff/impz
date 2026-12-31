import type { ImpQueries } from '../../../platform/db/open-database';

export async function removeLegacyVmPids(db: ImpQueries): Promise<void> {
  await db.deleteFrom('imp_legacy_vms').execute();
}
