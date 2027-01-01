import { buildRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import type { Log } from '../../core/tables/types';
import type { ExternalImage } from './dockerfile/dockerfile-check';
import { DOCKERFILE_FRONTEND } from './dockerfile/dockerfile-frontend';
import type { GuestExec, ImageRules, PinInspect } from './types';

export interface BuildEngine {
  readonly readPlatform: (signal: AbortSignal) => Promise<string>;

  readonly loadImage: (
    image: Readonly<ExternalImage>,
    signal: AbortSignal,
  ) => Promise<PinInspect | Refused>;

  // Docker engines before 29.6.0 fetch the BUILDKIT_SYNTAX frontend only through a client
  // session, so the frontend is pulled by digest first.
  readonly loadFrontend: (signal: AbortSignal) => Promise<Refused | null>;
}

interface EngineDeps {
  readonly rules: Pick<ImageRules, 'readPlatform' | 'readInspect' | 'formatFailure' | 'runPull'>;
  readonly log: Pick<Log, 'info'>;
}

export function createBuildEngine(exec: GuestExec, deps: Readonly<EngineDeps>): BuildEngine {
  const rules = deps.rules;

  const run = async (argv: readonly string[], signal: AbortSignal) => {
    const result = await exec(argv, { signal });

    signal.throwIfAborted();

    return result;
  };

  const runImagePull = async (ref: string, signal: AbortSignal) => {
    const result = await rules.runPull(exec, ['docker', 'pull', '--quiet', ref], signal);

    signal.throwIfAborted();

    return result;
  };

  return {
    readPlatform: (signal) => rules.readPlatform(exec, signal),
    loadImage: async (image, signal) => {
      const ref = image.ref;

      const local = await rules.readInspect(exec, ref, signal);

      if (local !== null) {
        return local;
      }

      const pulled = await runImagePull(ref, signal);

      if (pulled.exitCode !== 0) {
        return buildRefused(
          'BAD_REQUEST',
          `${image.use} ${ref}: the pull failed: ${rules.formatFailure(pulled.stderr)}`,
        );
      }

      const loaded = await rules.readInspect(exec, ref, signal);

      if (loaded === null) {
        throw new Error(`docker image inspect ${ref} failed after its pull`);
      }

      return loaded;
    },
    loadFrontend: async (signal) => {
      const inspected = await run(
        ['docker', 'image', 'inspect', '--format', '{{.Id}}', DOCKERFILE_FRONTEND],
        signal,
      );

      if (inspected.exitCode === 0) {
        return null;
      }

      const pulled = await runImagePull(DOCKERFILE_FRONTEND, signal);

      if (pulled.exitCode !== 0) {
        return buildRefused(
          'BAD_GATEWAY',
          `the Dockerfile frontend ${DOCKERFILE_FRONTEND}: the pull failed: ${rules.formatFailure(pulled.stderr)}`,
        );
      }

      deps.log.info('pulled the Dockerfile frontend {frontend}', { frontend: DOCKERFILE_FRONTEND });

      return null;
    },
  };
}
