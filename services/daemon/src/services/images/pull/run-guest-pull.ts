import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import type { EngineRun } from '../types';
import { formatFailureTail } from './format-failure-tail';

const PULL_ATTEMPTS = 3;

// containerd's words for a blob that failed to arrive after the ref resolved, such as a mirror that
// lists a blob it can't serve yet; a ref that doesn't resolve fails before any copy starts
const COPY_FAILURE = 'failed to copy:';

// Runs a docker pull, and runs it again, up to 3 times in all, while it fails to copy a blob. It
// gives the last pull's result.
export async function runGuestPull(
  run: EngineRun,
  argv: readonly string[],
  signal: AbortSignal,
): ReturnType<EngineRun> {
  for (let attempt = 1; ; attempt++) {
    const pulled = await run(argv, signal);

    const isCopyFailure = pulled.exitCode !== 0 && pulled.stderr.includes(COPY_FAILURE);

    if (!isCopyFailure || attempt === PULL_ATTEMPTS || signal.aborted) {
      return pulled;
    }

    getImpdLogger('image').warning(
      'the {command} in the builder failed to copy a blob, pulling again (attempt {next} of {attempts}): {error}',
      {
        command: argv.join(' '),
        next: attempt + 1,
        attempts: PULL_ATTEMPTS,
        error: formatFailureTail(pulled.stderr),
      },
    );
  }
}
