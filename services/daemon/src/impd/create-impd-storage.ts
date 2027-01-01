import { dirname, join } from 'node:path';
import type { JsonValue } from '@impz/durable';
import { getErrorMessage } from '@impz/shared';
import { toSettledResult } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import type { Config } from '../config';
import type { createSavedFiles } from '../core/files/create-saved-files';
import { createDiskBudget } from '../core/files/disk-budget';
import type { DiskBudget } from '../core/files/disk-budget';
import { createDiskUsageCache } from '../core/files/disk-usage-cache';
import type { DiskUsageCache } from '../core/files/disk-usage-cache';
import type { Files, Holder } from '../core/files/types';
import type { Transactions } from '../core/tables/create-transactions';
import type { FilesID } from '../core/tables/types';
import { listCheckpoints } from '../features/checkpoints/checkpoint-record';
import { ImpdError } from '../platform/errors/impd-error';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import { startRealTimer } from '../platform/process/start-real-timer';
import { writeToDiskAsync } from '../platform/process/write-to-disk-async';
import { createTarStarter } from '../services/images/rootfs/create-tar-starter';
import type { Builders, NewImage } from '../services/images/types';
import { countTreeBytes } from '../vm/storage/count-tree-bytes';
import { buildCheckpointStore } from './build-checkpoint-store';
import { createImageService } from './create-image-service';
import type { ImageHolds, ImageService, ImageServiceDeps } from './create-image-service';
import { createImpdCapture } from './create-impd-capture';
import type { CaptureCore, CheckpointPublished } from './create-impd-capture';
import type { createParts } from './create-parts';
import type { ImpdDeps } from './impd-deps';
import type { Part } from './types';

type SavedFilesService = Pick<ReturnType<typeof createSavedFiles>, 'files' | 'openHolds'>;

type ImagePublishing = Pick<ImageHolds<Holder>, 'newHold' | 'publishImage'>;

type WriteImageTree = (tarPath: string, directory: string, config: JsonValue) => Promise<void>;

export interface ImpdStorage {
  // the keys whose files are in place before their row, which a sweep reads as live names
  readonly publishingKeys: Set<string>;
  readonly diskBudget: DiskBudget;
  readonly readBuilders: () => Builders | null;
  readonly setBuilders: (builders: Builders) => void;

  // the tree writer and the retention pass are built with the VM runtime
  readonly setImageTreeWriter: (write: WriteImageTree) => void;
  readonly readRetention: () => () => Promise<void>;
  readonly setRetention: (run: () => Promise<void>) => void;
  readonly openImageFiles: (saved: SavedFilesService, transact: Transactions['transact']) => void;
  readonly imagesPart: Pick<Part, 'afterImps' | 'loops' | 'listWarnings'>;
  readonly retryImagePublicationCleanup: () => Promise<void>;
  readonly imagePublishing: ImagePublishing;

  // the same for the copy of an imp's disk; files that get no name go at once
  readonly templateImages: ImagePublishing & {
    readonly dropFiles: (id: FilesID) => Promise<void>;
  };
  readonly writeImageArtifact: ImageServiceDeps['writeArtifact'];
  readonly images: ImageService;
  readonly diskUsage: DiskUsageCache;
  readonly createCapture: ReturnType<typeof createImpdCapture>;
}

