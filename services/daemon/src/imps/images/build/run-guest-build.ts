import { GUEST_BUILD_TAG } from '../../../services/images/constants';
import type { GuestExec } from '../../../services/images/types';
import { DOCKERFILE_FRONTEND } from '../../docker-contract/dockerfile-frontend';
import type { BuildOutput } from './create-build-steps';
import { createPlainLines } from './create-plain-lines';
import { DockerBuildError } from './docker-build-error';

const LOG_MAX_CHARS = 8000;

export interface GuestBuildOptions {
  readonly tarPath: string;

  readonly dockerfile: string;
  readonly signal: AbortSignal;

  readonly output?: BuildOutput | undefined;
}

export async function runGuestBuild(
  exec: GuestExec,
  options: Readonly<GuestBuildOptions>,
): Promise<void> {
  const lines = options.output === undefined ? null : createPlainLines(options.output);

  const result = await exec(
    [
      'docker',
      'build',
      '--progress=plain',
      '--build-arg',
      `BUILDKIT_SYNTAX=${DOCKERFILE_FRONTEND}`,
      '--tag',
      GUEST_BUILD_TAG,
      '--file',
      options.dockerfile,
      '-',
    ],
    {
      stdinPath: options.tarPath,
      signal: options.signal,
      ...(lines !== null && { onStderr: lines.readChunk }),
    },
  );

  lines?.flush();

  if (result.exitCode !== 0) {
    const log = `${result.stdout}${result.stderr}`.trim().slice(-LOG_MAX_CHARS);

    throw new DockerBuildError(`docker build failed:\n${log}`);
  }
}
