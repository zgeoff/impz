import type { SeedDeps } from './types';

interface ImageNameInput {
  readonly to: string;
  readonly from?: string;
}

// An image under a name that the code never gives it, so a restore meets a name that is taken.
export async function seedImageName(
  deps: SeedDeps,
  input: Readonly<ImageNameInput>,
): Promise<void> {
  const update = deps.db
    .updateTable('artifact_tags')
    .set({ name: input.to })
    .where('scope', '=', 'images')
    .where('alias_of', 'is', null);

  await (input.from === undefined ? update : update.where('name', '=', input.from)).execute();
}
