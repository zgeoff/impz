import type { Clock } from '@zgeoff/std';
import { systemClock } from '@zgeoff/std';
import type { Config } from '../config';
import { withRefusalAnswer } from '../core/errors/with-refusal-answer';
import type { DiskBudget } from '../core/files/disk-budget';
import type { ImpDatabase } from '../platform/db/open-database';
import type { StreamedRunner } from '../platform/process/command-runner';
import { checkImageAdd } from '../services/access/principal/check-image-add';
import { checkImagePin } from '../services/access/principal/check-image-pin';
import { createImageAdds } from '../services/images/adds/create-image-adds';
import type { ImageAdds } from '../services/images/adds/create-image-adds';
import { makeEnsureBuilderImage } from '../services/images/adds/make-ensure-builder-image';
import type { EnsureBuilderImage } from '../services/images/adds/make-ensure-builder-image';
import { createImages } from '../services/images/create-images';
import { createImageWriter } from '../services/images/rootfs/create-image-writer';
import type { ImageWriter, ImageWriterDeps } from '../services/images/rootfs/create-image-writer';
import type { Builders, Images } from '../services/images/types';
import { buildImageTarsDir } from '../vm/storage/build-imp-paths';
import type { StorageBackend } from '../vm/storage/storage-backend';
import { buildFilesMissingError } from './build-files-missing-error';
import { buildImageStorage } from './build-image-storage';
import { buildImpdLog } from './build-impd-log';

export interface ImageService
  extends Images, ImageAdds, Pick<ImageWriter, 'writeGuestImage'>, Builders {
  readonly ensureBuilderImage: EnsureBuilderImage;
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

  // a builder boots from an image, so the builders are made from the images
  readonly createBuilders: (
    images: Pick<Images, 'resolveImage'> & Pick<ImageService, 'ensureBuilderImage'>,
  ) => Builders;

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

  const images = createImages({ ...shared, checkPin: checkImagePin, buildFilesMissingError });

  const writer = createImageWriter({
    ...shared,
    tarsDir: buildImageTarsDir(deps.config.dataDir),
  });

  const ensureBuilderImage = makeEnsureBuilderImage({
    ...shared,
    probeImageFiles: images.probeImageFiles,
    createBuilderImage: writer.createBuilderImage,
  });

  const builders = deps.createBuilders({ resolveImage: images.resolveImage, ensureBuilderImage });

  const adds = createImageAdds({
    ...shared,
    checkNewName: images.checkNewName,
    checkAdd: checkImageAdd,
    builders,
    writeGuestImage: writer.writeGuestImage,
  });

  return {
    ...images,
    addImage: async (...args) => {
      try {
        return await withRefusalAnswer(() => adds.addImage(...args));
      } finally {
        await images.runImageEviction();
      }
    },
    addDefaultImage: adds.addDefaultImage,
    ensureBuilderImage,
    writeGuestImage: writer.writeGuestImage,
    withBuilder: builders.withBuilder,
  };
}
