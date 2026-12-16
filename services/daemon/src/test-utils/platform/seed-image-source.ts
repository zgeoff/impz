import type { ImageSource } from '@impz/api';
import { sql } from 'kysely';
import type { SeedDeps } from './types';

interface ImageSourceInput {
  readonly name: string;
  readonly source: ImageSource;
  readonly sourceImp: string;
}

// An image that an imp made, in place of the one that a pull made, with no build of the imp behind
// it.
export async function seedImageSource(
  deps: SeedDeps,
  input: Readonly<ImageSourceInput>,
): Promise<void> {
  await deps.db
    .updateTable('artifacts')
    .set({
      kind: input.source === 'imp' ? 'template' : 'image',
      origin_imp_id: input.sourceImp,
      meta: sql`json_set(coalesce(meta, '{}'), '$.source', ${input.source})`,
    })
    .where('id', 'in', (eb) =>
      eb
        .selectFrom('artifact_tags')
        .select('artifact_id')
        .where('scope', '=', 'images')
        .where('name', '=', input.name),
    )
    .execute();
}
