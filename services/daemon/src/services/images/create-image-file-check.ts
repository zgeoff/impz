import { listImages } from '../../platform/db/create-image';
import type { ImageRecord } from '../../platform/db/image-record';
import { ImpdError } from '../../platform/errors/impd-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { ImageFileCheck, ImagesDeps } from './types';

export function createImageFileCheck(deps: Pick<ImagesDeps, 'db' | 'storage'>): ImageFileCheck {
  const found: { missing: ReadonlyMap<string, readonly string[]> } = { missing: new Map() };

  const probeImageFiles = async (image: Readonly<ImageRecord>): Promise<boolean> => {
    const state = await deps.storage.readPartState(image.storageKey, 'disk');

    return state !== 'missing';
  };

  return {
    probeImageFiles,
    requireImageFiles: async (image) => {
      const hasFiles = await probeImageFiles(image);

      if (!hasFiles) {
        throw new ImpdError('FILES_MISSING', {
          message: `the files of image ${image.name} are missing from this host; make the image again under this name`,
        });
      }
    },
    runFileCheck: async () => {
      const listed = await listImages(deps.db);

      const probes = await Promise.all(
        listed.map(async (image) => ({ image, hasFiles: await probeImageFiles(image) })),
      );

      const suspects = probes.filter((probe) => !probe.hasFiles).map((probe) => probe.image);

      // An image that is removed loses its name before its files, so a second read tells an image
      // that went during the probes from one whose files are gone.
      const current = suspects.length === 0 ? [] : await listImages(deps.db);
      const missing = collectMissing(suspects, current);

      for (const [id, names] of missing) {
        if (!found.missing.has(id)) {
          getImpdLogger('image').warning('the files of image {name} are missing: {id}', {
            name: names.join(', '),
            id,
          });
        }
      }

      found.missing = missing;
    },
    listWarnings: () => {
      const count = found.missing.size;

      if (count === 0) {
        return [];
      }

      const subject = count === 1 ? '1 image' : `${String(count)} images`;

      return [
        {
          code: 'FILES_MISSING',
          message: `FILES_MISSING: the files of ${subject} are missing; \`impz info\` shows which to make again or remove`,
        },
      ];
    },
  };
}

function collectMissing(
  suspects: readonly ImageRecord[],
  current: readonly ImageRecord[],
): ReadonlyMap<string, readonly string[]> {
  const ids = new Set(suspects.map((image) => image.id));
  const missing = new Map<string, readonly string[]>();

  for (const image of current) {
    if (ids.has(image.id)) {
      missing.set(image.id, [...(missing.get(image.id) ?? []), image.name]);
    }
  }

  return missing;
}
