import type { ColdBootCause } from '@impz/api';
import type { ImpQueries } from '../../platform/db/open-database';

// why the next boot of the imp is a cold one; null when nothing but a start asks for it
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
