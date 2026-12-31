import { dirname } from 'node:path';
import type { GuestArch } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { toSettledResult, toTagged } from '@zgeoff/std';
import type { FetchFiles, HostPart, SavedHostPart } from '../../core/definition/host-part';
import type { Left } from '../../core/definition/types';
import type { Files, Holder } from '../../core/files/types';
import { isRefused } from '../../core/tables/refused';
import type { FilesID, Trx } from '../../core/tables/types';
import { requireGuestArch } from '../../platform/arch/require-guest-arch';
import {
  listImages,
  readImageArtifactByDigest,
  readImageByDigest,
  updateImageUse,
} from '../../platform/db/create-image';
import type { ImpDatabase, ImpQueries } from '../../platform/db/open-database';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import { writeImageName } from '../../platform/db/write-image-name';
import { buildConflictError } from '../../platform/errors/build-not-found-error';
import { ImpdError } from '../../platform/errors/impd-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { BUILDER_IMAGE } from './constants';
import { resolveSavedImageName } from './resolve-saved-image-name';
import { SavedImagesSchema } from './saved-images-schema';
import { listNamelessImages } from './storage/list-nameless-images';
import type { ImageHolds, SavedImage } from './types';

interface ImagesHostPartDeps {
  readonly db: ImpDatabase;
  readonly readQueries: (trx: Trx) => ImpQueries;
  readonly files: Pick<Files, 'createFiles'>;
  readonly images: Pick<ImageHolds<Holder>, 'newHold' | 'publishImage'>;
  readonly guestArch: GuestArch;
}

export interface SavedImages extends SavedHostPart {
  readonly images: readonly SavedImage[];

  // Brings back one image for one imp, under the name that the imp knows. An image that is here with
  // a name gets no other.
  readonly restoreImage: (
    image: Pick<SavedImage, 'filesID' | 'name'>,
    fetch: FetchFiles,
  ) => Promise<readonly Left[]>;
}

// Every image and template with a name, and each image without one that an imp was made from
export function createImagesHostPart(deps: Readonly<ImagesHostPartDeps>): HostPart<SavedImages> {
  // The use goes in with the name, so no eviction takes the image that the restore found.
  const tryNameImage = (image: SavedImage, givesName: boolean) =>
    withImpTransaction(deps.db, async (trx, atMs) => {
      const existing = await readImageArtifactByDigest(trx, [image.digest]);

      if (existing === undefined) {
        const free = await resolveSavedImageName(trx, image);

        return { isHere: false, name: free.name } as const;
      }

      await updateImageUse(trx, 'id', [existing.id], atMs);

      // an imp can't be made from an image without a name
      if (!givesName && (await readImageByDigest(trx, [image.digest])) !== undefined) {
        return { isHere: true, name: image.name } as const;
      }

      const named = await resolveSavedImageName(trx, image);

      if (!named.isHere) {
        await writeImageName(trx, existing.id, named.name, { ref: image.ref, atMs });
      }

      return { isHere: true, name: named.name } as const;
    });

  const createImage = async (image: SavedImage, name: string, fetch: FetchFiles) => {
    const isTemplate = image.source === 'imp';

    const created = await deps.files.createFiles(
      {
        kind: isTemplate ? 'template' : 'image',
        hold: deps.images.newHold,
        roomBytes: image.sizeBytes,
      },
      (stage) => fetch(toTagged<FilesID>(image.filesID), dirname(stage.disk)),
    );

    if (isRefused(created)) {
      throw new ImpdError(created.code, { message: created.message });
    }

    await deps.images.publishImage(created.id, {
      name,
      ref: image.ref,
      digest: image.digest,
      arch: image.arch,
      isBuilder: name === BUILDER_IMAGE,
      ...(isTemplate && { sourceImpID: image.sourceImp }),
      check: (_db, current) =>
        current === undefined
          ? Promise.resolve()
          : Promise.reject(
              buildConflictError('image', name, `image ${name} was made during the restore`),
            ),
    });
  };

  const restoreImage = async (
    image: SavedImage,
    givesName: boolean,
    fetch: FetchFiles,
  ): Promise<string> => {
    requireGuestArch(`image ${image.name}`, image.arch, deps.guestArch);

    const found = await tryNameImage(image, givesName);

    if (!found.isHere) {
      await createImage(image, found.name, fetch);
    }

    return found.name;
  };

  // An imp's disk is whole without its image, so a failure is reported and stops nothing.
  const restoreImages = async (
    images: readonly SavedImage[],
    givesName: boolean,
    fetch: FetchFiles,
  ) => {
    const restored: string[] = [];
    const left: Left[] = [];

    for (const image of images) {
      const made = await toSettledResult(restoreImage(image, givesName, fetch));

      if (made.status === 'fulfilled') {
        restored.push(made.value);
        continue;
      }

      const reason = getErrorMessage(made.reason);

      left.push({ what: image.name, why: reason });

      getImpdLogger('image').warning('image {image} not restored: {reason}', {
        image: image.name,
        reason,
      });
    }

    return { restored, left };
  };

  return {
    name: 'images',
    isSensitive: false,
    read: async (trx) => {
      const db = deps.readQueries(trx);

      const named = await listImages(db);
      const nameless = await listNamelessImages(db);

      const images = [
        ...named,
        ...nameless.map((image) => Object.assign(image, { name: image.id })),
      ];

      return {
        value: images.map((image) => ({
          filesID: image.id,
          name: image.name,
          ref: image.ref,
          digest: image.digest,
          source: image.source,
          sourceImp: image.sourceImpID,
          arch: image.arch,
          sizeBytes: image.sizeBytes,
        })),
        files: [...new Set(images.map((image) => toTagged<FilesID>(image.id)))],
      };
    },
    parse: (value) => {
      const parsed = SavedImagesSchema.safeParse(value);

      if (!parsed.success) {
        return null;
      }

      const images = parsed.data;

      return {
        images,
        restore: (fetch) => restoreImages(images, true, fetch),
        restoreImage: async (wanted, fetch) => {
          const report = await restoreImages(
            images.filter(
              (image) => image.filesID === wanted.filesID && image.name === wanted.name,
            ),
            false,
            fetch,
          );

          return report.left;
        },
      };
    },
  };
}
