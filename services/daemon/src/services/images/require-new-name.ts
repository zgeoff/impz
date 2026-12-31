import type { ImpDatabase } from '../../platform/db/open-database';
import { buildConflictError } from '../../platform/errors/build-not-found-error';
import { requireClientName } from './require-client-name';
import { requireSameSource } from './require-same-source';
import { readImageByName } from './storage/create-image';
import type { ImageRecord } from './storage/image-record';
import { probeImageAlias } from './storage/probe-image-alias';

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
