import { sql } from 'kysely';
import * as z from 'zod';
import type { ImpDatabase } from '../../platform/db/open-database';

export async function createTestCatalog(db: ImpDatabase) {
  await db.schema
    .createTable('fixture_catalog')
    .addColumn('imp_id', 'text', (column) =>
      column.notNull().references('imps.id').onDelete('cascade'),
    )
    .addColumn('item', 'text', (column) => column.notNull())
    .execute();

  return {
    add: async (id: string, item: string) => {
      await sql`insert into fixture_catalog (imp_id, item) values (${id}, ${item})`.execute(db);
    },
    list: async (id: string) => {
      const result = await sql`
        select item from fixture_catalog where imp_id = ${id} order by item
      `.execute(db);

      return z
        .array(z.object({ item: z.string() }))
        .parse(result.rows)
        .map((row) => row.item);
    },
  };
}
