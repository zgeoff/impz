import type { GuestArch } from '@impz/api';
import type { RestorableImage, RestorableImp } from './types';

export interface RestoredImage {
  readonly name: string;
  readonly arch: GuestArch;

  // null for an image that isn't on this host; the imp's disk is whole without it
  readonly digest: string | null;
}

interface RestoredImageFacts {
  readonly images: readonly RestorableImage[];

  // the name each image has on this host, by its digest
  readonly names: ReadonlyMap<string, string>;
  readonly hostArch: GuestArch;
}

export function pickRestoredImage(
  imp: Pick<RestorableImp, 'copy' | 'image'>,
  facts: RestoredImageFacts,
): RestoredImage {
  const digest = imp.image.kind === 'saved' ? imp.image.digest : null;
  const saved = facts.images.find((image) => image.digest === digest);
  const here = digest === null ? undefined : facts.names.get(digest);

  return {
    name: here ?? imp.copy.definition.imageName,
    arch: saved?.arch ?? facts.hostArch,
    digest: here === undefined ? null : digest,
  };
}
