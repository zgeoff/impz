import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { getErrorMessage } from '@impz/shared';
import { toSettledResult } from '@zgeoff/std';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { ManifestImage, ManifestImp } from './backup-manifest';
import type { FailedImp } from './pick-restore-work';
import type { Restic, ResticSnapshot } from './restic';

export interface RestoredImagesDeps {
  readonly restic: Pick<Restic, 'restore'>;
  readonly withRoom: <T>(bytes: number, work: () => Promise<T>) => Promise<T>;

  // the name of the image here that has the digest, which nothing evicts for now
  readonly readName: (digest: string) => Promise<string | undefined>;

  // refuses an image whose name is taken here, before its download
  readonly requireFreeName: (image: ManifestImage) => Promise<unknown>;

  // makes an image of the files in the directory, and returns the name it got
  readonly createImage: (image: ManifestImage, directory: string) => Promise<string>;
}

interface RestoredImages {
  // the name each image has on this host, by its digest
  readonly names: ReadonlyMap<string, string>;
  readonly failed: readonly FailedImp[];
}

interface CreateRestoredImagesOptions {
  readonly point: ResticSnapshot;
  readonly base: string;
  readonly images: readonly ManifestImage[];
  readonly imps: readonly ManifestImp[];

  // true for a restore of every imp, so that a repeat brings an image that failed before
  readonly isEveryImage: boolean;
  readonly workDir: string;
}

// Brings each image back that it can. An imp's disk is whole without its image, so a failure is
// reported and stops nothing.
export async function createRestoredImages(
  deps: RestoredImagesDeps,
  options: CreateRestoredImagesOptions,
): Promise<RestoredImages> {
  const names = new Map<string, string>();

  const used = new Set(
    options.imps.filter((imp) => imp.absentImageName === undefined).map((imp) => imp.imageDigest),
  );

  const failed: FailedImp[] = [...used]
    .filter((digest) => !options.images.some((image) => image.digest === digest))
    .map((digest) => ({ imp: digest, reason: `the backup holds no image ${digest}` }));

  const images = options.images.filter((image) => options.isEveryImage || used.has(image.digest));

  for (const image of images) {
    const made = await toSettledResult(createRestoredImage(deps, options, image));

    if (made.status === 'fulfilled') {
      names.set(image.digest, made.value);
      continue;
    }

    const reason = getErrorMessage(made.reason);

    failed.push({ imp: image.name, reason: `image ${image.name}: ${reason}` });

    getImpdLogger('backup').warning('image {image} not restored: {reason}', {
      image: image.name,
      reason,
    });
  }

  return { names, failed };
}

async function createRestoredImage(
  deps: RestoredImagesDeps,
  options: CreateRestoredImagesOptions,
  image: ManifestImage,
): Promise<string> {
  const existing = await deps.readName(image.digest);

  if (existing !== undefined) {
    return existing;
  }

  await deps.requireFreeName(image);

  const directory = join(options.workDir, image.dir);

  return deps.withRoom(2 * image.sizeBytes, async () => {
    try {
      await deps.restic.restore(options.point.id, join(options.base, image.dir), directory, []);

      return await deps.createImage(image, directory);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
}
