import { ImpdError } from '../../../platform/errors/impd-error';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import { formatFailureTail } from '../../../services/images/pull/format-failure-tail';
import type { PinInspect } from '../../../services/images/pull/pick-repo-digest';
import { readEnginePlatform } from '../../../services/images/pull/read-engine-platform';
import { readImageInspect } from '../../../services/images/pull/read-image-inspect';
import type { EngineRun } from '../../../services/images/types';
import { DOCKERFILE_FRONTEND } from '../../docker-contract/dockerfile-frontend';
import type { ExternalImage } from '../dockerfile/dockerfile-check';

export interface BuildEngine {
  readonly readPlatform: (signal: AbortSignal) => Promise<string>;

  readonly loadImage: (image: Readonly<ExternalImage>, signal: AbortSignal) => Promise<PinInspect>;

  // Docker engines before 29.6.0 fetch the BUILDKIT_SYNTAX frontend only through a client
  // session, so the frontend is pulled by digest first.
  readonly loadFrontend: (signal: AbortSignal) => Promise<void>;
}

export function createBuildEngine(run: EngineRun): BuildEngine {
  const runAborting = async (argv: readonly string[], signal: AbortSignal) => {
    const result = await run(argv, signal);

    signal.throwIfAborted();

    return result;
  };

  return {
    readPlatform: (signal) => readEnginePlatform(run, signal),
    loadImage: async (image, signal) => {
      const ref = image.ref;

      const local = await readImageInspect(run, ref, signal);

      if (local !== null) {
        return local;
      }

      const pulled = await runAborting(['docker', 'pull', '--quiet', ref], signal);

      if (pulled.exitCode !== 0) {
        throw new ImpdError('BAD_REQUEST', {
          message: `${image.use} ${ref}: the pull failed: ${formatFailureTail(pulled.stderr)}`,
        });
      }

      const loaded = await readImageInspect(run, ref, signal);

      if (loaded === null) {
        throw new Error(`docker image inspect ${ref} failed after its pull`);
      }

      return loaded;
    },
    loadFrontend: async (signal) => {
      const inspected = await runAborting(
        ['docker', 'image', 'inspect', '--format', '{{.Id}}', DOCKERFILE_FRONTEND],
        signal,
      );

      if (inspected.exitCode === 0) {
        return;
      }

      const pulled = await runAborting(['docker', 'pull', '--quiet', DOCKERFILE_FRONTEND], signal);

      if (pulled.exitCode !== 0) {
        throw new ImpdError('BAD_GATEWAY', {
          message: `the Dockerfile frontend ${DOCKERFILE_FRONTEND}: the pull failed: ${formatFailureTail(pulled.stderr)}`,
        });
      }

      getImpdLogger('image').info('pulled the Dockerfile frontend {frontend}', {
        frontend: DOCKERFILE_FRONTEND,
      });
    },
  };
}
