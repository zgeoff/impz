import type { Config } from '../config';
import type { createSavedFiles } from '../core/files/create-saved-files';
import type { DiskBudget } from '../core/files/disk-budget';
import { isRefused } from '../core/tables/refused';
import { startRealTimer } from '../platform/process/start-real-timer';
import { writeToDiskAsync } from '../platform/process/write-to-disk-async';
import { readLiveCredential } from '../services/access/auth/read-live-credential';
import { createImageHolds } from '../services/images/create-image-holds';
import { createImagePublishing } from '../services/images/create-image-publishing';
import { createImagesPart } from '../services/images/create-images-part';
import { createTarStarter } from '../services/images/rootfs/create-tar-starter';
import { countTreeBytes } from '../vm/storage/count-tree-bytes';
import { buildImageHoldDeps } from './build-image-hold-deps';
import { buildImpdLog } from './build-impd-log';
import { createImageCalls } from './create-image-calls';
import { createImageService } from './create-image-service';
import type { ImpdDeps } from './impd-deps';
import { makeImageTreeWriter } from './make-image-tree-writer';
import type { ImpdImages, ImpdTables, Part } from './types';
import { wireImageBuilders } from './wire-image-builders';

export type ImageCalls = Omit<Parameters<typeof createImagesPart>[0], 'readLive'>;

type BuilderRuntime = Parameters<typeof wireImageBuilders>[2];

interface ImageSources extends Required<
  Pick<BuilderRuntime, 'governed' | 'stopping' | 'testRegistry'>
> {
  readonly tables: Pick<ImpdTables, 'openClaims' | 'transact' | 'writeImageMetadata'>;
  readonly saved: Pick<ReturnType<typeof createSavedFiles>, 'files' | 'openHolds'>;
  readonly diskBudget: DiskBudget;
  readonly audit: Parameters<typeof createImageCalls>[1]['audit'];
}

interface ImageParts extends ImpdImages {
  readonly imagesPart: ReturnType<typeof createImagesPart> &
    Pick<Part, 'afterImps' | 'loops' | 'listWarnings'>;
}

// The images of this host, whose files are saved files that the images service holds
export function createImageParts(
  config: Config,
  deps: Readonly<ImpdDeps>,
  sources: Readonly<ImageSources>,
): ImageParts {
  const files = sources.saved.files;
  const tables = sources.tables;
  const log = buildImpdLog('image');

  const holds = createImageHolds(
    buildImageHoldDeps(deps.db, {
      openHolds: sources.saved.openHolds,
      dropFiles: async (joined, hold, id) => {
        await tables.transact((trx) => files.dropFiles(trx, hold, id), joined);
      },
      writeMetadata: async (joined, row) => {
        await tables.transact((trx) => tables.writeImageMetadata(trx, row), joined);
      },
    }),
    { config, log },
  );

  const publishing = createImagePublishing({
    files,
    holds,
    writeTree: makeImageTreeWriter(config, deps),
    writeToDisk: writeToDiskAsync,
    log,
  });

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
    readRetention: () => publishing.sweepFiles,
    writeArtifact: publishing.writeArtifact,
    createBuilders: (bootable) =>
      wireImageBuilders(config, deps, {
        governed: sources.governed,
        images: bootable,
        testRegistry: sources.testRegistry,
        stopping: sources.stopping,
        openClaims: tables.openClaims,
      }),
    runCommand: deps.runCommand,
    runStreamed: deps.runStreamed,
    startTar: createTarStarter(deps.spawn),
    countTreeBytes,
    startTimer: startRealTimer,
    clock: { now: deps.clock.now },
    ...deps.images,
  });

  return {
    images,
    imagesPart: {
      ...createImagesPart({
        ...createImageCalls(deps, { images, audit: sources.audit }),
        readLive: (principal, queries = deps.db) =>
          readLiveCredential(queries, principal, deps.clock.now()),
      }),
      afterImps: async () => {
        await publishing.dropLeftFiles();
        await images.runFileCheck();
      },
      loops: [{ name: 'files', everyMs: 60_000, run: images.runFileCheck }],
      listWarnings: images.listWarnings,
    },
    imagePublishing: { newHold: holds.newHold, publishImage: holds.publishImage },
    templateImages: {
      newHold: holds.newHold,
      publishImage: async (id, image) => {
        const published = await publishing.publishImage(id, image);

        if (!isRefused(published)) {
          await images.runImageEviction();
        }

        return published;
      },
      dropFiles: publishing.dropFiles,
    },
    writeImageArtifact: publishing.writeArtifact,
    imageLoops: [
      {
        name: 'image-publication-cleanup',
        everyMs: 60_000,
        run: publishing.retryUnpublished,
      },

      // a guest that writes to its disk calls nothing in impd, so only a timer sees that growth
      ...(config.imageEviction === null
        ? []
        : [{ name: 'image-eviction', everyMs: 60_000, run: images.runImageEviction }]),
    ],
  };
}
