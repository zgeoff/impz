import { NameSchema } from '@impz/api';
import { readImageByName } from '../../platform/db/create-image';
import type { ImpQueries } from '../../platform/db/open-database';
import { probeImageAlias } from '../../platform/db/probe-image-alias';
import { buildConflictError } from '../../platform/errors/build-not-found-error';
import { buildDigestTag } from '../../vm/storage/build-digest-tag';
import type { SavedImage } from './saved-images-schema';

interface SavedImageName {
  readonly name: string;

  // the name is on an image with this digest already
  readonly isHere: boolean;
}

// The name that an image of a backup gets on this host: its own, or its own with the digest's tag
// when other content has it. A repeat finds the name that the first restore gave.
export async function resolveSavedImageName(
  db: ImpQueries,
  image: Pick<SavedImage, 'digest' | 'name'>,
): Promise<SavedImageName> {
  const tag = buildDigestTag(image.digest);

  // an image that had lost its name goes by the ID of its files, which is no name
  const name = NameSchema.safeParse(image.name).success ? image.name : `image-${tag}`;
  const tagged = `${name.slice(0, 22)}-${tag}`;

  for (const candidate of [name, tagged]) {
    const use = await readNameUse(db, candidate, image.digest);

    if (use !== 'other') {
      return { name: candidate, isHere: use === 'same' };
    }
  }

  throw buildConflictError(
    'image',
    tagged,
    `images ${name} and ${tagged} both exist, or an alias holds one of them; remove one to import this image`,
  );
}

async function readNameUse(
  db: ImpQueries,
  name: string,
  digest: string,
): Promise<'free' | 'same' | 'other'> {
  const image = await readImageByName(db, name);

  if (image !== undefined) {
    return image.digest === digest || image.receivedDigest === digest ? 'same' : 'other';
  }

  const isAlias = await probeImageAlias(db, name);

  return isAlias ? 'other' : 'free';
}
