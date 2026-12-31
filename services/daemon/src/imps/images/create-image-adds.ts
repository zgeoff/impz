import { ImageRefSchema } from '@impz/api';
import type { ImageBuildPhase } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import type { Clock } from '@zgeoff/std';
import { listImages, readImageByName, updateImageUse } from '../../platform/db/create-image';
import type { ImageRecord } from '../../platform/db/create-image';
import type { ImpDatabase, ImpQueries } from '../../platform/db/open-database';
import type { LiveGuard } from '../../platform/db/types';
import { ImpdError } from '../../platform/errors/impd-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { createSingleFlight } from '../../platform/process/single-flight';
import { requireAllowed } from '../../services/access/principal/require-allowed';
import { BUILDER_IMAGE, FALLBACK_DEFAULT_IMAGE } from '../../services/images/constants';
import { deriveImageName } from '../../services/images/derive-image-name';
import { checkReferenceRegistry } from '../../services/images/pull/check-reference-registry';
import { loadGuestImage } from '../../services/images/pull/load-guest-image';
import { parseImageReference } from '../../services/images/pull/parse-image-reference';
import { readEnginePlatform } from '../../services/images/pull/read-engine-platform';
import { readPlatformManifestDigest } from '../../services/images/pull/read-platform-manifest-digest';
import { toEngineRun } from '../../services/images/pull/to-engine-run';
import type { ImageWriter } from '../../services/images/rootfs/create-image-writer';
import type { Builders, Images } from '../../services/images/types';
import type { ImpsConfig } from '../imps-config';

// Google's cache of Docker Hub's library images: Docker Hub answers an anonymous pull with 429 once
// a shared address, such as a CI runner's or a cloud NAT's, has spent its limit
const SEED_REF = 'mirror.gcr.io/library/ubuntu:24.04';

interface AddImageOptions {
  readonly setPhase?: (phase: ImageBuildPhase) => void;

  readonly signal?: AbortSignal | undefined;

  readonly onResolved?: (reference: string) => void;

  readonly guard?: LiveGuard;
}

interface AddFromRefOptions extends AddImageOptions {
  readonly signal: AbortSignal;
}

export interface ImageAdds {
  readonly addImage: (
    ref: string,
    name?: string,
    options?: Readonly<AddImageOptions>,
  ) => Promise<ImageRecord>;

  readonly addDefaultImage: () => Promise<void>;

  readonly ensureBuilderImage: (signal?: AbortSignal) => Promise<void>;
}

interface ImageAddsDeps {
  readonly config: ImpsConfig;
  readonly db: ImpDatabase;
  readonly requireNewName: Images['requireNewName'];
  readonly probeImageFiles: Images['probeImageFiles'];

  readonly readBuilders: () => Builders | null;

  readonly clock: Pick<Clock, 'now'>;

  readonly builderImagePullMs?: number | undefined;

  readonly startPullLimit?: (pullMs: number) => AbortSignal;

  readonly seedRef?: string | null;
}

const BUILDER_IMAGE_PULL_MS = 600_000;

