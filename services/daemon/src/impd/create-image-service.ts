import type { Clock } from '@zgeoff/std';
import { systemClock } from '@zgeoff/std';
import type { Config } from '../config';
import type { DiskBudget } from '../core/files/disk-budget';
import type { ImpDatabase } from '../platform/db/open-database';
import type { StreamedRunner } from '../platform/process/command-runner';
import { checkImageAdd } from '../services/access/principal/check-image-add';
import { checkImagePin } from '../services/access/principal/check-image-pin';
import { createImageAdds } from '../services/images/adds/create-image-adds';
import type { ImageAdds } from '../services/images/adds/create-image-adds';
import { createImages } from '../services/images/create-images';
import { createImageWriter } from '../services/images/rootfs/create-image-writer';
import type { ImageWriter, ImageWriterDeps } from '../services/images/rootfs/create-image-writer';
import type { Builders, ImageHolds, Images } from '../services/images/types';
import { buildImageTarsDir } from '../vm/storage/build-imp-paths';
import type { StorageBackend } from '../vm/storage/storage-backend';
import { buildImageHoldDeps } from './build-image-hold-deps';
import type { SavedImageFiles } from './build-image-hold-deps';
import { buildImageStorage } from './build-image-storage';
import { buildImpdLog } from './build-impd-log';
import { makeImageCall } from './make-image-call';
import { requireAnswer } from './require-answer';

export type { ImageHolds } from '../services/images/types';

// Each call that refuses throws impd's own error, which the older code of impd reads.
export interface ImageService
  extends Omit<Images, 'openImageHolds'>, ImageAdds, Pick<ImageWriter, 'writeGuestImage'> {
  readonly openImageHolds: <Holder extends string>(
    saved: Readonly<SavedImageFiles<Holder>>,
  ) => ImageHolds<Holder>;
}

export interface ImageServiceDeps {
  readonly config: Pick<
    Config,
    'build' | 'dataDir' | 'defaultImage' | 'guestArch' | 'imageEviction' | 'storageBackend'
  >;
  readonly db: ImpDatabase;
  readonly storage: Pick<StorageBackend, 'readUsage' | 'readPartState'>;
  readonly readRetention: () => () => Promise<void>;
  readonly writeArtifact: ImageWriterDeps['writeArtifact'];

  readonly diskBudget: Pick<DiskBudget, 'withGrowingRoom'>;

  readonly readBuilders: () => Builders | null;

  readonly builderImagePullMs?: number | undefined;

  readonly startPullLimit?: (pullMs: number) => AbortSignal;

  readonly seedRef?: string | null;

  readonly clock?: Pick<Clock, 'now'>;

  readonly runStreamed: StreamedRunner;

  readonly runCommand: ImageWriterDeps['runCommand'];

  readonly startTar: ImageWriterDeps['startTar'];

  readonly countTreeBytes: ImageWriterDeps['countTreeBytes'];

  readonly startTimer: ImageWriterDeps['startTimer'];
}

export function createImageService(deps: ImageServiceDeps): ImageService {
  const shared = {
    ...deps,
    store: buildImageStorage(deps.db),
    clock: deps.clock ?? systemClock,
    log: buildImpdLog('image'),
  };

  const images = createImages({
    ...shared,
    requirePin: (live, image) => requireAnswer(checkImagePin(live, image)).refPrefix,
  });

  const writer = createImageWriter({
    ...shared,
    tarsDir: buildImageTarsDir(deps.config.dataDir),
  });

  const adds = createImageAdds(
    {
      ...shared,
      requireNewName: images.requireNewName,
      probeImageFiles: images.probeImageFiles,
      requireAdd: (live, image) => {
        requireAnswer(checkImageAdd(live, image));
      },
    },
    writer,
  );

  return {
    ...images,
    requireNewName: makeImageCall(images.requireNewName),
    removeImage: makeImageCall(images.removeImage),
    resolveImage: makeImageCall(images.resolveImage),
    resolveCallerImage: makeImageCall(images.resolveCallerImage),
    updateImageAlias: makeImageCall(images.updateImageAlias),
    removeImageAlias: makeImageCall(images.removeImageAlias),
    updateImagePin: makeImageCall(images.updateImagePin),
    requireImageFiles: makeImageCall(images.requireImageFiles),
    openImageHolds: (saved) => {
      const holds = images.openImageHolds(buildImageHoldDeps(deps.db, saved));

      return { ...holds, publishImage: makeImageCall(holds.publishImage) };
    },
    addImage: makeImageCall(async (...args) => {
      try {
        return await adds.addImage(...args);
      } finally {
        await images.runImageEviction();
      }
    }),
    addDefaultImage: makeImageCall(adds.addDefaultImage),
    ensureBuilderImage: makeImageCall(adds.ensureBuilderImage),
    writeGuestImage: makeImageCall(writer.writeGuestImage),
  };
}
