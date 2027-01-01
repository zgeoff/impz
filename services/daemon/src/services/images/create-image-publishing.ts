import { dirname, join } from 'node:path';
import type { JsonValue } from '@impz/durable';
import { getErrorMessage } from '@impz/shared';
import { toSettledResult } from '@zgeoff/std';
import * as z from 'zod';
import type { Files, Holder } from '../../core/files/types';
import { isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import type { FilesID, Log } from '../../core/tables/types';
import type { ImageWriterDeps } from './rootfs/create-image-writer';
import type { ImageHolds, ImageRecord, NewImage } from './types';

interface ImagePublishingDeps {
  readonly files: Pick<Files, 'createFiles' | 'sweep'>;
  readonly holds: ImageHolds<Holder>;

  // writes an image's disk and its config from the tar into the folder
  readonly writeTree: (
    tarPath: string,
    directory: string,
    config: JsonValue,
  ) => Promise<Refused | null>;
  readonly writeToDisk: (paths: readonly string[]) => Promise<void>;
  readonly log: Pick<Log, 'warn'>;
}

export type ImagePublisher = ReturnType<typeof createImagePublishing>;

const TREE_REFUSED = new Error('the tar was refused');

// Gives saved files their name as an image, and removes at once the files that get none
export function createImagePublishing(deps: Readonly<ImagePublishingDeps>) {
  const files = deps.files;
  const holds = deps.holds;

  const sweepFiles = async (): Promise<void> => {
    await files.sweep({ isDryRun: false, removesUnknown: false, onlyTracked: true });
  };

  const trySweep = async (name: string): Promise<void> => {
    const swept = await toSettledResult(sweepFiles());

    if (swept.status === 'rejected') {
      deps.log.warn('image cleanup will retry after {name}: {error}', {
        name,
        error: getErrorMessage(swept.reason),
      });
    }
  };

  const publishImage = async (id: FilesID, image: NewImage): Promise<ImageRecord | Refused> => {
    const published = await toSettledResult(holds.publishImage(id, image));

    if (published.status === 'fulfilled' && !isRefused(published.value)) {
      return published.value;
    }

    await trySweep(image.name);

    if (published.status === 'rejected') {
      throw published.reason;
    }

    return published.value;
  };

  const writeArtifact: ImageWriterDeps['writeArtifact'] = async (write) => {
    const config = z.json().parse(write.config ?? {});
    const tree: { refused: Refused | null } = { refused: null };

    const staged = await toSettledResult(
      write.withTarRoomCredit(() =>
        files.createFiles({ kind: 'image', hold: holds.newHold, roomBytes: 0 }, async (paths) => {
          const directory = dirname(paths.disk);

          tree.refused = await deps.writeTree(write.tarPath, directory, config);

          // the files have no disk to save, so the write has to end here
          if (tree.refused !== null) {
            throw TREE_REFUSED;
          }

          await deps.writeToDisk([join(directory, 'config.json')]);
        }),
      ),
    );

    if (tree.refused !== null) {
      return tree.refused;
    }

    if (staged.status === 'rejected') {
      throw staged.reason;
    }

    return isRefused(staged.value) ? staged.value : publishImage(staged.value.id, write);
  };

  return {
    sweepFiles,
    publishImage,
    writeArtifact,
    dropFiles: async (id: FilesID): Promise<void> => {
      await holds.tryReleaseUnpublished(id);

      await trySweep(id);
    },

    // lets go of the files that an older run of impd left without a name
    dropLeftFiles: async (): Promise<void> => {
      const wasPending = await holds.afterImps();

      if (wasPending) {
        await trySweep('startup');
      }
    },
    retryUnpublished: async (): Promise<void> => {
      const wasReleased = await holds.retryUnpublished();

      if (wasReleased) {
        await trySweep('publication cleanup retry');
      }
    },
  };
}
