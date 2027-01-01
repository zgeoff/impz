import { dirname } from 'node:path';
import { buildExitError } from '@impz/shared/commands/build-exit-error';
import type { CommandResult, CommandRunner } from '@impz/shared/commands/types';
import { ignoreRejection } from '@zgeoff/std';
import { isRefused } from '../../../core/tables/refused';
import type { Refused } from '../../../core/tables/refused';
import type { StartTimer } from '../types';
import { buildLimitRefusal } from './build-limit-refusal';
import { createTarHeaderScanner } from './create-tar-header-scanner';
import { createTarUsageCounter } from './create-tar-usage-counter';
import type { TarUsageCounter } from './create-tar-usage-counter';
import { planRootfsOverhead } from './plan-rootfs';
import type { TarProcess, TarUsage } from './types';
import { writeImplicitDirectories } from './write-implicit-directories';

export interface TreeLimits {
  readonly maxBytes: number;

  // Counted from tar's own listing, so an archive cannot hide entries from a second parser.
  readonly maxFiles: number;
}

type StartTar = (argv: readonly string[]) => TarProcess;

export interface WriteStreamedTarOptions {
  // the file the stream is written to; its folder holds nothing else that grows
  readonly tarPath: string;
  readonly limits: Readonly<TreeLimits>;
  readonly signal: AbortSignal;

  readonly source: string;

  readonly startTar: StartTar;

  readonly run: CommandRunner;

  readonly countTreeBytes: (root: string) => Promise<number>;

  readonly runExport: (
    onStdout: (chunk: Uint8Array) => Promise<void>,
    signal: AbortSignal,
  ) => Promise<CommandResult>;

  readonly grow?: ((totalBytes: number, writtenBytes: number) => Promise<void>) | undefined;
  readonly startTimer: StartTimer;
}

const EXPORT_IDLE_MS = 120_000;
const GROW_STEP_BYTES = 256 * 1024 ** 2;

const TAR_STOPPED = new Error('tar stopped before the export ended');

// unwinds the export once impd has read enough of it; what impd recorded is the answer
const EXPORT_STOPPED = new Error('impd stopped the export');

