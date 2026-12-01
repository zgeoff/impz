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
    .updateTable('images')
    .set({ source: input.source, source_imp: input.sourceImp })
    .where('name', '=', input.name)
    .execute();
}
