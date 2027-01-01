import { getErrorMessage } from '@impz/shared';
import type { LiveGuard } from '../../api/types';
import { buildImageConflict } from './build-image-conflict';
import { FALLBACK_DEFAULT_IMAGE } from './constants';
import { createImageFileCheck } from './create-image-file-check';
import { createImageHolds } from './create-image-holds';
import { createImageEviction } from './eviction/create-image-eviction';
import { ImageError } from './image-error';
import { requireClientName } from './require-client-name';
import { requireNewName } from './require-new-name';
import type { ImageRecord, ImageStore, Images, ImagesDeps } from './types';
import { updateImageAlias } from './update-image-alias';
import { updateImagePin } from './update-image-pin';

export function createImages(deps: Readonly<ImagesDeps>): Images {
  const clock = deps.clock;
  const store = deps.store;
  const eviction = createImageEviction(deps);

  const runEviction = async (): Promise<void> => {
    try {
      await eviction.runEviction();
    } catch (error) {
      deps.log.error('image eviction: {error}', { error: getErrorMessage(error) });
    }
  };

  const readImageNamed = async (name: string): Promise<ImageRecord | undefined> => {
    const image = await store.readImageByName(name);

    return image ?? store.readImageByAlias(name);
  };

  const readDefaultImage = async (): Promise<ImageRecord | undefined> => {
    for (const name of [deps.config.defaultImage, FALLBACK_DEFAULT_IMAGE]) {
      const image = await readImageNamed(name);

      if (image !== undefined) {
        return image;
      }
    }

    return undefined;
  };

  // records the target's use and reads it in one transaction, so an eviction either sees the use and
  // keeps the image, or removed it first and the read finds nothing
  const updateAliasedImageUse = (alias: string): Promise<ImageRecord | undefined> =>
    store.transact(async (writes) => {
      const image = await writes.readImageByAlias(alias);

      if (image !== undefined) {
        await writes.updateImageUse('id', [image.id], clock.now());
      }

      return image;
    });

  const resolveImageName = async (name: string): Promise<ImageRecord | undefined> => {
    // The use goes in before the read, so an eviction either sees it and keeps the image, or
    // removed the image first and the read finds nothing.
    await store.updateImageUse('name', [name], clock.now());

    const image = await store.readImageByName(name);

    return image ?? updateAliasedImageUse(name);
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

    throw buildImageMiss('image', name ?? deps.config.defaultImage);
  };

  // The name goes and the artifact stays while an imp, a pin or another name holds it.
  const removeUnusedName = (image: ImageRecord, guard: LiveGuard | undefined): Promise<void> =>
    store.transact(async (writes) => {
      await guard?.(writes.queries);

      // an imp or an alias that appears after the first check fails the check again
      const current = await writes.readImageByName(image.name);

      if (current?.id !== image.id) {
        throw buildImageConflict(
          image.name,
          `image ${image.name} changed during the remove; check it, then retry`,
        );
      }

      await requireUnusedImage(writes, current);

      await writes.removeImageName(image.id, image.name);
    });

  return {
    listImages: store.listImages,
    readImage: store.readImageByName,
    requireNewName: (name, source) => requireNewName(store, name, source),
    removeImage: async (name, guard) => {
      const image = await store.readImageByName(name);

      if (image === undefined) {
        throw buildImageMiss('image', name);
      }

      await requireUnusedImage(store, image);
      await removeUnusedName(image, guard);
    },
    updateImagePin: async (name, pin, refPrefix, guard) => {
      const image = await updateImagePin(
        store,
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

      const held = refPrefix === null ? undefined : await store.readImageByName(name);

      if (refPrefix !== null && held !== undefined) {
        throw new ImageError('FORBIDDEN', {
          message: `image ${name} has a ref that does not start with ${refPrefix}`,
        });
      }

      throw buildImageMiss('image', name);
    },
    resolveImage: (name) => resolveImageWith(name, resolveImageName),
    resolveCallerImage: (name) => resolveImageWith(name, readImageNamed),
    updateImageAlias: async (alias, imageName, create, guard) => {
      const image = await updateImageAlias(store, requireClientName(alias), imageName, {
        ...(create !== undefined && { create }),
        ...(guard !== undefined && { guard }),
      });

      if (image !== undefined) {
        return image;
      }

      const target = await store.readImageByName(imageName);

      if (target === undefined) {
        throw buildImageMiss('image', imageName);
      }

      throw buildImageConflict(alias, `alias ${alias} is the name of an image; pick another alias`);
    },
    removeImageAlias: async (alias, guard) => {
      const isRemoved = await store.transact(async (writes) => {
        await guard?.(writes.queries);

        return writes.removeImageAlias(alias);
      });

      if (!isRemoved) {
        throw buildImageMiss('image alias', alias);
      }
    },
    listImageAliases: store.listImageAliases,
    findDefaultImage: readDefaultImage,
    runImageEviction: runEviction,
    ...createImageFileCheck(deps),
    openImageHolds: (holdsDeps) => createImageHolds(holdsDeps, deps),
  };
}

function buildImageMiss(kind: 'image' | 'image alias', name: string): ImageError {
  return new ImageError('NOT_FOUND', {
    message: `${kind} ${name} not found`,
    data: { kind, name },
  });
}

async function requireUnusedImage(
  store: Pick<ImageStore, 'countImpsUsingImage' | 'listImageAliases'>,
  image: Readonly<ImageRecord>,
): Promise<void> {
  const users = await store.countImpsUsingImage(image.name);
  const found = await store.listImageAliases([image.name]);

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
    throw buildImageConflict(image.name, `image ${image.name} is ${reasons.join(' and ')}`);
  }
}
