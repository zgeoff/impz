import type { SeedDeps } from './types';

// An image that a re-add took its last name from: the files stay, with no name.
export async function seedImageUnnamed(
  deps: SeedDeps,
  input: Readonly<{ artifactId: string }>,
): Promise<void> {
  const dropped = await deps.db
    .deleteFrom('file_holds')
    .where('holder', '=', 'images')
    .where('artifact_id', '=', input.artifactId)
    .returning('label')
    .execute();

  const names = dropped.flatMap((hold) => (hold.label === null ? [] : [hold.label]));

  await deps.db.deleteFrom('image_names').where('name', 'in', names).execute();
}
