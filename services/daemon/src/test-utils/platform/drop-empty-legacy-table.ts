import { sql } from 'kysely';
import invariant from 'tiny-invariant';
import type { ImpQueries } from '../../platform/db/open-database';

export async function dropEmptyLegacyTable(db: ImpQueries, table: string): Promise<void> {
  const result = await sql`SELECT 1 FROM ${sql.table(table)} LIMIT 1`.execute(db);

  invariant(result.rows.length === 0, `Expected ${table} to be empty before dropping it.`);

  await db.schema.dropTable(table).execute();
}