export function createImpdStorage(
  config: Config,
  deps: Readonly<ImpdDeps>,
  core: CaptureCore & Pick<ReturnType<typeof createParts>, 'writeImageMetadata'>,
  onCheckpointPublished: CheckpointPublished,
): ImpdStorage {
  const storage = deps.storage;
  const zfsCommitDelayMs = config.storageBackend === 'zfs' ? 20_000 : 0;

  const diskBudget = createDiskBudget({
    storage: deps.readDiskSpace === undefined ? storage : { readUsage: deps.readDiskSpace },
    reserveBytes: config.diskReserveBytes,
    releaseDelayMs: zfsCommitDelayMs,
  });

  const buildersHolder: { builders: Builders | null } = { builders: null };
  const imageTreeHolder: { write?: WriteImageTree } = {};
  const retentionHolder: { run: (() => Promise<void>) | null } = { run: null };
  const readBuilders = () => buildersHolder.builders;

  const imageFiles: {
    start?: {
      readonly files: Files;
      readonly holds: ImageHolds<Holder>;
    };
  } = {};

  const requireImageFiles = () => {
    invariant(imageFiles.start, 'Images are wired before requests open.');

    return imageFiles.start;
  };

  const readRetention = (): (() => Promise<void>) => {
    invariant(retentionHolder.run, 'the retention pass is built with the VM runtime');

    return retentionHolder.run;
  };

  const sweepImages = () =>
    requireImageFiles().files.sweep({ isDryRun: false, removesUnknown: false, onlyTracked: true });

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
      return await requireImageFiles().holds.publishImage(id, image);
    } catch (error) {
      await trySweepImages(image.name);

      throw error;
    }
  };

  const writeImageArtifact: ImageServiceDeps['writeArtifact'] = async (write) => {
    const opened = requireImageFiles();
    const ociConfig = z.json().parse(write.config ?? {});
    const writeTree = imageTreeHolder.write;

    invariant(writeTree, 'Images are wired before requests open.');

    const staged = await write.withTarRoomCredit(() =>
      opened.files.createFiles(
        { kind: 'image', hold: opened.holds.newHold, roomBytes: 0 },
        async (paths) => {
          const directory = dirname(paths.disk);

          await writeTree(write.tarPath, directory, ociConfig);
          await writeToDiskAsync([join(directory, 'config.json')]);
        },
      ),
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
        const usage = await requireImageFiles().files.readDiskUse();

        const room = usage.room;

        return { availableBytes: room.freeBytes, usedBytes: room.totalBytes - room.freeBytes };
      },
      readPartState: storage.readPartState,
    },
    diskBudget,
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

  const diskUsage = createDiskUsageCache({
    db: deps.db,
    storage,
    listCheckpointIDs: async (impID) => {
      const checkpoints = await listCheckpoints(buildCheckpointStore(deps.db), impID);

      return checkpoints.map((checkpoint) => checkpoint.id);
    },
    now: deps.clock.now,
    startTimer: deps.clock.schedule,
  });

  return {
    publishingKeys: new Set(),
    diskBudget,
    readBuilders,
    setBuilders: (builders) => {
      buildersHolder.builders = builders;
    },
    readRetention,
    setImageTreeWriter: (write) => {
      imageTreeHolder.write = write;
    },
    setRetention: (run) => {
      retentionHolder.run = run;
    },
    openImageFiles: (saved, transact) => {
      const holds = images.openImageHolds({
        openHolds: saved.openHolds,
        dropFiles: async (joined, hold, id) => {
          await transact((trx) => saved.files.dropFiles(trx, hold, id), joined);
        },
        writeMetadata: async (joined, row) => {
          await transact((trx) => core.writeImageMetadata(trx, row), joined);
        },
      });

      imageFiles.start = { files: saved.files, holds };
    },
    get imagePublishing() {
      const holds = requireImageFiles().holds;

      return { newHold: holds.newHold, publishImage: holds.publishImage };
    },
    get templateImages() {
      const holds = requireImageFiles().holds;

      return {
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
      };
    },
    imagesPart: {
      afterImps: async () => {
        const pending = await requireImageFiles().holds.afterImps();

        if (pending) {
          await trySweepImages('startup');
        }

        await images.runFileCheck();
      },
      loops: [{ name: 'files', everyMs: 60_000, run: images.runFileCheck }],
      listWarnings: images.listWarnings,
    },
    retryImagePublicationCleanup: async () => {
      const released = await requireImageFiles().holds.retryUnpublished();

      if (released) {
        await trySweepImages('publication cleanup retry');
      }
    },
    writeImageArtifact,
    images,
    diskUsage,
    createCapture: createImpdCapture(deps, core, onCheckpointPublished),
  };
}
