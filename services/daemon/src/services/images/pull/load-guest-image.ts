import { ImpdError } from '../../../platform/errors/impd-error';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import { GUEST_BUILD_TAG } from '../constants';
import type { GuestExec } from '../types';
import { formatFailureTail } from './format-failure-tail';
import { pickRepoDigest, requireImagePlatform } from './pick-repo-digest';
import { readImageInspect } from './read-image-inspect';
import { toEngineRun } from './to-engine-run';

export interface GuestPullOptions {
  readonly ref: string;

  readonly platform: string;
  readonly signal: AbortSignal;
}

export async function loadGuestImage(
  exec: GuestExec,
  options: Readonly<GuestPullOptions>,
): Promise<string | null> {
  const ref = options.ref;
  const signal = options.signal;

  const pulled = await runPull(exec, options);

  if (pulled.exitCode !== 0) {
    throw new ImpdError('BAD_REQUEST', {
      message: `the pull of ${ref} in the builder failed: ${formatFailureTail(pulled.stderr)}`,
    });
  }

  const inspect = await readImageInspect(toEngineRun(exec), ref, signal);

  if (inspect === null) {
    throw new Error(`docker image inspect ${ref} failed after its pull in the builder`);
  }

  requireImagePlatform(ref, inspect, options.platform);

  const tagged = await exec(['docker', 'tag', ref, GUEST_BUILD_TAG], { signal });

  if (tagged.exitCode !== 0) {
    throw new Error(`docker tag in the builder: ${tagged.stderr.trim()}`);
  }

  return pickRepoDigest(ref, inspect.RepoDigests ?? []);
}

const PULL_ATTEMPTS = 3;

// containerd's words for a blob that failed to arrive after the ref resolved, such as a mirror that
// lists a blob it can't serve yet; a ref that doesn't resolve fails before any copy starts
const COPY_FAILURE = 'failed to copy:';

async function runPull(
  exec: GuestExec,
  options: Readonly<GuestPullOptions>,
): Promise<Awaited<ReturnType<GuestExec>>> {
  const argv = ['docker', 'pull', '--quiet', '--platform', options.platform, options.ref];

  for (let attempt = 1; ; attempt++) {
    const pulled = await exec(argv, { signal: options.signal });

    const isCopyFailure = pulled.exitCode !== 0 && pulled.stderr.includes(COPY_FAILURE);

    if (!isCopyFailure || attempt === PULL_ATTEMPTS) {
      return pulled;
    }

    getImpdLogger('image').warning(
      'the pull of {ref} in the builder failed to copy a blob, pulling again (attempt {next} of {attempts}): {error}',
      {
        ref: options.ref,
        next: attempt + 1,
        attempts: PULL_ATTEMPTS,
        error: formatFailureTail(pulled.stderr),
      },
    );
  }
}
