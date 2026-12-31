import { getErrorMessage } from '@impz/shared';
import { ignoreRejection } from '@zgeoff/std';
import { buildExitError } from '../../platform/process/build-exit-error';
import type { SpawnProcess } from '../../platform/process/types';

export type NftRunner = (script: string) => Promise<void>;

interface NftSpawnOptions {
  readonly stdin: Uint8Array;
  readonly stdout: 'ignore';
  readonly stderr: 'pipe';
  readonly env: Record<string, string | undefined>;
}

// what the runner needs of nft: its stderr, and its exit
interface NftProcess {
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
}

// Bun's spawn, or a stand-in that returns only what the runner needs
/* @internal */
export type SpawnNftStandIn = (argv: string[], options: NftSpawnOptions) => NftProcess;

export type SpawnNft = SpawnProcess | SpawnNftStandIn;

interface QueuedScript {
  readonly script: string;
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
}

export function createNftWriter(run: NftRunner): (script: string) => Promise<void> {
  const queue: QueuedScript[] = [];
  const state = { running: false };

  const runBatch = async (batch: readonly QueuedScript[]): Promise<void> => {
    try {
      await run(batch.map((item) => item.script).join(''));

      for (const item of batch) {
        item.resolve();
      }

      return;
    } catch (error) {
      if (batch.length === 1) {
        batch[0]?.reject(error);

        return;
      }
    }

    for (const item of batch) {
      await runBatch([item]);
    }
  };

  const drain = async (): Promise<void> => {
    state.running = true;

    while (queue.length > 0) {
      await runBatch(queue.splice(0));
    }

    state.running = false;
  };

  return (script) => {
    const done = Promise.withResolvers<void>();

    queue.push({ script, resolve: done.resolve, reject: done.reject });

    if (!state.running) {
      ignoreRejection(drain(), 'a failure rejects the promise of each script in the batch');
    }

    return done.promise;
  };
}

export function createNftRunner(spawn: SpawnNft, nftBin = 'nft'): NftRunner {
  return async (script) => {
    const child = spawn([nftBin, '-f', '-'], {
      stdin: new TextEncoder().encode(script),
      stdout: 'ignore',
      stderr: 'pipe',

      // process.env as it is now, PATH included: Bun's own default is the
      // env impd started with
      env: process.env,
    });

    const [stderr, exitCode] = await Promise.all([new Response(child.stderr).text(), child.exited]);

    if (exitCode !== 0) {
      throw buildExitError(['nft'], { exitCode, stderr: stderr.trim().split('\n')[0] ?? '' });
    }
  };
}

export function formatNftError(error: unknown): string {
  const message = getErrorMessage(error);

  return message.includes('ENOENT') ? 'nft is not installed' : message;
}
