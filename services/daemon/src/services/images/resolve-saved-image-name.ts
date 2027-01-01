import { NameSchema } from '@impz/api';
import type { Refused } from '../../core/tables/refused';
import { buildImageConflict } from './build-image-conflict';
import type { ImageStore, SavedImage } from './types';

interface SavedImageName {
  readonly name: string;

  // the name is on an image with this digest already
  readonly isHere: boolean;
}

// The name that an image of a backup gets on this host: its own, or its own with the digest's tag
// when other content has it. A repeat finds the name that the first restore gave.
export async function resolveSavedImageName(
  store: Pick<ImageStore, 'probeImageAlias' | 'readImageByName'>,
  image: Pick<SavedImage, 'digest' | 'name'>,
  buildTag: (digest: string) => string,
): Promise<SavedImageName | Refused> {
  const tag = buildTag(image.digest);

  // an image that had lost its name goes by the ID of its files, which is no name
  const name = NameSchema.safeParse(image.name).success ? image.name : `image-${tag}`;
  const tagged = `${name.slice(0, 22)}-${tag}`;

  for (const candidate of [name, tagged]) {
    const use = await readNameUse(store, candidate, image.digest);

    if (use !== 'other') {
      return { name: candidate, isHere: use === 'same' };
    }
  }

  return buildImageConflict(
    tagged,
    `images ${name} and ${tagged} both exist, or an alias holds one of them; remove one to import this image`,
  );
}

async function readNameUse(
  store: Pick<ImageStore, 'probeImageAlias' | 'readImageByName'>,
  name: string,
  digest: string,
): Promise<'free' | 'same' | 'other'> {
  const image = await store.readImageByName(name);

  if (image !== undefined) {
    return image.digest === digest || image.receivedDigest === digest ? 'same' : 'other';
  }

  const isAlias = await store.probeImageAlias(name);

  return isAlias ? 'other' : 'free';
}
