import type { ImpRef } from '@impz/api';
import type { ImpQueries } from '../../platform/db/open-database';
import { readImpById, readImpByName } from './list-imps';
import type { ImpRecord } from './list-imps';
import { toImpRecord } from './to-imp-record';

// An ID reads by ID. A plain name reads the imp with no project, and never an imp of that name in a
// project. A project and a name read that pair.
export async function readImpByRef(
  db: ImpQueries,
  ref: Readonly<ImpRef>,
): Promise<ImpRecord | undefined> {
  if (ref.kind === 'id') {
    return readImpById(db, ref.id);
  }

  if (ref.project === null) {
    return readImpByName(db, ref.name);
  }

  const row = await db
    .selectFrom('imps')
    .selectAll()
    .where('project', '=', ref.project)
    .where('name', '=', ref.name)
    .executeTakeFirst();

  return row === undefined ? undefined : toImpRecord(row);
}
