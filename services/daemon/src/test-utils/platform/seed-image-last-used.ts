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
  const update = deps.db.updateTable('image_file_metadata').set({ last_used_at: input.atMs });

  await (
    input.name === undefined
      ? update
      : update.where('files_id', 'in', (eb) =>
          eb
            .selectFrom('file_holds')
            .select('artifact_id')
            .where('holder', '=', 'images')
            .where('label', '=', input.name ?? ''),
        )
  ).execute();
}
