import { dirname, join } from 'node:path';
import type { JsonValue } from '@impz/durable';
import { getErrorMessage } from '@impz/shared';
import { toSettledResult } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import type { Config } from '../config';
import type { createSavedFiles } from '../core/files/create-saved-files';
import type { Files, Holder } from '../core/files/types';
import type { Transactions } from '../core/tables/create-transactions';
import type { Builders } from '../imps/images/builders/create-builders';
import { createImageService } from '../imps/images/image-service';
import type { ImageHolds, ImageService, ImageServiceDeps } from '../imps/images/image-service';
import { createTarStarter } from '../imps/images/rootfs/create-tar-starter';
import { ImpdError } from '../platform/errors/impd-error';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import { startRealTimer } from '../platform/process/start-real-timer';
import { writeToDiskAsync } from '../platform/process/write-to-disk-async';
import type { ArtifactService } from '../vm/storage/artifacts/types';
import { countTreeBytes } from '../vm/storage/count-tree-bytes';
import { createDiskBudget } from '../vm/storage/disk-budget';
import type { DiskBudget } from '../vm/storage/disk-budget';
import { createDiskUsageCache } from '../vm/storage/disk-usage-cache';
import type { DiskUsageCache } from '../vm/storage/disk-usage-cache';
import { createImpdCapture } from './create-impd-capture';
import type { CaptureCore, CheckpointCaptureHooks } from './create-impd-capture';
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
  readonly setBuilders: (builders: Builders) => void;

  // the artifact service and the retention pass are built with the VM runtime
  readonly setArtifacts: (artifacts: ArtifactService, writeTree: WriteImageTree) => void;
  readonly readRetention: () => () => Promise<void>;
  readonly setRetention: (run: () => Promise<void>) => void;
  readonly openImageFiles: (saved: SavedFilesService, transact: Transactions['transact']) => void;
  readonly imagesPart: Pick<Part, 'afterImps' | 'loops' | 'listWarnings'>;
  readonly retryImagePublicationCleanup: () => Promise<void>;
  readonly imagePublishing: ImagePublishing;
  readonly writeImageArtifact: ImageServiceDeps['writeArtifact'];
  readonly images: ImageService;
  readonly diskUsage: DiskUsageCache;
  readonly createCapture: ReturnType<typeof createImpdCapture>;
}

export function createImpdStorage(
  config: Config,
  deps: Readonly<ImpdDeps>,
  core: CaptureCore & Pick<ReturnType<typeof createParts>, 'writeImageMetadata'>,
  hooks: CheckpointCaptureHooks,
): ImpdStorage {
  const storage = deps.storage;
  const zfsCommitDelayMs = config.storageBackend === 'zfs' ? 20_000 : 0;

  const diskBudget = createDiskBudget({
    storage: deps.readDiskSpace === undefined ? storage : { readUsage: deps.readDiskSpace },
    reserveBytes: config.diskReserveBytes,
    releaseDelayMs: zfsCommitDelayMs,
  });

  const buildersHolder: { builders: Builders | null } = { builders: null };

  const artifactsHolder: {
    artifacts?: ArtifactService;
    writeTree?: WriteImageTree;
  } = {};

  const retentionHolder: { run: (() => Promise<void>) | null } = { run: null };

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

  const writeImageArtifact: ImageServiceDeps['writeArtifact'] = async (write) => {
    const opened = requireImageFiles();
    const ociConfig = z.json().parse(write.config ?? {});
    const writeTree = artifactsHolder.writeTree;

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

    try {
      return await opened.holds.publishImage(staged.id, write);
    } catch (error) {
      await trySweepImages(write.name);

      throw error;
    }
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
    findArtifacts: () => {
      invariant(artifactsHolder.artifacts, 'the artifact service is built with the VM runtime');

      return artifactsHolder.artifacts;
    },
    readRetention: () => async () => {
      await sweepImages();
    },
    writeArtifact: writeImageArtifact,
    readBuilders: () => buildersHolder.builders,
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
    now: deps.clock.now,
    startTimer: deps.clock.schedule,
  });

  return {
    publishingKeys: new Set(),
    diskBudget,
    setBuilders: (builders) => {
      buildersHolder.builders = builders;
    },
    readRetention,
    setArtifacts: (artifacts, writeTree) => {
      artifactsHolder.artifacts = artifacts;
      artifactsHolder.writeTree = writeTree;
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
    createCapture: createImpdCapture(deps, core, hooks),
  };
}
