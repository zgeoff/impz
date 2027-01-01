import type { LiveGuard } from '../../api/types';
import { isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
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
): Promise<ImageRecord | Refused | undefined> {
  return storage.transact(async (store) => {
    const live = await write.guard?.(store.queries);

    if (isRefused(live)) {
      return live;
    }

    const exists = await store.probeImageAlias(alias);

    if (write.create === true && exists) {
      return buildImageConflict(alias, `alias ${alias} exists; it was not moved`);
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
