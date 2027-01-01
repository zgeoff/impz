import * as z from 'zod';
import type { ImpQueries } from '../../platform/db/open-database';
import { SavedMemoryNotesSchema } from './saved-memory-notes-schema';

const SavedMetaSchema = z.object({ memory: SavedMemoryNotesSchema });

export async function readSavedFileMemoryNotes(db: ImpQueries) {
  const rows = await db
    .selectFrom('artifacts')
    .select('meta')
    .where('state', '=', 'ready')
    .where((eb) => {
      const isValid = eb.fn<number>('json_valid', ['meta']);
      const meta = eb.case().when(isValid, '=', 1).then(eb.ref('meta')).end();

      return eb(eb.fn<string>('json_type', [meta, eb.val('$.memory')]), '=', 'object');
    })
    .execute();

  return rows.flatMap((row) => {
    const raw: unknown = row.meta === null ? null : JSON.parse(row.meta);
    const parsed = SavedMetaSchema.safeParse(raw);

    return parsed.success ? [parsed.data.memory] : [];
  });
}
