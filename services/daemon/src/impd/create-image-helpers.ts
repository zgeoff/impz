import type { Principal } from '../platform/caller/types';
import type { ImpDatabase, ImpQueries } from '../platform/db/open-database';
import { ImpdError } from '../platform/errors/impd-error';
import { toCallerError } from '../services/access/to-caller-error';
import { GUEST_BUILD_TAG } from '../services/images/constants';
import { toApiImage } from '../services/images/to-api-image';
import type { Builders } from '../services/images/types';
import type { ImageService } from './create-image-service';
import type { ImageBuildDeps } from './create-parts';
import { toBuildRefusal } from './to-build-refusal';
import { tryBuildWork } from './try-build-work';

export interface ImageHelperDeps {
  readonly db: ImpDatabase;
  readonly images: Pick<
    ImageService,
    'requireNewName' | 'listImageAliases' | 'runImageEviction' | 'writeGuestImage'
  >;

  // null until the helpers of an impd that ended are gone
  readonly readBuilders: () => Builders | null;
  readonly requireHostManager: (by: Principal, queries: ImpQueries) => Promise<void>;
  readonly now: () => number;
}

// What the images service lends a build: a helper to run in, and an image under a name.
export function createImageHelpers(deps: Readonly<ImageHelperDeps>): ImageBuildDeps['images'] {
  const images = deps.images;

  return {
    buildTag: GUEST_BUILD_TAG,
    checkImage: (image) =>
      tryBuildWork(async () => {
        await deps.requireHostManager(image.by, deps.db);
        await images.requireNewName(image.name, 'oci');

        return null;
      }),
    withHelper: async (request, work) => {
      const { by, ...helper } = request;

      try {
        const builders = deps.readBuilders();

        if (builders === null) {
          throw new ImpdError('SERVICE_UNAVAILABLE', { message: 'impd is starting; try again' });
        }

        return await builders.withBuilder(helper, (exec, name) =>
          work({
            name,
            exec,
            writeImage: (image, signal) =>
              tryBuildWork(async () => {
                const written = await images.writeGuestImage(
                  exec,
                  image.name,
                  {
                    ref: image.ref,
                    manifestDigest: null,
                    check: async (queries) => {
                      await deps.requireHostManager(image.by, queries);

                      signal.throwIfAborted();
                    },
                  },
                  signal,
                );

                const aliases = await images.listImageAliases([written.name]);

                return toApiImage(written, aliases.get(written.name) ?? []);
              }),
          }),
        );
      } catch (error) {
        return toBuildRefusal(toCallerError(error, { principal: by, nowMs: deps.now() }));
      } finally {
        await images.runImageEviction();
      }
    },
  };
}
