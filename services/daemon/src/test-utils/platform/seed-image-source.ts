import type { ImageSource } from '@impz/api';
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
    })
    .where('id', 'in', (eb) =>
      eb
        .selectFrom('file_holds')
        .select('artifact_id')
        .where('holder', '=', 'images')
        .where('label', '=', input.name),
    )
    .execute();
}
