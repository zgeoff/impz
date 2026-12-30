import type { GuestArch } from '@impz/api';
import { buildDigestTag } from '../../vm/storage/build-digest-tag';
import type { ManifestImage, ManifestImp } from './backup-manifest';

export interface RestoredImage {
  readonly name: string;
  readonly arch: GuestArch;

  // false for an image that isn't on this host; the imp's disk is whole without it
  readonly isHere: boolean;
}

interface RestoredImageFacts {
  readonly images: readonly ManifestImage[];

  // the name each image has on this host, by its digest
  readonly names: ReadonlyMap<string, string>;
  readonly hostArch: GuestArch;
}

export function pickRestoredImage(
  imp: Pick<ManifestImp, 'absentImageName' | 'imageDigest'>,
  facts: RestoredImageFacts,
): RestoredImage {
  const saved =
    imp.absentImageName === undefined
      ? facts.images.find((image) => image.digest === imp.imageDigest)
      : undefined;

  const here = saved === undefined ? undefined : facts.names.get(saved.digest);

  return {
    // an image that the backup doesn't hold has no name to read
    name:
      here ??
      saved?.name ??
      (imp.absentImageName === undefined || imp.absentImageName === ''
        ? `image-${buildDigestTag(imp.imageDigest)}`
        : imp.absentImageName),
    arch: saved?.arch ?? facts.hostArch,
    isHere: here !== undefined,
  };
}
