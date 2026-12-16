import type { SeedDeps } from './types';

interface ImageLastUsedInput {
  readonly atMs: number;
  readonly name?: string;
}

// An image last used before the clock's present: createImage and updateImageUse only stamp the
// present, and the eviction and the build prune pick their victims by an older use.
export async function seedImageLastUsed(
  deps: SeedDeps,
  input: Readonly<ImageLastUsedInput>,
): Promise<void> {
  const update = deps.db
    .updateTable('artifacts')
    .set({ last_used_at: input.atMs })
    .where('kind', 'in', ['image', 'template']);

  await (
    input.name === undefined
      ? update
      : update.where('id', 'in', (eb) =>
          eb
            .selectFrom('artifact_tags')
            .select('artifact_id')
            .where('scope', '=', 'images')
            .where('name', '=', input.name ?? ''),
        )
  ).execute();
}
