import { getErrorMessage } from '@impz/shared';
import type { LiveGuard } from '../../api/types';
import { buildRefused, isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import { buildImageConflict } from './build-image-conflict';
import { checkClientName } from './check-client-name';
import { checkNewName } from './check-new-name';
import { FALLBACK_DEFAULT_IMAGE } from './constants';
import { createImageFileCheck } from './create-image-file-check';
import { createImageEviction } from './eviction/create-image-eviction';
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
  ): Promise<ImageRecord | Refused> => {
    const names = name === undefined ? [deps.config.defaultImage, FALLBACK_DEFAULT_IMAGE] : [name];

    for (const candidate of names) {
      const image = await readCandidate(candidate);

      if (image !== undefined) {
        return image;
      }
    }

    return buildImageMiss('image', name ?? deps.config.defaultImage);
  };

  // The name goes and the artifact stays while an imp, a pin or another name holds it.
  const removeUnusedName = (
    image: ImageRecord,
    guard: LiveGuard | undefined,
  ): Promise<Refused | null> =>
    store.transact(async (writes) => {
      const live = await guard?.(writes.queries);

      if (isRefused(live)) {
        return live;
      }

      // an imp or an alias that appears after the first check fails the check again
      const current = await writes.readImageByName(image.name);

      if (current?.id !== image.id) {
        return buildImageConflict(
          image.name,
          `image ${image.name} changed during the remove; check it, then retry`,
        );
      }

      const inUse = await checkUnusedImage(writes, current);

      if (inUse === null) {
        await writes.removeImageName(image.id, image.name);
      }

      return inUse;
    });

  return {
    listImages: store.listImages,
    readImage: store.readImageByName,
    checkNewName: (name, source) => checkNewName(store, name, source),
    removeImage: async (name, guard) => {
      const image = await store.readImageByName(name);

      if (image === undefined) {
        return buildImageMiss('image', name);
      }

      const inUse = await checkUnusedImage(store, image);

      return inUse ?? removeUnusedName(image, guard);
    },
    updateImagePin: async (name, pin, refPrefix, guard) => {
      const image = await updateImagePin(
        store,
        name,
        {
          ...pin,
          ...(guard !== undefined && { caller: { guard, checkPin: deps.checkPin } }),
        },
        refPrefix,
      );

      if (image !== undefined) {
        return image;
      }

      const held = refPrefix === null ? undefined : await store.readImageByName(name);

      if (refPrefix !== null && held !== undefined) {
        return buildRefused(
          'FORBIDDEN',
          `image ${name} has a ref that does not start with ${refPrefix}`,
        );
      }

      return buildImageMiss('image', name);
    },
    resolveImage: (name) => resolveImageWith(name, resolveImageName),
    resolveCallerImage: (name) => resolveImageWith(name, readImageNamed),
    updateImageAlias: async (alias, imageName, create, guard) => {
      const reserved = checkClientName(alias);

      if (reserved !== null) {
        return reserved;
      }

      const image = await updateImageAlias(store, alias, imageName, {
        ...(create !== undefined && { create }),
        ...(guard !== undefined && { guard }),
      });

      if (image !== undefined) {
        return image;
      }

      const target = await store.readImageByName(imageName);

      return target === undefined
        ? buildImageMiss('image', imageName)
        : buildImageConflict(alias, `alias ${alias} is the name of an image; pick another alias`);
    },
    removeImageAlias: (alias, guard) =>
      store.transact(async (writes) => {
        const live = await guard?.(writes.queries);

        if (isRefused(live)) {
          return live;
        }

        const isRemoved = await writes.removeImageAlias(alias);

        return isRemoved ? null : buildImageMiss('image alias', alias);
      }),
    listImageAliases: store.listImageAliases,
    findDefaultImage: readDefaultImage,
    runImageEviction: runEviction,
    ...createImageFileCheck(deps),
  };
}

function buildImageMiss(kind: 'image' | 'image alias', name: string): Refused {
  return buildRefused('NOT_FOUND', `${kind} ${name} not found`, { kind, name });
}

async function checkUnusedImage(
  store: Pick<ImageStore, 'countImpsUsingImage' | 'listImageAliases'>,
  image: Readonly<ImageRecord>,
): Promise<Refused | null> {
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

  return reasons.length === 0
    ? null
    : buildImageConflict(image.name, `image ${image.name} is ${reasons.join(' and ')}`);
}
