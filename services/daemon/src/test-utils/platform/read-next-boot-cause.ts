import type { ColdBootCause } from '@impz/api';
import type { ImpQueries } from '../../platform/db/open-database';

export async function readNextBootCause(
  db: ImpQueries,
  impID: string,
): Promise<ColdBootCause | null> {
  const row = await db
    .selectFrom('imps')
    .select('next_boot_cause')
    .where('id', '=', impID)
    .executeTakeFirst();

  return row?.next_boot_cause ?? null;
}
