import { getErrorMessage } from '@impz/shared';
import { toSettledResult } from '@zgeoff/std';
import type { FilesID } from '../../core/tables/types';
import { withImpSavepoint, withImpTransaction } from '../../platform/db/with-imp-transaction';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { writePublishedImage } from './storage/write-published-image';
import type { ImageHolds, ImageHoldsDeps, ImagesDeps } from './types';

export function createImageHolds<Holder extends string>(
  holds: Readonly<ImageHoldsDeps<Holder>>,
  deps: Pick<ImagesDeps, 'db' | 'config' | 'writeName'>,
): ImageHolds<Holder> {
  const newHold = { holder: holds.openHolds('images').buildHolder('new') };

  const failed = new Set<FilesID>();

  const dropUnpublished = (trx: ImpTransaction, id?: FilesID) =>
    withImpSavepoint(trx, (joined) => holds.dropFiles(joined, newHold, id));

  const tryReleaseUnpublished = async (id: FilesID): Promise<boolean> => {
    const cleanup = await toSettledResult(
      withImpTransaction(deps.db, (trx) => dropUnpublished(trx, id)),
    );

    if (cleanup.status === 'rejected') {
      failed.add(id);

      getImpdLogger('image').warning('could not release unpublished image files {id}: {error}', {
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
    publishImage: async (id, image) => {
      try {
        const imageRecord = await withImpTransaction(deps.db, async (trx, atMs) => {
          const published = await writePublishedImage(trx, { id, holder: newHold.holder }, image, {
            atMs,
            hostArch: deps.config.guestArch,
            writeName: deps.writeName,
            writeMetadata: holds.writeMetadata,
          });

          await dropUnpublished(trx, id);

          return published;
        });

        failed.delete(id);

        return imageRecord;
      } catch (error) {
        await tryReleaseUnpublished(id);

        throw error;
      }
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
      const pending = await deps.db
        .selectFrom('file_holds')
        .select('artifact_id')
        .where('holder', '=', newHold.holder)
        .where('label', 'is', null)
        .executeTakeFirst();

      if (pending === undefined) {
        return false;
      }

      await withImpTransaction(deps.db, (trx) => dropUnpublished(trx));

      return true;
    },
  };
}
