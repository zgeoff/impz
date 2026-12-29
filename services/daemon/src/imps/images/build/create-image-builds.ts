import { existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { join, posix } from 'node:path';
import { ImageRefSchema } from '@impz/api';
import type { ImageBuildPhase } from '@impz/api';
import {
  BuildContextError,
  MissingDockerfileError,
  countTarBytes,
  listContextEntries,
  readBuildContext,
  writeBuildContext,
} from '@impz/local-tar';
import type { Clock } from '@zgeoff/std';
import type { ImageRecord } from '../../../platform/db/create-image';
import type { ImpDatabase, ImpQueries } from '../../../platform/db/open-database';
import type { LiveGuard } from '../../../platform/db/types';
import { ImpdError } from '../../../platform/errors/impd-error';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import { requireAllowed } from '../../../services/access/principal/require-allowed';
import { buildUploadsDir } from '../../../vm/storage/build-imp-paths';
import type { DiskBudget } from '../../../vm/storage/disk-budget';
import { checkReferenceRegistry } from '../../docker-contract/check-reference-registry';
import { parseImageReference } from '../../docker-contract/parse-image-reference';
import type { ImpsConfig } from '../../imps-config';
import type { Builders } from '../builders/create-builders';
import { dockerfileCheck, renderPinnedDockerfile } from '../dockerfile/dockerfile-check';
import type { ExternalImage } from '../dockerfile/dockerfile-check';
import { DockerfileError } from '../dockerfile/dockerfile-error';
import {
  formatPinFailure,
  pickRepoDigest,
  readImageStore,
  requireImagePlatform,
} from '../pull/pick-repo-digest';
import type { ImageStore, Pin, PinInspect } from '../pull/pick-repo-digest';
import { requireClientImageName } from '../require-client-image-name';
import { requireUnaliasedName } from '../require-unaliased-name';
import type { ImageWriter } from '../rootfs/create-image-writer';
import { createBuildEngine, toEngineRun } from './build-engine';
import type { BuildEngine } from './build-engine';
import { createBuildSlots } from './build-slots';
import { createBuildRuns } from './create-build-runs';
import type { BuildRuns } from './create-build-runs';
import type { BuildOutput } from './create-build-steps';
import { DockerBuildError } from './docker-build-error';
import { runGuestBuild } from './run-guest-build';
import { writeContextTar } from './write-context-tar';

const DOCKERFILE_MAX_BYTES = 1024 ** 2;

interface ImageOpOptions {
  readonly signal?: AbortSignal;
  readonly setPhase?: (phase: ImageBuildPhase) => void;
  readonly output?: BuildOutput | undefined;
  readonly setBuilder?: (name: string) => void;

  readonly guard?: LiveGuard;
}

export interface ImageBuilds {
  readonly runImageBuild: (
    contextDir: string,
    name: string,
    dockerfile?: string,
    options?: Readonly<ImageOpOptions>,
  ) => Promise<ImageRecord>;

  readonly buildImageFromContext: (
    tarPath: string,
    name: string,
    dockerfile: string | undefined,
    options: Readonly<ImageOpOptions> & { readonly signal: AbortSignal },
  ) => Promise<ImageRecord>;

  readonly claimBuildSlot: () => () => void;

  readonly startBuildRun: BuildRuns['start'];
  readonly listBuildRuns: BuildRuns['list'];
}

interface ImageBuildsDeps {
  readonly config: ImpsConfig;
  readonly db: ImpDatabase;

  readonly diskBudget: Pick<DiskBudget, 'withRoom'>;

  readonly readBuilders: () => Builders | null;

  readonly clock: Pick<Clock, 'now'>;
}

export function createImageBuilds(deps: ImageBuildsDeps, writer: ImageWriter): ImageBuilds {
  const logger = getImpdLogger('image');
  const buildRuns = createBuildRuns(() => deps.clock.now());
  const buildSlots = createBuildSlots();

  const createFromContext = async (
    tarPath: string,
    name: string,
    givenDockerfile: string | undefined,
    options: Readonly<ImageOpOptions> & { readonly signal: AbortSignal },
  ): Promise<ImageRecord> => {
    const signal = options.signal;
    const imageName = requireClientImageName(name);

    await requireUnaliasedName(deps.db, imageName);

    const tag = `imp/${imageName}:latest`;
    const tarBytes = statSync(tarPath).size;
    const dockerfilePath = normalizeDockerfilePath(givenDockerfile);
    const rewrittenPath = `${tarPath}.rewritten`;
    let pins: readonly Pin[] = [];

    try {
      const built = await deps.diskBudget.withRoom(tarBytes, async () => {
        const context = await readBuildContext(
          tarPath,
          dockerfilePath,
          DOCKERFILE_MAX_BYTES,
          signal,
        ).catch((error: unknown) => {
          throw error instanceof BuildContextError
            ? new ImpdError('BAD_REQUEST', { message: error.message })
            : error;
        });

        const dockerfile = context.dockerfilePath ?? 'Dockerfile';

        const named = (() => {
          try {
            return dockerfileCheck(context.dockerfile);
          } catch (error) {
            throw toBadRequest(error);
          }
        })();

        const writePinnedContext = async (engine: BuildEngine): Promise<void> => {
          const pinned = await resolvePinnedDockerfile(context.dockerfile, named, engine, signal);

          pins = pinned.pins;

          const pinList = pinned.pins.map((pin) => `${pin.use} ${pin.ref} as ${pin.pin}`);

          logger.info('image build {name}: image store {store}; pinned {pins}', {
            name,
            store: pinned.store,
            pins: pinList.join(', ') || 'no image',
          });

          signal.throwIfAborted();

          await writeBuildContext({
            inputPath: tarPath,
            outputPath: rewrittenPath,
            checked: context,
            dockerfile: pinned.dockerfile,
            maxDockerfileBytes: DOCKERFILE_MAX_BYTES,
            signal,
          });

          signal.throwIfAborted();

          await engine.loadFrontend(signal);
        };

        const builders = deps.readBuilders();

        if (builders === null) {
          throw new ImpdError('SERVICE_UNAVAILABLE', { message: 'impd is starting; try again' });
        }

        return builders.withBuilder({ signal, imageName }, async (exec, builderName) => {
          const check = async (queries?: ImpQueries): Promise<void> => {
            const live = await options.guard?.(queries);

            requireAllowed(live, 'manage', { on: 'host' });
          };

          await check();

          options.setBuilder?.(builderName);
          const started = deps.clock.now();

          await writePinnedContext(createBuildEngine(toEngineRun(exec)));

          const pinned = deps.clock.now();

          await runGuestBuild(exec, {
            tarPath: rewrittenPath,
            dockerfile,
            signal,
            output: options.output,
          });

          const ran = deps.clock.now();

          options.setPhase?.('unpack');

          const image = await writer.writeGuestImage(
            exec,
            imageName,
            { ref: tag, manifestDigest: null, check },
            signal,
          );

          const pinsMs = Math.round(pinned - started);
          const buildMs = Math.round(ran - pinned);
          const imageMs = Math.round(deps.clock.now() - ran);

          logger.info('image build {name}: pins={pinsMs}ms build={buildMs}ms image={imageMs}ms', {
            name,
            pinsMs,
            buildMs,
            imageMs,
          });

          return image;
        });
      });

      signal.throwIfAborted();

      return built;
    } catch (error) {
      signal.throwIfAborted();

      if (error instanceof DockerBuildError) {
        throw new ImpdError('BAD_REQUEST', { message: formatPinFailure(error.message, pins) });
      }

      throw error;
    } finally {
      rmSync(rewrittenPath, { force: true });
    }
  };

  const createOnHost = async (
    contextDir: string,
    name: string,
    dockerfile: string | undefined,
    options: Readonly<ImageOpOptions>,
  ): Promise<ImageRecord> => {
    await requireUnaliasedName(deps.db, requireClientImageName(name));

    if (!contextDir.startsWith('/')) {
      throw new ImpdError('BAD_REQUEST', {
        message: `build context ${JSON.stringify(contextDir)} is not an absolute path`,
      });
    }

    // The CLI sends a path on its own machine, which impd sees only when the two share a
    // filesystem, as in the dev container.
    if (!existsSync(contextDir)) {
      throw new ImpdError('BAD_REQUEST', {
        message: `build context ${contextDir} does not exist on the impd host; build the image there and use \`impz images add\``,
      });
    }

    // Docker reads no .dockerignore from a context sent as the request body, so impd packs the
    // context itself, as the CLI does.
    const entries = await listContextEntries(contextDir, normalizeDockerfilePath(dockerfile)).catch(
      (error: unknown) => {
        throw error instanceof MissingDockerfileError
          ? new ImpdError('BAD_REQUEST', { message: error.message })
          : error;
      },
    );

    const tarBytes = await countTarBytes(entries);

    const maxBytes = deps.config.buildContextMaxBytes;

    if (tarBytes > maxBytes) {
      throw new ImpdError('BAD_REQUEST', {
        message: `the build context is ${String(tarBytes)} bytes, over the limit of ${String(Math.floor(maxBytes / 1024 ** 2))} MiB (IMP_BUILD_CONTEXT_MAX_MIB)`,
      });
    }

    const uploadsDir = buildUploadsDir(deps.config.dataDir);
    const tarPath = join(uploadsDir, `${Bun.randomUUIDv7()}.tar`);

    mkdirSync(uploadsDir, { recursive: true, mode: 0o700 });

    return deps.diskBudget.withRoom(tarBytes, async () => {
      try {
        await writeContextTar(entries, tarPath);

        options.setPhase?.('build');

        return await createFromContext(tarPath, name, dockerfile, {
          ...options,
          signal: options.signal ?? new AbortController().signal,
        });
      } finally {
        rmSync(tarPath, { force: true });
      }
    });
  };

  return {
    runImageBuild: async (contextDir, name, dockerfile, options = {}) => {
      const release = buildSlots.claim();
      const run = buildRuns.start(name, 'host');

      try {
        return await createOnHost(contextDir, name, dockerfile, {
          ...options,
          setPhase: (phase) => {
            run.setPhase(phase);
            options.setPhase?.(phase);
          },
          output: {
            emitLog: (line) => {
              options.output?.emitLog(line);
            },
            setStep: (step) => {
              run.setStep(step);
              options.output?.setStep(step);
            },
          },
          setBuilder: (builder) => {
            run.setBuilder(builder);
            options.setBuilder?.(builder);
          },
        });
      } finally {
        run.end();

        release();
      }
    },
    buildImageFromContext: createFromContext,
    claimBuildSlot: buildSlots.claim,
    startBuildRun: buildRuns.start,
    listBuildRuns: buildRuns.list,
  };
}

function toBadRequest(error: unknown): unknown {
  return error instanceof DockerfileError
    ? new ImpdError('BAD_REQUEST', { message: `the Dockerfile: ${error.message}` })
    : error;
}

async function resolvePinnedDockerfile(
  dockerfile: string,
  images: readonly ExternalImage[],
  engine: BuildEngine,
  signal: AbortSignal,
) {
  const platform = await engine.readPlatform(signal);

  const pins = new Map<string, string>();

  const used: Pin[] = [];

  const stores = new Set<ImageStore>();

  // A registry tag can move between two inspects, so each image is inspected once whatever
  // its spellings (`busybox` is `docker.io/library/busybox:latest`).
  const keys = new Map<string, string>();

  for (const image of images) {
    if (!ImageRefSchema.safeParse(image.ref).success) {
      throw new ImpdError('BAD_REQUEST', {
        message: `${image.use} ${JSON.stringify(image.ref)} is not an image reference`,
      });
    }

    // The builder's engine may hold the image already and pull nothing, so impd checks the
    // registry itself.
    const registryProblem = checkReferenceRegistry(image.ref);

    if (registryProblem !== null) {
      throw new ImpdError('BAD_REQUEST', {
        message: `${image.use} ${image.ref}: ${registryProblem}`,
      });
    }

    const key = toImageKey(image.ref);
    const known = keys.get(key);

    if (known === undefined) {
      signal.throwIfAborted();

      const inspect = await engine.loadImage(image, signal);

      keys.set(key, pickPin(image, inspect, platform));
      stores.add(readImageStore(inspect));
    }

    pins.set(image.ref, keys.get(key) ?? '');
  }

  for (const image of images) {
    used.push({ use: image.use, ref: image.ref, pin: pins.get(image.ref) ?? '' });
  }

  const store = [...stores].find((candidate) => candidate !== 'unknown') ?? 'unknown';

  try {
    return { dockerfile: renderPinnedDockerfile(dockerfile, pins, platform), pins: used, store };
  } catch (error) {
    throw toBadRequest(error);
  }
}

function toImageKey(ref: string): string {
  const named = parseImageReference(ref);

  return `${named.registry}/${named.path}:${named.tag ?? 'latest'}@${named.digest ?? ''}`;
}

function pickPin(
  image: Readonly<ExternalImage>,
  inspect: Readonly<PinInspect>,
  platform: string,
): string {
  const ref = image.ref;

  requireImagePlatform(`${image.use} ${ref}`, inspect, platform);

  // The Dockerfile frontend runs the ONBUILD triggers of every image the build reaches,
  // including a COPY --from or a mount's, where impd cannot check them.
  if ((inspect.OnBuild ?? []).length > 0) {
    throw new ImpdError('BAD_REQUEST', {
      message: `${image.use} ${ref} has ONBUILD triggers, which impd refuses`,
    });
  }

  const repoDigests = inspect.RepoDigests ?? [];
  const allowed = repoDigests.filter((digest) => checkReferenceRegistry(digest) === null);
  const pin = pickRepoDigest(ref, allowed);

  if (pin === null && repoDigests.length > 0) {
    throw new ImpdError('BAD_REQUEST', {
      message: `${image.use} ${ref}: its registry digests name only registries impd refuses: ${repoDigests.join(', ')}`,
    });
  }

  if (pin === null) {
    const advice = image.use === 'FROM' ? 'build FROM' : 'name';

    throw new ImpdError('BAD_REQUEST', {
      message: `${image.use} ${ref}: this image exists only on this host and has no registry digest, so impd cannot bind the build to it; ${advice} a registry image by tag or digest. Local base images are not supported yet (#156).`,
    });
  }

  return pin;
}

/* @internal */
export function normalizeDockerfilePath(path: string | undefined): string {
  const normalized = posix.normalize(path ?? 'Dockerfile');

  if (
    normalized.startsWith('/') ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    normalized === '.' ||
    normalized.endsWith('/')
  ) {
    throw new ImpdError('BAD_REQUEST', {
      message: `the Dockerfile path ${JSON.stringify(path)} is not a file inside the build context`,
    });
  }

  return normalized;
}
