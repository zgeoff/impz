import type { Clock } from '@zgeoff/std';
import { systemClock } from '@zgeoff/std';
import type { ImageRecord } from '../../platform/db/create-image';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { LiveCredential } from '../../platform/db/types';
import type { StreamedRunner } from '../../platform/process/command-runner';
import { requireAllowed } from '../../services/access/principal/require-allowed';
import { requireImagePin } from '../../services/access/principal/require-image-pin';
import { createImageAdds } from '../../services/images/create-image-adds';
import type { ImageAdds } from '../../services/images/create-image-adds';
import { createImages } from '../../services/images/create-images';
import { createImageWriter } from '../../services/images/rootfs/create-image-writer';
import type { ImageWriterDeps } from '../../services/images/rootfs/create-image-writer';
import type { Builders, Images } from '../../services/images/types';
import type { DiskBudget } from '../../vm/storage/disk-budget';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import type { ImpsConfig } from '../imps-config';
import { createImageBuilds } from './build/create-image-builds';
import type { ImageBuilds } from './build/create-image-builds';

export type { ImageHolds } from '../../services/images/types';

export type ImageService = Images & ImageAdds & ImageBuilds;

export interface ImageServiceDeps {
  readonly config: ImpsConfig;
  readonly db: ImpDatabase;
  readonly storage: Pick<StorageBackend, 'readUsage' | 'readPartState'>;
  readonly readRetention: () => () => Promise<void>;
  readonly writeArtifact: ImageWriterDeps['writeArtifact'];

  readonly diskBudget: Pick<DiskBudget, 'withRoom' | 'withGrowingRoom'>;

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
  const images = createImages({ ...deps, clock, requirePin: requireImagePin });

  const writer = createImageWriter({
    ...deps,
    clock,
  });

  const requireNewName = images.requireNewName;
  const probeImageFiles = images.probeImageFiles;
  const builds = createImageBuilds({ ...deps, clock, requireNewName }, writer);

  const adds = createImageAdds(
    { ...deps, clock, requireAdd, requireNewName, probeImageFiles },
    writer,
  );

  const withEviction = async (write: () => Promise<ImageRecord>): Promise<ImageRecord> => {
    try {
      return await write();
    } finally {
      await images.runImageEviction();
    }
  };

  return {
    ...images,
    ...adds,
    ...builds,
    addImage: (...args) => withEviction(() => adds.addImage(...args)),
    runImageBuild: (...args) => withEviction(() => builds.runImageBuild(...args)),
    buildImageFromContext: (...args) => withEviction(() => builds.buildImageFromContext(...args)),
  };
}

function requireAdd(
  live: LiveCredential | undefined,
  image: Readonly<{ name: string; ref: string }>,
): void {
  requireAllowed(live, 'manage', {
    on: 'image',
    name: image.name,
    ref: image.ref,
    sourceImp: null,
    held: false,
  });
}
