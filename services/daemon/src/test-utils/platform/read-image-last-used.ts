import type { ImpQueries } from '../../platform/db/open-database';
import { readImageArtifact, readImageByName } from '../../services/images/storage/create-image';

// When the files that have the name were last used.
export async function readImageLastUsed(db: ImpQueries, name: string): Promise<Date | undefined> {
  const image = await readImageByName(db, name);

  const files = image === undefined ? undefined : await readImageArtifact(db, image.id);

  return files?.lastUsedAt;
}
