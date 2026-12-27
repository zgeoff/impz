import { sql } from 'kysely';
import type { Selectable } from 'kysely';
import * as z from 'zod';
import type { DB } from './db';
import type { ImpQueries } from './open-database';

export type StoredRow<Name extends keyof DB> = Selectable<DB[Name]>;

const ColumnSchema = z.object({
  name: z.string(),
  columnName: z.string(),
  keyOrder: z.number(),
  referencesImp: z.number(),
  cascades: z.number().nullable(),
});

export async function readTableLayout(db: ImpQueries) {
  const result = await sql`
 SELECT t.name, c.name AS columnName, c.pk AS keyOrder,
   f."from" IS NOT NULL AS referencesImp, f.on_delete = 'CASCADE' AS cascades
 FROM sqlite_schema t
 JOIN pragma_table_info(t.name) c
 LEFT JOIN pragma_foreign_key_list(t.name) f
   ON f."from" = c.name AND f."table" = 'imps' AND f."to" = 'id'
 WHERE t.type = 'table' AND t.name NOT GLOB 'sqlite_*'
 ORDER BY t.name, c.pk, c.cid
 `.execute(db);

  return Map.groupBy(z.array(ColumnSchema).parse(result.rows), (column) => column.name);
}
