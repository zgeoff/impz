import type { Clock } from '@zgeoff/std';
import { systemClock } from '@zgeoff/std';
import type { Config } from '../config';
import type { DiskBudget } from '../core/files/disk-budget';
import type { ImpDatabase } from '../platform/db/open-database';
import type { StreamedRunner } from '../platform/process/command-runner';
import { requireImageAdd } from '../services/access/principal/require-image-add';
import { requireImagePin } from '../services/access/principal/require-image-pin';
import { createImageAdds } from '../services/images/adds/create-image-adds';
import type { ImageAdds } from '../services/images/adds/create-image-adds';
import { createImages } from '../services/images/create-images';
import { createImageWriter } from '../services/images/rootfs/create-image-writer';
import type { ImageWriter, ImageWriterDeps } from '../services/images/rootfs/create-image-writer';
import type { Builders, Images } from '../services/images/types';
import type { StorageBackend } from '../vm/storage/storage-backend';
import { buildImpdLog } from './build-impd-log';

export type { ImageHolds } from '../services/images/types';

export type ImageService = Images & ImageAdds & Pick<ImageWriter, 'writeGuestImage'>;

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
  const clock = deps.clock ?? systemClock;
  const log = buildImpdLog('image');
  const images = createImages({ ...deps, clock, log, requirePin: requireImagePin });

  const writer = createImageWriter({
    ...deps,
    clock,
  });

  const adds = createImageAdds(
    {
      ...deps,
      clock,
      log,
      requireNewName: images.requireNewName,
      probeImageFiles: images.probeImageFiles,
      requireAdd: requireImageAdd,
    },
    writer,
  );

  return {
    ...images,
    ...adds,
    addImage: async (...args) => {
      try {
        return await adds.addImage(...args);
      } finally {
        await images.runImageEviction();
      }
    },
    writeGuestImage: writer.writeGuestImage,
  };
}
