import { BuildContextError, readBuildContext } from '@impz/local-tar';
import type { CheckedContext } from '@impz/local-tar';
import { buildRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import { DOCKERFILE_MAX_BYTES } from './constants';
import { dockerfileCheck } from './dockerfile/dockerfile-check';
import type { ExternalImage } from './dockerfile/dockerfile-check';
import { toDockerfileRefusal } from './dockerfile/to-dockerfile-refusal';

export interface BuildPlan {
  readonly context: CheckedContext;
  readonly images: readonly ExternalImage[];
}

// Runs before a helper boots, so a Dockerfile that impd refuses costs no VM.
export async function readBuildPlan(
  tarPath: string,
  dockerfilePath: string,
  signal: AbortSignal,
): Promise<BuildPlan | Refused> {
  try {
    const context = await readBuildContext(tarPath, dockerfilePath, DOCKERFILE_MAX_BYTES, signal);

    return { context, images: dockerfileCheck(context.dockerfile) };
  } catch (error) {
    return error instanceof BuildContextError
      ? buildRefused('BAD_REQUEST', error.message)
      : toDockerfileRefusal(error);
  }
}
