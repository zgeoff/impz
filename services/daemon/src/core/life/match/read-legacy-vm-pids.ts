import type { ImpQueries } from '../../../platform/db/open-database';

// The pid that an older impd kept in a running imp's row, for the startup adoption to match.
export async function readLegacyVmPids(db: ImpQueries): Promise<Map<string, number>> {
  const rows = await db.selectFrom('imp_legacy_vms').select(['imp_id', 'pid']).execute();

  return new Map(rows.map((row) => [row.imp_id, row.pid]));
}
