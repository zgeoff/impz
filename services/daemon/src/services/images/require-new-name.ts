import { readImageByName } from '../../platform/db/create-image';
import type { ImageRecord } from '../../platform/db/image-record';
import type { ImpDatabase } from '../../platform/db/open-database';
import { probeImageAlias } from '../../platform/db/probe-image-alias';
import { buildConflictError } from '../../platform/errors/build-not-found-error';
import { requireClientName } from './require-client-name';
import { requireSameSource } from './require-same-source';

export async function requireNewName(
  db: ImpDatabase,
  name: string,
  source: ImageRecord['source'],
): Promise<string> {
  const newName = requireClientName(name);

  const isAliased = await probeImageAlias(db, newName);

  if (isAliased) {
    throw buildConflictError(
      'image',
      newName,
      `image name ${newName} is held by an alias; remove the alias first`,
    );
  }

  const existing = await readImageByName(db, newName);

  requireSameSource(newName, existing, source);

  return newName;
}
