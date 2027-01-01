import { buildImageConflict } from './build-image-conflict';
import { requireClientName } from './require-client-name';
import { requireSameSource } from './require-same-source';
import type { ImageRecord, ImageStore } from './types';

export async function requireNewName(
  store: Pick<ImageStore, 'probeImageAlias' | 'readImageByName'>,
  name: string,
  source: ImageRecord['source'],
): Promise<string> {
  const newName = requireClientName(name);

  const isAliased = await store.probeImageAlias(newName);

  if (isAliased) {
    throw buildImageConflict(
      newName,
      `image name ${newName} is held by an alias; remove the alias first`,
    );
  }

  const existing = await store.readImageByName(newName);

  requireSameSource(newName, existing, source);

  return newName;
}
