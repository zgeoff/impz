import { getErrorMessage } from '@impz/shared';
import { createSingleFlight } from '@impz/shared/limits/single-flight';
import { toSettledResult } from '@zgeoff/std';
import type { Clock } from '@zgeoff/std';
import { buildRefused, isRefused } from '../../../core/tables/refused';
import type { Refused } from '../../../core/tables/refused';
import { BUILDER_IMAGE } from '../constants';
import type { ImageWriter } from '../rootfs/create-image-writer';
import type { ImageStore, Images } from '../types';

export interface BuilderImageDeps {
  readonly config: { readonly build: { readonly image: string } };
  readonly store: Pick<ImageStore, 'readImageByName' | 'updateImageUse'>;
  readonly probeImageFiles: Images['probeImageFiles'];
  readonly createBuilderImage: ImageWriter['createBuilderImage'];
  readonly clock: Pick<Clock, 'now'>;

  readonly builderImagePullMs?: number | undefined;

  readonly startPullLimit?: (pullMs: number) => AbortSignal;
}

// Fetches the image that impd's image builders boot from, unless it is here. The signal ends the
// wait, and the fetch goes on for the others that wait for it.
export type EnsureBuilderImage = (signal?: AbortSignal) => Promise<Refused | null>;

const BUILDER_IMAGE_PULL_MS = 600_000;

export function makeEnsureBuilderImage(deps: Readonly<BuilderImageDeps>): EnsureBuilderImage {
  const pulls = createSingleFlight<Refused | null>();

  const pullImage = async (ref: string): Promise<Refused | null> => {
    const pullMs = deps.builderImagePullMs ?? BUILDER_IMAGE_PULL_MS;
    const timeout = deps.startPullLimit?.(pullMs) ?? AbortSignal.timeout(pullMs);
    const step = { fetched: false };

    const created = await toSettledResult(
      deps.createBuilderImage(BUILDER_IMAGE, {
        signal: timeout,
        onFetched: () => {
          step.fetched = true;
        },
      }),
    );

    if (created.status === 'fulfilled' && !isRefused(created.value)) {
      return null;
    }

    const failure = created.status === 'rejected' ? created.reason : created.value;

    const reason =
      timeout.aborted && !step.fetched
        ? `the fetch did not finish in ${formatPullLimit(pullMs)}`
        : readFailureText(failure);

    return buildRefused(
      'SERVICE_UNAVAILABLE',
      `impd cannot add its builder image ${ref} (IMP_BUILD_IMAGE) from its registry, so no image add or build can run: ${reason}`,
    );
  };

  return async (signal) => {
    const ref = deps.config.build.image;

    // The use goes in before the read, so an eviction either sees it and keeps the image for the
    // builder that boots from it, or took the image first and the read finds nothing.
    await deps.store.updateImageUse('name', [BUILDER_IMAGE], deps.clock.now());

    const image = await deps.store.readImageByName(BUILDER_IMAGE);

    if (image?.ref === ref) {
      const hasFiles = await deps.probeImageFiles(image);

      if (hasFiles) {
        return null;
      }
    }

    return waitForPull(
      pulls.run(BUILDER_IMAGE, () => pullImage(ref)),
      signal,
    );
  };
}

function formatPullLimit(pullMs: number): string {
  return pullMs >= 60_000 ? `${String(pullMs / 60_000)} minutes` : `${String(pullMs / 1000)} s`;
}

function readFailureText(failure: unknown): string {
  return isRefused(failure) ? failure.message : getErrorMessage(failure);
}

async function waitForPull(
  pulling: Promise<Refused | null>,
  signal: AbortSignal | undefined,
): Promise<Refused | null> {
  if (signal === undefined) {
    return pulling;
  }

  signal.throwIfAborted();

  const aborted = Promise.withResolvers<never>();

  const stopWaiting = () => {
    aborted.reject(signal.reason);
  };

  signal.addEventListener('abort', stopWaiting, { once: true });

  try {
    return await Promise.race([pulling, aborted.promise]);
  } finally {
    signal.removeEventListener('abort', stopWaiting);
  }
}
