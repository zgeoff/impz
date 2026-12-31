import { getErrorMessage } from '@impz/shared';
import { listImages, readImageByName, updateImageUse } from '../../platform/db/create-image';
import type { ImageRecord } from '../../platform/db/image-record';
import type { ImpQueries } from '../../platform/db/open-database';
import type { LiveGuard } from '../../platform/db/types';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import {
  buildConflictError,
  buildForbiddenError,
  buildNotFoundError,
} from '../../platform/errors/build-not-found-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { FALLBACK_DEFAULT_IMAGE } from './constants';
import { createImageFileCheck } from './create-image-file-check';
import { createImageHolds } from './create-image-holds';
import { createImageEviction } from './eviction/create-image-eviction';
import { requireClientName } from './require-client-name';
import { requireNewName } from './require-new-name';
import { countImpsUsingImage } from './storage/count-imps-using-image';
import { dropUnnamedImagePins } from './storage/drop-unnamed-image-pins';
import { listImageAliases } from './storage/list-image-aliases';
import { readImageByAlias } from './storage/read-image-by-alias';
import { removeImageAlias } from './storage/remove-image-alias';
import { updateAliasedImageUse } from './storage/update-aliased-image-use';
import { updateImageAlias } from './storage/update-image-alias';
import { updateImagePin } from './storage/update-image-pin';
import type { Images, ImagesDeps } from './types';

export function createImages(deps: Readonly<ImagesDeps>): Images {
  const clock = deps.clock;
  const eviction = createImageEviction(deps);

  const runEviction = async (): Promise<void> => {
    try {
      await eviction.runEviction();
    } catch (error) {
      getImpdLogger('image').error('image eviction: {error}', { error: getErrorMessage(error) });
    }
  };

  const readDefaultImage = async (): Promise<ImageRecord | undefined> => {
    for (const name of [deps.config.defaultImage, FALLBACK_DEFAULT_IMAGE]) {
      const image = await readImageByName(deps.db, name);

      if (image !== undefined) {
        return image;
      }

      const aliased = await readImageByAlias(deps.db, name);

      if (aliased !== undefined) {
        return aliased;
      }
    }

    return undefined;
  };

  const resolveImageName = async (name: string): Promise<ImageRecord | undefined> => {
    // The use goes in before the read, so an eviction either sees it and keeps the image, or
    // removed the image first and the read finds nothing.
    await updateImageUse(deps.db, 'name', [name], clock.now());

    const image = await readImageByName(deps.db, name);

    return image ?? updateAliasedImageUse(deps.db, name, clock.now());
  };

  const readImageNamed = async (name: string): Promise<ImageRecord | undefined> => {
    const image = await readImageByName(deps.db, name);

    return image ?? readImageByAlias(deps.db, name);
  };

  const resolveImageWith = async (
    name: string | undefined,
    readCandidate: (candidate: string) => Promise<ImageRecord | undefined>,
  ): Promise<ImageRecord> => {
    const names = name === undefined ? [deps.config.defaultImage, FALLBACK_DEFAULT_IMAGE] : [name];

    for (const candidate of names) {
      const image = await readCandidate(candidate);

      if (image !== undefined) {
        return image;
      }
    }

    throw buildNotFoundError('image', name ?? deps.config.defaultImage);
  };

  // The name goes and the artifact stays while an imp, a pin or another name holds it.
  const removeImageName = (image: ImageRecord, guard: LiveGuard | undefined): Promise<void> =>
    withImpTransaction(deps.db, async (trx) => {
      await guard?.(trx);

      // an imp or an alias that appears after the first check fails the check again
      const current = await readImageByName(trx, image.name);

      if (current?.id !== image.id) {
        throw buildConflictError(
          'image',
          image.name,
          `image ${image.name} changed during the remove; check it, then retry`,
        );
      }

      await requireUnusedImage(trx, current);

      const artifacts = deps.findArtifacts();

      await artifacts.releaseArtifact(
        image.id,
        { tag: { scope: 'images', name: image.name } },
        trx,
      );

      await dropUnnamedImagePins(trx, image.id);
    });

  return {
    listImages: () => listImages(deps.db),
    readImage: (name) => readImageByName(deps.db, name),
    requireNewName: (name, source) => requireNewName(deps.db, name, source),
    removeImage: async (name, guard) => {
      const image = await readImageByName(deps.db, name);

      if (image === undefined) {
        throw buildNotFoundError('image', name);
      }

      await requireUnusedImage(deps.db, image);
      await removeImageName(image, guard);
    },
    updateImagePin: async (name, pin, refPrefix, guard) => {
      const image = await updateImagePin(
        deps.db,
        name,
        {
          ...pin,
          ...(guard !== undefined && { caller: { guard, requirePin: deps.requirePin } }),
        },
        refPrefix,
      );

      if (image !== undefined) {
        return image;
      }

      const held = refPrefix === null ? undefined : await readImageByName(deps.db, name);

      if (refPrefix !== null && held !== undefined) {
        throw buildForbiddenError(`image ${name} has a ref that does not start with ${refPrefix}`);
      }

      throw buildNotFoundError('image', name);
    },
    resolveImage: (name) => resolveImageWith(name, resolveImageName),
    resolveCallerImage: (name) => resolveImageWith(name, readImageNamed),
    updateImageAlias: async (alias, imageName, create, guard) => {
      const image = await updateImageAlias(deps.db, requireClientName(alias), imageName, {
        ...(create !== undefined && { create }),
        ...(guard !== undefined && { guard }),
      });

      if (image !== undefined) {
        return image;
      }

      const target = await readImageByName(deps.db, imageName);

      if (target === undefined) {
        throw buildNotFoundError('image', imageName);
      }

      throw buildConflictError(
        'image',
        alias,
        `alias ${alias} is the name of an image; pick another alias`,
      );
    },
    removeImageAlias: async (alias, guard) => {
      if (!(await removeImageAlias(deps.db, alias, guard))) {
        throw buildNotFoundError('image alias', alias);
      }
    },
    listImageAliases: (names) => listImageAliases(deps.db, names),
    findDefaultImage: readDefaultImage,
    runImageEviction: runEviction,
    ...createImageFileCheck(deps),
    openImageHolds: (holdsDeps) => createImageHolds(holdsDeps, deps),
  };
}

async function requireUnusedImage(db: ImpQueries, image: Readonly<ImageRecord>): Promise<void> {
  const users = await countImpsUsingImage(db, image.name);
  const found = await listImageAliases(db, [image.name]);

  const aliases = found.get(image.name) ?? [];
  const reasons: string[] = [];

  if (users > 0) {
    reasons.push(`used by ${String(users)} imp(s)`);
  }

  if (aliases.length > 0) {
    reasons.push(
      `pointed at by alias ${aliases.join(', ')}; remove ${aliases.length === 1 ? 'it' : 'them'} with image unalias first`,
    );
  }

  if (reasons.length > 0) {
    throw buildConflictError(
      'image',
      image.name,
      `image ${image.name} is ${reasons.join(' and ')}`,
    );
  }
}
