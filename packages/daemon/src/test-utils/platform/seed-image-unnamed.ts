import type { SeedDeps } from './types';

// An image that a re-add took its last name from: the artifact stays, with no name tag.
export async function seedImageUnnamed(
  deps: SeedDeps,
  input: Readonly<{ artifactId: string }>,
): Promise<void> {
  await deps.db
    .deleteFrom('artifact_tags')
    .where('scope', '=', 'images')
    .where('artifact_id', '=', input.artifactId)
    .execute();
}
