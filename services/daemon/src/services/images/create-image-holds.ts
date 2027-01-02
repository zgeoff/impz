import { getErrorMessage } from '@impz/shared';
import { toSettledResult } from '@zgeoff/std';
import { isRefused } from '../../core/tables/refused';
import type { FilesID } from '../../core/tables/types';
import type { ImageHolds, ImageHoldsDeps, ImagesDeps } from './types';
import { writePublishedImage } from './write-published-image';

export function createImageHolds<Holder extends string>(
  holds: Readonly<ImageHoldsDeps<Holder>>,
  deps: Readonly<{ config: Pick<ImagesDeps['config'], 'guestArch'> }> & Pick<ImagesDeps, 'log'>,
): ImageHolds<Holder> {
  const newHold = { holder: holds.openHolds('images').buildHolder('new') };

  const failed = new Set<FilesID>();

  const tryReleaseUnpublished = async (id: FilesID): Promise<boolean> => {
    const cleanup = await toSettledResult(holds.transact((store) => store.dropFiles(newHold, id)));

    if (cleanup.status === 'rejected') {
      failed.add(id);

      deps.log.warn('could not release unpublished image files {id}: {error}', {
        id,
        error: getErrorMessage(cleanup.reason),
      });

      return false;
    }

    failed.delete(id);

    return true;
  };

  return {
    newHold,
    tryReleaseUnpublished,
    publishImage: async (id, image) => {
      const ended = await toSettledResult(
        holds.transact(async (store, atMs) => {
          const published = await writePublishedImage(
            store,
            { id, holder: newHold.holder },
            image,
            {
              atMs,
              hostArch: deps.config.guestArch,
              buildFilesMissingError: holds.buildFilesMissingError,
            },
          );

          if (!isRefused(published)) {
            await store.dropFiles(newHold, id);
          }

          return published;
        }),
      );

      if (ended.status === 'fulfilled' && !isRefused(ended.value)) {
        failed.delete(id);

        return ended.value;
      }

      await tryReleaseUnpublished(id);

      if (ended.status === 'rejected') {
        throw ended.reason;
      }

      return ended.value;
    },
    retryUnpublished: async () => {
      // a release that fails again puts its ID back, so the pass runs over a copy
      const pending = [...failed];
      let released = false;

      for (const id of pending) {
        const cleaned = await tryReleaseUnpublished(id);

        released = cleaned || released;
      }

      return released;
    },
    afterImps: async () => {
      const isPending = await holds.probeUnpublished(newHold.holder);

      if (!isPending) {
        return false;
      }

      await holds.transact((store) => store.dropFiles(newHold));

      return true;
    },
  };
}
