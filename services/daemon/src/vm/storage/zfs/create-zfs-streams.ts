import { lstatSync, readdirSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { join } from 'node:path';
import type { ReadableStreamDefaultReader } from 'node:stream/web';
import { ignoreRejection } from '@zgeoff/std';
import { requireArtifactPublication } from '../../../platform/build-arrival-keys';
import type { StreamRunner } from '../../../platform/process/command-runner';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import { DISK_TIMEOUT_MS } from '../constants';
import { isStorageKey } from '../is-storage-key';
import type { ArtifactStreams, StorageBackend, StreamReceive } from '../storage-backend';
import type { ZfsKeys } from './create-zfs-keys';
import { pickReceivedDatasetRefusal } from './pick-received-dataset-refusal';
import { pickReceivedRootRefusal } from './pick-received-root-refusal';
import type { RootEntry } from './pick-received-root-refusal';
import { SEND_RECORD_BYTES, pickSendBeginRefusal } from './pick-send-begin-refusal';
import { buildReceiveArgv, buildSendArgv } from './zfs-commands';
import type { ZfsCommands, ZfsEntry } from './zfs-commands';

interface ZfsStreamContext {
  readonly zfs: ZfsCommands;
  readonly streams: StreamRunner;
  readonly keys: Pick<ZfsKeys, 'buildArtifactName' | 'buildArtifactDir' | 'readOrigin'>;
  readonly heldSnapshots: Set<string>;
  readonly runSerial: <T>(task: () => Promise<T>) => Promise<T>;
  readonly runSnapshot: <T>(task: () => Promise<T>) => Promise<T>;
  readonly listAll: () => Promise<ZfsEntry[]>;
  readonly setupMount: (name: string, directory: string, isReadOnly?: boolean) => Promise<void>;
  readonly removeMount: (directory: string) => Promise<void>;
  readonly removeMountDir: (directory: string) => void;
  readonly removeArtifact: StorageBackend['removeArtifact'];
  readonly buildDiskName: (impId: string) => string;

  // where a received dataset is mounted, read-only, while its root is checked
  readonly buildCheckDir: (stageKey: string) => string;
}

export function createZfsStreams(ctx: ZfsStreamContext): ArtifactStreams {
  const logger = getImpdLogger('zfs');

  // The staging dataset under its quota, and the stream received into its child as `@base`. Its
  // `-u` leaves the dataset unmounted, and it takes no other flag: no property, no other name.
  const receiveInto = async (
    staging: string,
    request: Readonly<StreamReceive>,
    body: ReadableStream<Uint8Array>,
  ): Promise<void> => {
    const child = `${staging}/${request.artifactId}`;

    await ctx.runSerial(() => ctx.zfs.create(staging, { quota: String(request.quotaBytes) }));

    await ctx.streams.writeTo(buildReceiveArgv(`${child}@base`, null), body, {
      idleMs: DISK_TIMEOUT_MS,
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    });

    const entries = await ctx.runSerial(ctx.listAll);

    const datasetRefusal = pickReceivedDatasetRefusal(entries, staging, child);

    if (datasetRefusal !== null) {
      throw new Error(`zfs: refused the stream of ${request.artifactId}: ${datasetRefusal}`);
    }

    const root = await readRoot(child, ctx.buildCheckDir(request.stageKey));

    const rootRefusal = pickReceivedRootRefusal(root, request.diskBytes);

    if (rootRefusal !== null) {
      throw new Error(`zfs: refused the stream of ${request.artifactId}: ${rootRefusal}`);
    }
  };

  // the root's entries as lstat sees them, from a read-only mount that is gone once they are read
  const readRoot = async (child: string, directory: string): Promise<RootEntry[]> => {
    await ctx.runSerial(() => ctx.setupMount(child, directory, true));

    try {
      return readdirSync(directory).map((name) => {
        const stat = lstatSync(join(directory, name));

        return { name, kind: toEntryKind(stat), sizeBytes: stat.size };
      });
    } finally {
      await ctx.runSerial(() => ctx.removeMount(directory));

      ctx.removeMountDir(directory);
    }
  };

  return {
    estimateDisk: async (impId) => {
      const snapshot = `${ctx.buildDiskName(impId)}@mv-${Bun.randomUUIDv7()}`;

      await ctx.runSnapshot(() => ctx.zfs.snapshot(snapshot));

      // the sweep removes a move snapshot that no running move holds
      ctx.heldSnapshots.add(snapshot);

      try {
        return await ctx.zfs.estimateSend(snapshot, null);
      } finally {
        ctx.heldSnapshots.delete(snapshot);

        await ctx.runSerial(() => ctx.zfs.destroyDeferred(snapshot));
      }
    },

    openSend: async (key) => {
      const base = await ctx.runSerial(() => ctx.keys.readOrigin(key));

      return ctx.streams.readFrom(buildSendArgv(base, null));
    },

    estimateArtifact: (key) =>
      ctx.runSerial(async () => {
        const origin = await ctx.keys.readOrigin(key);

        return ctx.zfs.estimateSend(origin, null);
      }),

    openReceived: async (stageKey, artifactId) => {
      const directory = ctx.buildCheckDir(stageKey);
      const child = `${ctx.keys.buildArtifactName(stageKey)}/${artifactId}`;

      await ctx.runSerial(() => ctx.setupMount(child, directory, true));

      return {
        directory,
        close: async () => {
          await ctx.runSerial(() => ctx.removeMount(directory));

          ctx.removeMountDir(directory);
        },
      };
    },

    receive: async (request, body) => {
      const reader = body.getReader();
      let receivedBytes = 0;
      let staging: string | undefined;

      const readChunk = async (): Promise<Uint8Array | undefined> => {
        const idle = AbortSignal.timeout(DISK_TIMEOUT_MS);

        const signal =
          request.signal === undefined ? idle : AbortSignal.any([idle, request.signal]);

        const next = await readStreamChunk(reader, signal);

        if (next.done) {
          return undefined;
        }

        receivedBytes += next.value.byteLength;

        if (receivedBytes > request.quotaBytes) {
          throw new Error(
            `zfs: refused the stream of ${request.artifactId}: over the ${String(request.quotaBytes)}-byte limit`,
          );
        }

        return next.value;
      };

      const cancelBody = async (reason: unknown): Promise<void> => {
        try {
          await reader.cancel(reason);
        } catch (error) {
          logger.warning('cancelling the stream of {artifactId} failed: {error}', {
            artifactId: request.artifactId,
            error,
          });
        }
      };

      try {
        if (!isStorageKey(request.artifactId) || !isStorageKey(request.stageKey)) {
          throw new Error(`zfs: ${request.artifactId} cannot name a received dataset`);
        }

        staging = ctx.keys.buildArtifactName(request.stageKey);

        const head = await readHead(readChunk);

        const beginRefusal = pickSendBeginRefusal(head);

        if (beginRefusal !== null) {
          throw new Error(`zfs: refused the stream of ${request.artifactId}: ${beginRefusal}`);
        }

        // a rerun starts from nothing
        await ctx.removeMount(ctx.buildCheckDir(request.stageKey));
        await ctx.removeArtifact(request.stageKey);

        await receiveInto(staging, request, prependChunk(head, readChunk, cancelBody));
      } catch (error) {
        ignoreRejection(cancelBody(error), 'a sender can leave cancellation pending');

        if (staging !== undefined) {
          await ctx.removeArtifact(request.stageKey);
        }

        throw error;
      } finally {
        reader.releaseLock();
      }

      logger.info('received the stream of {artifactId} into staging', {
        artifactId: request.artifactId,
      });
    },

    probeStaged: async (stageKey, artifactId) => {
      const staged = `${ctx.keys.buildArtifactName(stageKey)}/${artifactId}`;

      const entries = await ctx.listAll();

      return entries.some((entry) => entry.name === staged);
    },

    commit: (stageKey, artifactId) =>
      ctx.runSerial(async () => {
        requireArtifactPublication(stageKey, artifactId);

        const staged = `${ctx.keys.buildArtifactName(stageKey)}/${artifactId}`;
        const target = ctx.keys.buildArtifactName(artifactId);

        const entries = await ctx.listAll();

        const names = new Set(entries.map((entry) => entry.name));

        if (names.has(staged)) {
          await ctx.zfs.rename(staged, target);
        } else if (!names.has(target)) {
          throw new Error(`zfs: no received stream of ${artifactId} to commit`);
        }

        await ctx.setupMount(target, ctx.keys.buildArtifactDir(artifactId));
      }),
  };
}

function toEntryKind(stat: Readonly<Stats>): RootEntry['kind'] {
  if (stat.isFile()) {
    return 'file';
  }

  if (stat.isSymbolicLink()) {
    return 'symlink';
  }

  return stat.isDirectory() ? 'directory' : 'other';
}

async function readStreamChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
) {
  signal.throwIfAborted();

  const stopped = Promise.withResolvers<never>();

  const abort = (): void => {
    stopped.reject(signal.reason);
  };

  signal.addEventListener('abort', abort, { once: true });

  try {
    return await Promise.race([stopped.promise, reader.read()]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

// the first bytes of a body, up to the length of a begin record or its end
async function readHead(readChunk: () => Promise<Uint8Array | undefined>): Promise<Uint8Array> {
  const read: Uint8Array[] = [];
  let length = 0;

  while (length < SEND_RECORD_BYTES) {
    const chunk = await readChunk();

    if (chunk === undefined) {
      break;
    }

    read.push(chunk);

    length += chunk.byteLength;
  }

  return Buffer.concat(read);
}

// the head that was read, then the rest of the body
function prependChunk(
  head: Uint8Array,
  readChunk: () => Promise<Uint8Array | undefined>,
  cancelBody: (reason: unknown) => Promise<void>,
): ReadableStream<Uint8Array> {
  const state = { isHeadSent: false, isCancelled: false };

  return new ReadableStream<Uint8Array>({
    pull: async (controller) => {
      if (!state.isHeadSent) {
        state.isHeadSent = true;

        controller.enqueue(head);

        return;
      }

      const chunk = await readChunk();

      // a cancel ends the pending read, and the body never reached its end
      if (state.isCancelled) {
        return;
      }

      if (chunk === undefined) {
        controller.close();

        return;
      }

      controller.enqueue(chunk);
    },
    cancel: (reason: unknown) => {
      state.isCancelled = true;

      ignoreRejection(cancelBody(reason), 'a sender can leave cancellation pending');
    },
  });
}
