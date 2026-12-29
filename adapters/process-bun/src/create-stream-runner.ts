import type { ReadableStreamDefaultReader } from 'node:stream/web';
import { ignoreRejection } from '@zgeoff/std';
import { buildExitError } from './build-exit-error';

interface StreamedCommand {
  readonly stdout: ReadableStream<Uint8Array>;
  readonly done: Promise<void>;
  readonly stop: () => Promise<void>;
}

interface StreamWriteOptions {
  readonly signal?: AbortSignal;
  readonly idleMs?: number;
}

interface StreamRunner {
  readonly readFrom: (argv: readonly string[]) => StreamedCommand;

  readonly writeTo: (
    argv: readonly string[],
    input: ReadableStream<Uint8Array>,
    options?: StreamWriteOptions,
  ) => Promise<void>;
}

export function createStreamRunner(): StreamRunner {
  return {
    readFrom: (argv) => {
      const child = Bun.spawn([...argv], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
      const state = { isStopped: false };

      const checkExit = async () => {
        const stderr = new Response(child.stderr).text();

        const exitCode = await child.exited;

        if (exitCode !== 0 && !state.isStopped) {
          const message = await stderr;

          throw buildExitError(argv, { exitCode, stderr: message });
        }
      };

      return {
        stdout: child.stdout,
        done: checkExit(),
        stop: async () => {
          state.isStopped = true;

          child.kill();

          await child.exited;
        },
      };
    },
    writeTo: writeStream,
  };
}

async function writeStream(
  argv: readonly string[],
  input: ReadableStream<Uint8Array>,
  options: Readonly<StreamWriteOptions> = {},
): Promise<void> {
  options.signal?.throwIfAborted();
  const reader = input.getReader();

  try {
    await writeStreamToChild(argv, reader, options);
  } finally {
    reader.releaseLock();
  }
}

async function writeStreamToChild(
  argv: readonly string[],
  reader: ReadableStreamDefaultReader<Uint8Array>,
  options: Readonly<StreamWriteOptions>,
): Promise<void> {
  const child = Bun.spawn([...argv], { stdin: 'pipe', stdout: 'ignore', stderr: 'pipe' });

  const diagnostics = new AbortController();

  const stderrStream = child.stderr.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(), {
    signal: diagnostics.signal,
  });

  const stderr = new Response(stderrStream).text();

  ignoreRejection(stderr, 'stderr can close before the child exit is checked');

  const wait = <T>(run: () => T | Promise<T>) => waitForStreamIO(options, run);
  let isCheckingExit = false;

  try {
    for (;;) {
      const chunk = await wait(() => reader.read());

      if (chunk.done) {
        break;
      }

      await wait(() => child.stdin.write(chunk.value));
    }

    await wait(() => child.stdin.end());

    isCheckingExit = true;

    await wait(() => requireExitZero(argv, child.exited, stderr));
  } catch (error) {
    ignoreRejection(reader.cancel(error), 'the input can leave cancellation pending');

    // An early exit can close stdin before the normal exit check. Reading its stderr still needs a deadline.
    const timedOut = error instanceof DOMException && error.name === 'TimeoutError';

    if (
      !isCheckingExit &&
      !timedOut &&
      options.signal?.aborted !== true &&
      child.exitCode !== null
    ) {
      await wait(() => requireExitZero(argv, child.exited, stderr));
    }

    child.kill('SIGKILL');

    await child.exited;

    throw error;
  } finally {
    diagnostics.abort();
  }
}

async function waitForStreamIO<T>(
  options: Readonly<StreamWriteOptions>,
  run: () => T | Promise<T>,
): Promise<T> {
  const signal = options.signal;

  signal?.throwIfAborted();

  if (signal === undefined && options.idleMs === undefined) {
    return run();
  }

  const stopped = Promise.withResolvers<never>();

  const abort = () => {
    stopped.reject(signal?.reason);
  };

  const expire = () => {
    stopped.reject(new DOMException('Subprocess stream stopped progressing', 'TimeoutError'));
  };

  const timer = options.idleMs === undefined ? undefined : setTimeout(expire, options.idleMs);

  signal?.addEventListener('abort', abort, { once: true });

  try {
    return await Promise.race([stopped.promise, Promise.resolve().then(run)]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

async function requireExitZero(
  argv: readonly string[],
  exited: Promise<number>,
  stderr: Promise<string>,
): Promise<void> {
  const exitCode = await exited;

  if (exitCode !== 0) {
    const message = await stderr;

    throw buildExitError(argv, { exitCode, stderr: message });
  }
}