// The stream goes to a file and through `tar -t`, which lists each entry as it passes. The
// listing and the archive's own headers give the limits and the usage that sizes the image, and
// the file is what mke2fs reads.
export async function writeStreamedTar(
  options: Readonly<WriteStreamedTarOptions>,
): Promise<TarUsage | Refused> {
  const directory = dirname(options.tarPath);
  const limits = options.limits;
  const grow = options.grow ?? (() => Promise.resolve());
  const startTimer = options.startTimer;
  const maxBytes = limits.maxBytes;
  const tar = options.startTar(['tar', '-tvvR', '--numeric-owner', '--quoting-style=c', '-f', '-']);
  const sink = openTarSink(options.tarPath, tar);
  const sent = { bytes: 0 };
  const listed: { ended?: boolean; stop?: Refused | Error } = {};

  const stopExport = new AbortController();

  // the write, flush or close of the file to fail, which is the cause whatever else then fails
  const failed: { write?: Error } = {};

  const runSinkWrite = async (task: () => Promise<void>) => {
    try {
      await task();
    } catch (error) {
      failed.write = error instanceof Error ? error : new Error(String(error), { cause: error });
      throw failed.write;
    }
  };

  // tar's listing can arrive only as tar exits, after the end of the archive and before the
  // end of the export.
  const seen = { bytes: 0 };
  const held = { bytes: 0 };

  const growHold = async () => {
    const tree = Math.max(sent.bytes, seen.bytes);
    const needed = 2 * tree + planRootfsOverhead(tree);

    if (needed > held.bytes) {
      held.bytes = (Math.floor(needed / GROW_STEP_BYTES) + 1) * GROW_STEP_BYTES;

      const writtenBytes = await options.countTreeBytes(directory);

      await grow(held.bytes, writtenBytes);
    }
  };

  const scanner = createTarHeaderScanner();
  const counter = createTarUsageCounter(scanner.findEntry);

  // the first reason to stop is the one to report
  const stopListing = (reason: Refused | Error) => {
    listed.stop ??= reason;

    tar.kill();
    stopExport.abort(EXPORT_STOPPED);
  };

  const counting = countListed({
    stdout: tar.stdout,
    counter,
    limits,
    onCounted: (bytes) => {
      seen.bytes = bytes;
    },
    onStopped: stopListing,
  });

  const waitForTar = async () => {
    const code = await tar.exited;

    if (code !== 0 && listed.ended !== true) {
      stopExport.abort(TAR_STOPPED);
    }
  };

  ignoreRejection(waitForTar(), 'tar.exited never rejects, and the abort carries a bad exit code');

  const assertListing = () => {
    if (listed.stop !== undefined) {
      throw EXPORT_STOPPED;
    }
  };

  const stopIdle = () => {
    stopExport.abort(
      new Error(`${options.source} sent nothing in ${String(EXPORT_IDLE_MS / 1000)} s`),
    );
  };

  const idle = { cancel: startTimer(stopIdle, EXPORT_IDLE_MS) };

  const stderrText = new Response(tar.stderr).text();

  try {
    const exported = await options.runExport(
      async (chunk) => {
        idle.cancel();

        idle.cancel = startTimer(stopIdle, EXPORT_IDLE_MS);
        sent.bytes += chunk.byteLength;

        if (sent.bytes > maxBytes) {
          stopListing(buildLimitRefusal('bytes', maxBytes));
        }

        assertListing();

        await growHold();

        const refused = scanner.add(chunk);

        if (refused !== null) {
          stopListing(refused);
        }

        assertListing();

        await runSinkWrite(async () => {
          // a large write reports its failure on its own promise, and flush still resolves
          await sink.write(chunk);
          await sink.flush();
        });

        await tar.stdin.write(chunk);
        await tar.stdin.flush();
      },
      AbortSignal.any([options.signal, stopExport.signal]),
    );

    if (exported.exitCode !== 0) {
      throw new Error(`${options.source}: ${exported.stderr.trim()}`);
    }

    listed.ended = true;

    await tar.stdin.end();

    await runSinkWrite(async () => {
      await sink.end();
    });

    const [exitCode, stderr] = await Promise.all([tar.exited, stderrText, counting]);

    assertListing();
    assertListed({ exitCode, stdout: '', stderr });

    await growHold();

    const usage = counter.read();

    await writeImplicitDirectories(options.tarPath, usage.implicitDirectories, options.run);

    return usage;
  } catch (error) {
    // read before the kill, whose own exit says nothing about why the export failed
    const isTarStopped = stopExport.signal.reason === TAR_STOPPED;

    tar.kill();

    await endFailedSink(sink);

    if (failed.write !== undefined) {
      throw failed.write;
    }

    if (isRefused(listed.stop)) {
      return listed.stop;
    }

    if (listed.stop !== undefined) {
      throw listed.stop;
    }

    if (isTarStopped) {
      const [exitCode, stderr] = await Promise.all([tar.exited, stderrText]);

      assertListed({ exitCode, stdout: '', stderr });
    }

    throw error;
  } finally {
    idle.cancel();
  }
}

// tar already runs, and nothing else would stop it
function openTarSink(path: string, tar: TarProcess): Bun.FileSink {
  try {
    return Bun.file(path).writer();
  } catch (error) {
    tar.kill();
    throw error;
  }
}

interface CountListedOptions {
  readonly stdout: ReadableStream<Uint8Array>;
  readonly counter: TarUsageCounter;
  readonly limits: Readonly<TreeLimits>;
  readonly onCounted: (bytes: number) => void;
  readonly onStopped: (reason: Refused | Error) => void;
}

// tar -tvvR prints one line per entry of the archive, and one for its end.
async function countListed(options: Readonly<CountListedOptions>): Promise<void> {
  const counter = options.counter;
  const limits = options.limits;
  const onCounted = options.onCounted;
  const onStopped = options.onStopped;

  const decoder = new TextDecoder();

  const rest = { text: '' };

  for await (const chunk of options.stdout) {
    const lines = `${rest.text}${decoder.decode(chunk, { stream: true })}`.split('\n');

    rest.text = lines.pop() ?? '';

    try {
      for (const line of lines) {
        const refused = counter.add(line);

        if (refused !== null) {
          onStopped(refused);

          return;
        }
      }
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));

      onStopped(failure);

      return;
    }

    const usage = counter.read();

    onCounted(usage.bytes);

    if (usage.bytes > limits.maxBytes) {
      onStopped(buildLimitRefusal('bytes', limits.maxBytes));

      return;
    }

    if (usage.inodes > limits.maxFiles) {
      onStopped(buildLimitRefusal('files', limits.maxFiles));

      return;
    }
  }
}

function assertListed(result: CommandResult): void {
  if (result.exitCode !== 0) {
    throw buildExitError(['tar'], result);
  }
}

// the export has already failed, and that failure is the one to report
async function endFailedSink(sink: Bun.FileSink): Promise<void> {
  try {
    await sink.end();
  } catch {
    // a second failure of a file that is thrown away
  }
}
