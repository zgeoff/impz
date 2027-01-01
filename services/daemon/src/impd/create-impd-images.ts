import { dirname, join } from 'node:path';
import { getErrorMessage } from '@impz/shared';
import { toSettledResult } from '@zgeoff/std';
import * as z from 'zod';
import type { Config } from '../config';
import type { CoreDrivers } from '../core/create-core';
import type { createSavedFiles } from '../core/files/create-saved-files';
import type { DiskBudget } from '../core/files/disk-budget';
import type { Holder } from '../core/files/types';
import type { FilesID } from '../core/tables/types';
import { ImpdError } from '../platform/errors/impd-error';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import { startRealTimer } from '../platform/process/start-real-timer';
import { writeToDiskAsync } from '../platform/process/write-to-disk-async';
import { createTarStarter } from '../services/images/rootfs/create-tar-starter';
import type { Builders, NewImage } from '../services/images/types';
import { countTreeBytes } from '../vm/storage/count-tree-bytes';
import { createImageService } from './create-image-service';
import type { ImageHolds, ImageService, ImageServiceDeps } from './create-image-service';
import type { ImpdDeps } from './impd-deps';
import type { ImpdTables } from './open-impd-tables';
import type { Loop, Part } from './types';

type ImagePublishing = Pick<ImageHolds<Holder>, 'newHold' | 'publishImage'>;

interface ImageSources {
  readonly tables: Pick<ImpdTables, 'transact' | 'writeImageMetadata'>;
  readonly saved: Pick<ReturnType<typeof createSavedFiles>, 'files' | 'openHolds'>;
  readonly diskBudget: DiskBudget;
  readonly writeImageTree: CoreDrivers['writeImageTree'];
}

export interface ImpdImages {
  readonly images: ImageService;
  readonly imagesPart: Pick<Part, 'afterImps' | 'loops' | 'listWarnings'>;
  readonly imagePublishing: ImagePublishing;

  // the same for the copy of an imp's disk; files that get no name go at once
  readonly templateImages: ImagePublishing & {
    readonly dropFiles: (id: FilesID) => Promise<void>;
  };
  readonly writeImageArtifact: ImageServiceDeps['writeArtifact'];
  readonly imageLoops: readonly Loop[];

  // null until the helpers that an older run of impd left are gone
  readonly readBuilders: () => Builders | null;
  readonly setBuilders: (builders: Builders) => void;
}

// The images of this host, whose files are saved files that the images service holds
export function createImpdImages(
  config: Config,
  deps: Readonly<ImpdDeps>,
  sources: Readonly<ImageSources>,
): ImpdImages {
  const files = sources.saved.files;
  const transact = sources.tables.transact;
  const opened: { builders: Builders | null } = { builders: null };
  const readBuilders = () => opened.builders;

  const sweepImages = () =>
    files.sweep({ isDryRun: false, removesUnknown: false, onlyTracked: true });

  const trySweepImages = async (name: string): Promise<void> => {
    const swept = await toSettledResult(sweepImages());

    if (swept.status === 'rejected') {
      getImpdLogger('image').warning('image cleanup will retry after {name}: {error}', {
        name,
        error: getErrorMessage(swept.reason),
      });
    }
  };

  const publishImage: ImagePublishing['publishImage'] = async (id, image) => {
    try {
      return await holds.publishImage(id, image);
    } catch (error) {
      await trySweepImages(image.name);

      throw error;
    }
  };

  const writeImageArtifact: ImageServiceDeps['writeArtifact'] = async (write) => {
    const ociConfig = z.json().parse(write.config ?? {});

    const staged = await write.withTarRoomCredit(() =>
      files.createFiles({ kind: 'image', hold: holds.newHold, roomBytes: 0 }, async (paths) => {
        const directory = dirname(paths.disk);

        await sources.writeImageTree(write.tarPath, directory, ociConfig);

        await writeToDiskAsync([join(directory, 'config.json')]);
      }),
    );

    if (staged.kind === 'refused') {
      throw new ImpdError(staged.code, { message: staged.message, data: staged.data });
    }

    return publishImage(staged.id, write);
  };

  const images = createImageService({
    config,
    db: deps.db,
    storage: {
      readUsage: async () => {
        const usage = await files.readDiskUse();

        const room = usage.room;

        return { availableBytes: room.freeBytes, usedBytes: room.totalBytes - room.freeBytes };
      },
      readPartState: deps.storage.readPartState,
    },
    diskBudget: sources.diskBudget,
    readRetention: () => async () => {
      await sweepImages();
    },
    writeArtifact: writeImageArtifact,
    readBuilders,
    runCommand: deps.runCommand,
    runStreamed: deps.runStreamed,
    startTar: createTarStarter(deps.spawn),
    countTreeBytes,
    startTimer: startRealTimer,
    clock: { now: deps.clock.now },
    ...deps.images,
  });

  const holds: ImageHolds<Holder> = images.openImageHolds({
    openHolds: sources.saved.openHolds,
    dropFiles: async (joined, hold, id) => {
      await transact((trx) => files.dropFiles(trx, hold, id), joined);
    },
    writeMetadata: async (joined, row) => {
      await transact((trx) => sources.tables.writeImageMetadata(trx, row), joined);
    },
  });

  return {
    images,
    imagesPart: {
      afterImps: async () => {
        const pending = await holds.afterImps();

        if (pending) {
          await trySweepImages('startup');
        }

        await images.runFileCheck();
      },
      loops: [{ name: 'files', everyMs: 60_000, run: images.runFileCheck }],
      listWarnings: images.listWarnings,
    },
    imagePublishing: { newHold: holds.newHold, publishImage: holds.publishImage },
    templateImages: {
      newHold: holds.newHold,
      publishImage: async (id: FilesID, image: NewImage) => {
        const published = await publishImage(id, image);

        await images.runImageEviction();

        return published;
      },
      dropFiles: async (id: FilesID) => {
        await holds.tryReleaseUnpublished(id);

        await trySweepImages(id);
      },
    },
    writeImageArtifact,
    imageLoops: [
      {
        name: 'image-publication-cleanup',
        everyMs: 60_000,
        run: async () => {
          const released = await holds.retryUnpublished();

          if (released) {
            await trySweepImages('publication cleanup retry');
          }
        },
      },

      // a guest that writes to its disk calls nothing in impd, so only a timer sees that growth
      ...(config.imageEviction === null
        ? []
        : [{ name: 'image-eviction', everyMs: 60_000, run: images.runImageEviction }]),
    ],
    readBuilders,
    setBuilders: (builders) => {
      opened.builders = builders;
    },
  };
}
