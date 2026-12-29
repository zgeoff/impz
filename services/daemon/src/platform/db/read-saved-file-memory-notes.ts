import { sql } from 'kysely';
import * as z from 'zod';
import { SavedMemoryNotesSchema } from '../saved-memory-notes-schema';
import type { ImpQueries } from './open-database';

const SavedMetaSchema = z.object({ memory: SavedMemoryNotesSchema });

export async function readSavedFileMemoryNotes(db: ImpQueries) {
  const rows = await db
    .selectFrom('artifacts')
    .select('meta')
    .where('state', '=', 'ready')
    .where(sql`json_type(case when json_valid(meta) then meta end, '$.memory')`, '=', 'object')
    .execute();

  return rows.flatMap((row) => {
    const raw: unknown = row.meta === null ? null : JSON.parse(row.meta);
    const parsed = SavedMetaSchema.safeParse(raw);

    return parsed.success ? [parsed.data.memory] : [];
  });
}
