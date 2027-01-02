import { callerContract } from '@impz/api';
import { toRefusalError } from '../api/to-refusal-error';
import type { Principal } from '../api/types';
import { isRefused } from '../core/tables/refused';
import type { Refused } from '../core/tables/refused';
import type { ImpDatabase, ImpQueries } from '../platform/db/open-database';
import { GUEST_BUILD_TAG } from '../services/images/constants';
import { toApiImage } from '../services/images/to-api-image';
import type { ImageService } from './create-image-service';
import type { ImageBuildDeps } from './create-parts';
import { toBuildRefusal } from './to-build-refusal';
import { toCallerError } from './to-caller-error';
import { tryBuildWork } from './try-build-work';

export interface ImageHelperDeps {
  readonly db: ImpDatabase;
  readonly images: Pick<
    ImageService,
    'checkNewName' | 'listImageAliases' | 'runImageEviction' | 'withBuilder' | 'writeGuestImage'
  >;
  readonly checkHostManager: (by: Principal, queries: ImpQueries) => Promise<Refused | null>;
  readonly now: () => number;
}

const DECLARED = callerContract.images.build['~orpc'].errorMap;

// What the images service lends a build: a helper to run in, and an image under a name.
export function createImageHelpers(deps: Readonly<ImageHelperDeps>): ImageBuildDeps['images'] {
  const images = deps.images;

  return {
    buildTag: GUEST_BUILD_TAG,
    checkImage: async (image) => {
      const denied = await deps.checkHostManager(image.by, deps.db);

      return denied ?? images.checkNewName(image.name, 'oci');
    },
    withHelper: async (request, work) => {
      const { by, ...helper } = request;

      try {
        const answer = await images.withBuilder(helper, (exec, name) =>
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
                      const denied = await deps.checkHostManager(image.by, queries);

                      if (denied === null) {
                        signal.throwIfAborted();
                      }

                      return denied;
                    },
                  },
                  signal,
                );

                if (isRefused(written)) {
                  return written;
                }

                const aliases = await images.listImageAliases([written.name]);

                return toApiImage(written, aliases.get(written.name) ?? []);
              }),
          }),
        );

        // A build fails on a refusal that it doesn't declare, such as one for a helper's image that
        // went, and the caller reads that as a failed build.
        if (isRefused(answer) && !Object.hasOwn(DECLARED, answer.code)) {
          throw toRefusalError(answer);
        }

        return answer;
      } catch (error) {
        return toBuildRefusal(toCallerError(error, { principal: by, nowMs: deps.now() }));
      } finally {
        await images.runImageEviction();
      }
    },
  };
}
