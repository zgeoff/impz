import { ImageRefSchema } from '@impz/api';
import { buildRefused, isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import type { BuildEngine } from './build-engine';
import type { ExternalImage } from './dockerfile/dockerfile-check';
import { readImageStore } from './read-image-store';
import type { ImageStore } from './read-image-store';
import type { ImageRules, Pin, PinInspect } from './types';

interface PinnedImages {
  // each reference the Dockerfile names, by the digest it stands for
  readonly pins: ReadonlyMap<string, string>;
  readonly used: readonly Pin[];
  readonly platform: string;
  readonly store: ImageStore;
}

type PinRules = Pick<
  ImageRules,
  'checkPlatform' | 'checkRegistry' | 'formatKey' | 'pickRepoDigest'
>;

interface PinDeps {
  readonly engine: Pick<BuildEngine, 'loadImage' | 'readPlatform'>;
  readonly rules: PinRules;
}

export async function pinDockerfileImages(
  images: readonly ExternalImage[],
  deps: Readonly<PinDeps>,
  signal: AbortSignal,
): Promise<PinnedImages | Refused> {
  const engine = deps.engine;
  const rules = deps.rules;

  const platform = await engine.readPlatform(signal);

  const pins = new Map<string, string>();
  const stores = new Set<ImageStore>();

  // A registry tag can move between two inspects, so each image is inspected once whatever
  // its spellings (`busybox` is `docker.io/library/busybox:latest`).
  const found = new Map<string, string>();

  for (const image of images) {
    const refused = checkImageRef(image, rules);

    if (refused !== null) {
      return refused;
    }

    const key = rules.formatKey(image.ref);
    const known = found.get(key);

    if (known === undefined) {
      signal.throwIfAborted();

      const inspect = await engine.loadImage(image, signal);

      if (isRefused(inspect)) {
        return inspect;
      }

      const pin = pickPin(image, inspect, platform, rules);

      if (isRefused(pin)) {
        return pin;
      }

      found.set(key, pin);
      stores.add(readImageStore(inspect));
    }

    pins.set(image.ref, found.get(key) ?? '');
  }

  return {
    pins,
    used: images.map((image) => ({
      use: image.use,
      ref: image.ref,
      pin: pins.get(image.ref) ?? '',
    })),
    platform,
    store: [...stores].find((candidate) => candidate !== 'unknown') ?? 'unknown',
  };
}

function checkImageRef(image: Readonly<ExternalImage>, rules: PinRules): Refused | null {
  if (!ImageRefSchema.safeParse(image.ref).success) {
    return buildRefused(
      'BAD_REQUEST',
      `${image.use} ${JSON.stringify(image.ref)} is not an image reference`,
    );
  }

  // The helper's engine may hold the image already and pull nothing, so impd checks the
  // registry itself.
  const problem = rules.checkRegistry(image.ref);

  return problem === null
    ? null
    : buildRefused('BAD_REQUEST', `${image.use} ${image.ref}: ${problem}`);
}

function pickPin(
  image: Readonly<ExternalImage>,
  inspect: Readonly<PinInspect>,
  platform: string,
  rules: PinRules,
): string | Refused {
  const ref = image.ref;
  const subject = `${image.use} ${ref}`;
  const foreign = rules.checkPlatform(subject, inspect, platform);

  if (foreign !== null) {
    return foreign;
  }

  // The Dockerfile frontend runs the ONBUILD triggers of every image the build reaches,
  // including a COPY --from or a mount's, where impd cannot check them.
  if ((inspect.OnBuild ?? []).length > 0) {
    return buildRefused('BAD_REQUEST', `${subject} has ONBUILD triggers, which impd refuses`);
  }

  const repoDigests = inspect.RepoDigests ?? [];
  const allowed = repoDigests.filter((digest) => rules.checkRegistry(digest) === null);
  const pin = rules.pickRepoDigest(ref, allowed);

  if (pin !== null) {
    return pin;
  }

  if (repoDigests.length > 0) {
    return buildRefused(
      'BAD_REQUEST',
      `${subject}: its registry digests name only registries impd refuses: ${repoDigests.join(', ')}`,
    );
  }

  const advice = image.use === 'FROM' ? 'build FROM' : 'name';

  return buildRefused(
    'BAD_REQUEST',
    `${subject}: this image exists only on this host and has no registry digest, so impd cannot bind the build to it; ${advice} a registry image by tag or digest. Local base images are not supported yet (#156).`,
  );
}
