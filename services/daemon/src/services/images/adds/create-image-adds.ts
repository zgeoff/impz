import { ImageRefSchema } from '@impz/api';
import type { ImageBuildPhase } from '@impz/api';
import type { Clock } from '@zgeoff/std';
import type { LiveGuard } from '../../../api/types';
import { buildRefused, isRefused } from '../../../core/tables/refused';
import type { Refused } from '../../../core/tables/refused';
import type { Log } from '../../../core/tables/types';
import { BUILDER_IMAGE, FALLBACK_DEFAULT_IMAGE } from '../constants';
import { deriveImageName } from '../derive-image-name';
import { checkReferenceRegistry } from '../pull/check-reference-registry';
import { loadGuestImage } from '../pull/load-guest-image';
import { parseImageReference } from '../pull/parse-image-reference';
import { readEnginePlatform } from '../pull/read-engine-platform';
import { readPlatformManifestDigest } from '../pull/read-platform-manifest-digest';
import { toEngineRun } from '../pull/to-engine-run';
import type { ImageWriter } from '../rootfs/create-image-writer';
import type { Builders, CheckImageAdd, ImageRecord, ImageStore, Images } from '../types';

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
  ) => Promise<ImageRecord | Refused>;

  readonly addDefaultImage: () => Promise<Refused | null>;
}

interface ImageAddsDeps {
  readonly store: Pick<ImageStore, 'listImages'>;
  readonly checkNewName: Images['checkNewName'];
  readonly checkAdd: CheckImageAdd;
  readonly builders: Builders;
  readonly writeGuestImage: ImageWriter['writeGuestImage'];

  readonly clock: Pick<Clock, 'now'>;
  readonly log: Log;

  readonly seedRef?: string | null;
}

export function createImageAdds(deps: Readonly<ImageAddsDeps>): ImageAdds {
  const createImageInBuilder = (
    ref: string,
    imageName: string,
    options: Readonly<AddFromRefOptions>,
  ): Promise<ImageRecord | Refused> => {
    const signal = options.signal;
    const explicitRef = formatExplicitRef(ref);

    const check = async (...[queries]: Parameters<LiveGuard>): Promise<Refused | null> => {
      const live = await options.guard?.(queries);

      if (live === undefined) {
        return null;
      }

      return isRefused(live) ? live : deps.checkAdd(live, { name: imageName, ref });
    };

    return deps.builders.withBuilder({ signal, imageName }, async (exec) => {
      const started = deps.clock.now();

      const platform = await readEnginePlatform(toEngineRun(exec), signal);
      const denied = await check();

      if (denied !== null) {
        return denied;
      }

      const pulled = await loadGuestImage(exec, {
        ref: explicitRef,
        platform,
        signal,
        log: deps.log,
      });

      if (isRefused(pulled)) {
        return pulled;
      }

      if (pulled !== null) {
        options.onResolved?.(pulled);
      }

      const pullMs = Math.round(deps.clock.now() - started);

      options.setPhase?.('unpack');

      // the image takes its digest from the platform manifest the registry holds for the pull
      const manifestDigest =
        pulled === null
          ? null
          : await readPlatformManifestDigest(exec, { pulled, platform, signal, log: deps.log });

      const image = await deps.writeGuestImage(
        exec,
        imageName,
        { ref, manifestDigest, check },
        signal,
      );

      if (isRefused(image)) {
        return image;
      }

      const imageMs = Math.round(deps.clock.now() - started) - pullMs;

      deps.log.info(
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
  ): Promise<ImageRecord | Refused> => {
    const unusable = checkImageRef(ref);

    if (unusable !== null) {
      return unusable;
    }

    const imageName = name ?? deriveImageName(ref);

    if (isRefused(imageName)) {
      return imageName;
    }

    const taken = await deps.checkNewName(imageName, 'oci');

    return taken ?? createImageInBuilder(ref, imageName, options);
  };

  return {
    addImage: (ref, name, options) =>
      createImageFromRef(ref, name, {
        ...options,
        signal: options?.signal ?? new AbortController().signal,
      }),

    addDefaultImage: async () => {
      const images = await deps.store.listImages();

      const seedRef = deps.seedRef === undefined ? SEED_REF : deps.seedRef;

      if (seedRef === null || images.some((image) => image.name !== BUILDER_IMAGE)) {
        return null;
      }

      const added = await createImageFromRef(seedRef, FALLBACK_DEFAULT_IMAGE, {
        signal: new AbortController().signal,
      });

      return isRefused(added) ? added : null;
    },
  };
}

function formatExplicitRef(ref: string): string {
  const parsed = parseImageReference(ref);

  return parsed.digest === null && parsed.tag === null ? `${ref}:latest` : ref;
}

// The ref goes into docker's argv, where a leading `-` reads as a flag, so every caller is
// checked, not only the API's. A builder's pull reaches a literal address, so impd refuses such a
// registry before any builder boots.
function checkImageRef(ref: string): Refused | null {
  if (!ImageRefSchema.safeParse(ref).success) {
    return buildRefused('BAD_REQUEST', `invalid image reference ${JSON.stringify(ref)}`);
  }

  const registryProblem = checkReferenceRegistry(ref);

  return registryProblem === null
    ? null
    : buildRefused('BAD_REQUEST', `image ${ref}: ${registryProblem}`);
}
