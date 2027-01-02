import type { ImpQueries } from '../../platform/db/open-database';
import { listImps, readImpById } from '../rows/list-imps';
import type { StoredImp } from './stored-imp';
import { toStoredImp } from './to-stored-imp';

export async function readStoredImp(db: ImpQueries, id: string): Promise<StoredImp | undefined> {
  const row = await readImpById(db, id);

  return row === undefined ? undefined : toStoredImp(row);
}

// hidden imps too, in the order of their names
export async function listStoredImps(db: ImpQueries): Promise<StoredImp[]> {
  const rows = await listImps(db);

  return rows.map((row) => toStoredImp(row));
}
