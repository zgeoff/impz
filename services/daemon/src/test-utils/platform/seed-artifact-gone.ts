import type { SeedDeps } from './types';

// An artifact that an impd from before the file holds removed. A labelled hold, such as the name of
// an image, refuses this.
export async function seedArtifactGone(
  deps: SeedDeps,
  input: Readonly<{ artifactId: string }>,
): Promise<void> {
  await deps.db
    .deleteFrom('artifact_holders')
    .where('artifact_id', '=', input.artifactId)
    .execute();

  await deps.db.deleteFrom('artifacts').where('id', '=', input.artifactId).execute();
}
