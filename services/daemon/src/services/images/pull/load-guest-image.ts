import type { Log } from '../../../core/tables/types';
import { ImpdError } from '../../../platform/errors/impd-error';
import { GUEST_BUILD_TAG } from '../constants';
import type { GuestExec } from '../types';
import { formatFailureTail } from './format-failure-tail';
import { pickRepoDigest, requireImagePlatform } from './pick-repo-digest';
import { readImageInspect } from './read-image-inspect';
import { runGuestPull } from './run-guest-pull';
import { toEngineRun } from './to-engine-run';

export interface GuestPullOptions {
  readonly ref: string;

  readonly platform: string;
  readonly signal: AbortSignal;
  readonly log: Pick<Log, 'warn'>;
}

export async function loadGuestImage(
  exec: GuestExec,
  options: Readonly<GuestPullOptions>,
): Promise<string | null> {
  const ref = options.ref;
  const signal = options.signal;

  const pulled = await runGuestPull(
    toEngineRun(exec),
    ['docker', 'pull', '--quiet', '--platform', options.platform, ref],
    signal,
    options.log,
  );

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
