import type { SeedDeps } from './types';

// An artifact that another impd removed, with its unlabelled holds. A labelled hold, such as the
// name of an image, refuses this.
export async function seedArtifactGone(
  deps: Readonly<{ db: Pick<SeedDeps['db'], 'deleteFrom'> }>,
  input: Readonly<{ artifactId: string }>,
): Promise<void> {
  await deps.db
    .deleteFrom('file_holds')
    .where('artifact_id', '=', input.artifactId)
    .where('label', 'is', null)
    .execute();

  await deps.db.deleteFrom('artifacts').where('id', '=', input.artifactId).execute();
}
