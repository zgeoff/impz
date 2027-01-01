import type { LiveGuard } from '../../api/types';
import { buildImageConflict } from './build-image-conflict';
import type { ImageRecord, ImageStorage } from './types';

// Sets the alias, or moves it when it exists; with `create`, an alias that exists is a conflict.
// It finds no image when the image is missing or the alias is an image's name, and leaves the
// target's last use alone.
export function updateImageAlias(
  storage: Pick<ImageStorage, 'transact'>,
  alias: string,
  imageName: string,
  write: Readonly<{ create?: boolean; guard?: LiveGuard }>,
): Promise<ImageRecord | undefined> {
  return storage.transact(async (store) => {
    await write.guard?.(store.queries);

    const exists = await store.probeImageAlias(alias);

    if (write.create === true && exists) {
      throw buildImageConflict(alias, `alias ${alias} exists; it was not moved`);
    }

    const named = await store.readImageByName(imageName);
    const taken = await store.readImageByName(alias);

    const target = taken === undefined ? named : undefined;

    if (target !== undefined) {
      await store.writeImageAlias(alias, imageName);
    }

    return target;
  });
}
