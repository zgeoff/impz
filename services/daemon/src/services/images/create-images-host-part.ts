import { dirname } from 'node:path';
import type { GuestArch } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { toSettledResult, toTagged } from '@zgeoff/std';
import type { FetchFiles, HostPart, SavedHostPart } from '../../core/definition/host-part';
import type { Left } from '../../core/definition/types';
import type { Files, Holder } from '../../core/files/types';
import { isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import type { FilesID, Log, Trx } from '../../core/tables/types';
import { buildImageConflict } from './build-image-conflict';
import { checkHostArch } from './check-host-arch';
import { BUILDER_IMAGE } from './constants';
import { resolveSavedImageName } from './resolve-saved-image-name';
import { SavedImagesSchema } from './saved-images-schema';
import type { ImageHolds, ImageStorage, ImageStore, SavedImage } from './types';

interface ImagesHostPartDeps {
  readonly store: Pick<ImageStorage, 'transact'>;

  // what the open transaction reads
  readonly openStore: (trx: Trx) => Pick<ImageStore, 'listImages' | 'listNamelessImages'>;
  readonly files: Pick<Files, 'createFiles'>;
  readonly images: Pick<ImageHolds<Holder>, 'newHold' | 'publishImage'>;

  // the short tag that tells two images of one name apart
  readonly buildDigestTag: (digest: string) => string;
  readonly guestArch: GuestArch;
  readonly log: Pick<Log, 'warn'>;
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
  const tryNameImage = (
    image: SavedImage,
    givesName: boolean,
  ): Promise<{ readonly isHere: boolean; readonly name: string } | Refused> =>
    deps.store.transact(async (store, atMs) => {
      const existing = await store.readImageArtifactByDigest([image.digest]);

      if (existing === undefined) {
        const free = await resolveSavedImageName(store, image, deps.buildDigestTag);

        return isRefused(free) ? free : { isHere: false, name: free.name };
      }

      await store.updateImageUse('id', [existing.id], atMs);

      // an imp can't be made from an image without a name
      if (!givesName && (await store.readImageByDigest([image.digest])) !== undefined) {
        return { isHere: true, name: image.name };
      }

      const named = await resolveSavedImageName(store, image, deps.buildDigestTag);

      if (isRefused(named)) {
        return named;
      }

      if (!named.isHere) {
        await store.writeImageName(existing.id, named.name, { ref: image.ref, atMs });
      }

      return { isHere: true, name: named.name };
    });

  const createImage = async (
    image: SavedImage,
    name: string,
    fetch: FetchFiles,
  ): Promise<Refused | null> => {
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
      return created;
    }

    const published = await deps.images.publishImage(created.id, {
      name,
      ref: image.ref,
      digest: image.digest,
      arch: image.arch,
      isBuilder: name === BUILDER_IMAGE,
      ...(isTemplate && { sourceImpID: image.sourceImp }),
      check: (_queries, current) => {
        const taken =
          current === undefined
            ? null
            : buildImageConflict(name, `image ${name} was made during the restore`);

        return Promise.resolve(taken);
      },
    });

    return isRefused(published) ? published : null;
  };

  const restoreImage = async (
    image: SavedImage,
    givesName: boolean,
    fetch: FetchFiles,
  ): Promise<string | Refused> => {
    const wrongArch = checkHostArch(`image ${image.name}`, image.arch, deps.guestArch);

    if (wrongArch !== null) {
      return wrongArch;
    }

    const found = await tryNameImage(image, givesName);

    if (isRefused(found)) {
      return found;
    }

    const refused = found.isHere ? null : await createImage(image, found.name, fetch);

    return refused ?? found.name;
  };

  // An imp's disk is whole without its image, so a failure is reported and stops nothing.
  const restoreImages = async (
    images: readonly SavedImage[],
    givesName: boolean,
    fetch: FetchFiles,
  ) => {
    const restored: string[] = [];
    const left: Left[] = [];

    const noteLeft = (image: string, reason: string) => {
      left.push({ what: image, why: reason });
      deps.log.warn('image {image} not restored: {reason}', { image, reason });
    };

    for (const image of images) {
      const made = await toSettledResult(restoreImage(image, givesName, fetch));

      if (made.status === 'rejected') {
        noteLeft(image.name, getErrorMessage(made.reason));
      } else if (isRefused(made.value)) {
        noteLeft(image.name, made.value.message);
      } else {
        restored.push(made.value);
      }
    }

    return { restored, left };
  };

  return {
    name: 'images',
    isSensitive: false,
    read: async (trx) => {
      const store = deps.openStore(trx);

      const named = await store.listImages();
      const nameless = await store.listNamelessImages();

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
