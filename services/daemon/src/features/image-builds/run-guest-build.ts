import { getErrorMessage } from '@impz/shared';
import type { BuildOutput } from '../../api/types';
import { createBuildTail } from './create-build-tail';
import type { BuildFailure } from './create-build-tail';
import { createPlainLines } from './create-plain-lines';
import { DOCKERFILE_FRONTEND } from './dockerfile/dockerfile-frontend';
import { formatBuildFailure } from './format-build-failure';
import type { GuestExec } from './types';

export interface GuestBuildOptions {
  readonly tarPath: string;

  readonly dockerfile: string;
  readonly tag: string;
  readonly signal: AbortSignal;

  readonly output: BuildOutput;
}

interface GuestBuildFailure {
  readonly message: string;
  readonly failure: BuildFailure;
}

// null for a build that made its image
export async function runGuestBuild(
  exec: GuestExec,
  options: Readonly<GuestBuildOptions>,
): Promise<GuestBuildFailure | null> {
  const tail = createBuildTail();
  const lines = createPlainLines(options.output, tail.readLine);

  const argv = [
    'docker',
    'build',
    '--progress=plain',
    '--build-arg',
    `BUILDKIT_SYNTAX=${DOCKERFILE_FRONTEND}`,
    '--tag',
    options.tag,
    '--file',
    options.dockerfile,
    '-',
  ];

  try {
    const result = await exec(argv, {
      stdinPath: options.tarPath,
      signal: options.signal,
      onStderr: lines.readChunk,
    });

    lines.flush();

    if (result.exitCode === 0) {
      return null;
    }

    const failure = tail.readFailure();

    return { message: formatBuildFailure(failure), failure };
  } catch (error) {
    options.signal.throwIfAborted();

    // the helper died, and what the build wrote until then is all that a caller can go by
    lines.flush();

    const failure = tail.readCut();

    return { message: `${getErrorMessage(error)}\n${formatBuildFailure(failure)}`, failure };
  }
}