export function createImageAdds(deps: ImageAddsDeps, writer: ImageWriter): ImageAdds {
  const createImageInBuilder = (
    ref: string,
    imageName: string,
    options: Readonly<AddFromRefOptions>,
  ): Promise<ImageRecord> => {
    const signal = options.signal;
    const builders = deps.readBuilders();

    if (builders === null) {
      throw new ImpdError('SERVICE_UNAVAILABLE', { message: 'impd is starting; try again' });
    }

    const explicitRef = formatExplicitRef(ref);

    const check = async (queries?: ImpQueries): Promise<void> => {
      const live = await options.guard?.(queries);

      requireAllowed(live, 'manage', {
        on: 'image',
        name: imageName,
        ref,
        sourceImp: null,
        held: false,
      });
    };

    return builders.withBuilder({ signal, imageName }, async (exec) => {
      const started = deps.clock.now();

      const platform = await readEnginePlatform(toEngineRun(exec), signal);

      await check();

      const pulled = await loadGuestImage(exec, { ref: explicitRef, platform, signal });

      if (pulled !== null) {
        options.onResolved?.(pulled);
      }

      const pullMs = Math.round(deps.clock.now() - started);

      options.setPhase?.('unpack');

      // the image takes its digest from the platform manifest the registry holds for the pull
      const manifestDigest =
        pulled === null
          ? null
          : await readPlatformManifestDigest(exec, { pulled, platform, signal });

      const image = await writer.writeGuestImage(
        exec,
        imageName,
        { ref, manifestDigest, check },
        signal,
      );

      const imageMs = Math.round(deps.clock.now() - started) - pullMs;

      getImpdLogger('image').info(
        'image add {imageName}: {ref} for {platform}{resolved}, digest {digest}; pull={pullMs}ms image={imageMs}ms',
        {
          imageName,
          ref: explicitRef,
          platform,
          resolved: pulled === null ? '' : ` (${pulled})`,
          digest: image.digest,
          pullMs,
          imageMs,
        },
      );

      return image;
    });
  };

  const createImageFromRef = async (
    ref: string,
    name: string | undefined,
    options: Readonly<AddFromRefOptions>,
  ): Promise<ImageRecord> => {
    assertImageRef(ref);

    // A builder's pull reaches a literal address, so impd refuses these registries before any
    // builder boots.
    const registryProblem = checkReferenceRegistry(ref);

    if (registryProblem !== null) {
      throw new ImpdError('BAD_REQUEST', { message: `image ${ref}: ${registryProblem}` });
    }

    const imageName = await deps.requireNewName(name ?? deriveImageName(ref), 'oci');

    return createImageInBuilder(ref, imageName, options);
  };

  const builderImage = createSingleFlight<ImageRecord>();

  const createBuilderImage = async (ref: string): Promise<ImageRecord> => {
    const pullMs = deps.builderImagePullMs ?? BUILDER_IMAGE_PULL_MS;
    const timeout = deps.startPullLimit?.(pullMs) ?? AbortSignal.timeout(pullMs);
    const step = { fetched: false };

    try {
      return await writer.createBuilderImage(BUILDER_IMAGE, {
        signal: timeout,
        onFetched: () => {
          step.fetched = true;
        },
      });
    } catch (error) {
      const reason =
        timeout.aborted && !step.fetched
          ? `the fetch did not finish in ${formatPullLimit(pullMs)}`
          : getErrorMessage(error);

      throw new ImpdError('SERVICE_UNAVAILABLE', {
        message: `impd cannot add its builder image ${ref} (IMP_BUILD_IMAGE) from its registry, so no image add or build can run: ${reason}`,
      });
    }
  };

  const loadBuilderImage = async (signal?: AbortSignal): Promise<void> => {
    const ref = deps.config.build.image;

    // The use goes in before the read, so an eviction either sees it and keeps the image for the
    // builder that boots from it, or took the image first and the read finds nothing.
    await updateImageUse(deps.db, 'name', [BUILDER_IMAGE], deps.clock.now());

    const image = await readImageByName(deps.db, BUILDER_IMAGE);

    if (image?.ref === ref) {
      const hasFiles = await deps.probeImageFiles(image);

      if (hasFiles) {
        return;
      }
    }

    await waitForPull(
      builderImage.run(BUILDER_IMAGE, () => createBuilderImage(ref)),
      signal,
    );
  };

  return {
    addImage: (ref, name, options) =>
      createImageFromRef(ref, name, {
        ...options,
        signal: options?.signal ?? new AbortController().signal,
      }),
    ensureBuilderImage: loadBuilderImage,

    addDefaultImage: async () => {
      const images = await listImages(deps.db);

      const seedRef = deps.seedRef === undefined ? SEED_REF : deps.seedRef;

      if (seedRef !== null && images.every((image) => image.name === BUILDER_IMAGE)) {
        await createImageFromRef(seedRef, FALLBACK_DEFAULT_IMAGE, {
          signal: new AbortController().signal,
        });
      }
    },
  };
}

function formatExplicitRef(ref: string): string {
  const parsed = parseImageReference(ref);

  return parsed.digest === null && parsed.tag === null ? `${ref}:latest` : ref;
}

// The ref goes into docker's argv, where a leading `-` reads as a flag, so every caller is
// checked, not only the API's.
function assertImageRef(ref: string): void {
  if (!ImageRefSchema.safeParse(ref).success) {
    throw new ImpdError('BAD_REQUEST', {
      message: `invalid image reference ${JSON.stringify(ref)}`,
    });
  }
}

function formatPullLimit(pullMs: number): string {
  return pullMs >= 60_000 ? `${String(pullMs / 60_000)} minutes` : `${String(pullMs / 1000)} s`;
}

async function waitForPull(pulling: Promise<unknown>, signal: AbortSignal | undefined) {
  if (signal === undefined) {
    await pulling;

    return;
  }

  signal.throwIfAborted();

  const aborted = Promise.withResolvers<never>();

  const stopWaiting = () => {
    aborted.reject(signal.reason);
  };

  signal.addEventListener('abort', stopWaiting, { once: true });

  try {
    await Promise.race([pulling, aborted.promise]);
  } finally {
    signal.removeEventListener('abort', stopWaiting);
  }
}
