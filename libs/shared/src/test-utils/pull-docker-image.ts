import type { Clock } from '@zgeoff/std';
import { match } from 'ts-pattern';
import { pickPullStep } from './pick-pull-step';

export interface PullDependencies {
  readonly clock: Pick<Clock, 'sleep'>;
  readonly signal?: AbortSignal;
  readonly environment?: Readonly<Record<string, string | undefined>>;
}

// Pulls an image, and pulls again with a doubling wait after an answer a retry can change, such as
// "manifest unknown" or a 429, up to four attempts. Any other answer fails at once.
export async function pullDockerImage(
  image: string,
  dependencies: PullDependencies,
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    dependencies.signal?.throwIfAborted();

    const result = await runPull(image, dependencies.environment ?? process.env);

    // A pull that finishes after the signal aborted counts for nothing, so the caller makes nothing.
    dependencies.signal?.throwIfAborted();
    const step = pickPullStep(result, attempt, { attempts: 4, firstDelayMs: 5000 });

    const isDone = await match(step)
      .with({ kind: 'done' }, () => Promise.resolve(true))
      .with({ kind: 'fail' }, (failed) => {
        throw new Error(`docker pull ${image}: ${failed.reason}`);
      })
      .with({ kind: 'wait' }, async (waiting) => {
        console.error(
          `docker pull ${image}: ${waiting.reason}; pulling again in ${String(waiting.delayMs)} ms (attempt ${String(attempt + 1)} of 4)`,
        );

        await dependencies.clock.sleep(waiting.delayMs, dependencies.signal);

        return false;
      })
      .exhaustive();

    if (isDone) {
      return;
    }
  }
}

async function runPull(
  image: string,
  environment: Readonly<Record<string, string | undefined>>,
): Promise<{ exitCode: number; stderr: string }> {
  // Bun looks the binary up on the PATH it started with unless env is passed.
  const subprocess = Bun.spawn(['docker', 'pull', '--quiet', image], {
    env: { ...environment },
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: 'pipe',
  });

  const [stderr, exitCode] = await Promise.all([
    new Response(subprocess.stderr).text(),
    subprocess.exited,
  ]);

  return { exitCode, stderr };
}
