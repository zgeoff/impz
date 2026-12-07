import type { ImpRecord } from './list-imps';
import type { ImpQueries } from './open-database';
import { pickImpByLabel } from './pick-imp-by-label';
import { readImpsByLabel } from './read-imps-by-label';

// The one imp served at a host label; none when no imp or more than one holds it.
export async function readImpByLabel(
  db: ImpQueries,
  label: string,
): Promise<ImpRecord | undefined> {
  const holders = await readImpsByLabel(db, label);

  return pickImpByLabel(holders, label);
}
