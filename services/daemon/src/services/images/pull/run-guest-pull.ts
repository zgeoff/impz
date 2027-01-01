import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import type { EngineRun } from '../types';
import { formatFailureTail } from './format-failure-tail';

const PULL_ATTEMPTS = 3;

// containerd starts a line with these words for a blob that failed to arrive after the ref
// resolved, such as a mirror that lists a blob it can't serve yet
const COPY_FAILURE = /^failed to copy:/mu;

// the Docker daemon starts a line with these words for a refusal it decided, such as a ref that
// doesn't resolve or a registry that denies the pull, even when the refusal's text goes on to name
// a copy; such a pull fails the same way every time
const DAEMON_REFUSAL = /^Error response from daemon:/mu;

export async function runGuestPull(
  run: EngineRun,
  argv: readonly string[],
  signal: AbortSignal,
): ReturnType<EngineRun> {
  for (let attempt = 1; ; attempt++) {
    const pulled = await run(argv, signal);

    const isCopyFailure =
      pulled.exitCode !== 0 &&
      COPY_FAILURE.test(pulled.stderr) &&
      !DAEMON_REFUSAL.test(pulled.stderr);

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
