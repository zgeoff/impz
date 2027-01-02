import type { Refused } from '../../core/tables/refused';
import { buildImageConflict } from './build-image-conflict';
import { checkClientName } from './check-client-name';
import { checkSameSource } from './check-same-source';
import type { ImageRecord, ImageStore } from './types';

export async function checkNewName(
  store: Pick<ImageStore, 'probeImageAlias' | 'readImageByName'>,
  name: string,
  source: ImageRecord['source'],
): Promise<Refused | null> {
  const reserved = checkClientName(name);

  if (reserved !== null) {
    return reserved;
  }

  const isAliased = await store.probeImageAlias(name);

  if (isAliased) {
    return buildImageConflict(
      name,
      `image name ${name} is held by an alias; remove the alias first`,
    );
  }

  const existing = await store.readImageByName(name);

  return checkSameSource(name, existing, source);
}
