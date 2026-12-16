import { onTestFinished } from 'bun:test';
import { closeSync, ftruncateSync, openSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { runCommand } from '@impz/process-bun';
import { createArtifactSets } from '../../imp-ops/artifact-sets/create-artifact-sets';
import type { PeerCall, PeerTarget } from '../../imp-ops/artifact-sets/create-peer-repository';
import type { ArtifactRepository } from '../../imp-ops/artifact-sets/types';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import type { RunPartHashes } from '../../vm/storage/artifacts/run-part-hashes';
import { runPartHashes } from '../../vm/storage/artifacts/run-part-hashes';
import type { ArtifactService, Tag } from '../../vm/storage/artifacts/types';
import { buildSleepStageKey } from '../../vm/storage/build-sleep-stage-key';
import type { DiskBudget } from '../../vm/storage/disk-budget';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { createTestArtifacts } from '../vm/create-test-artifacts';

interface HostOptions {
  readonly repositories?: Readonly<{ registry?: ArtifactRepository }>;

  // reads another host's store, as a fetch of a set that a peer sent does
  readonly connectPeer?: (target: PeerTarget) => ArtifactRepository;

  // the address and plaintext ticket of a send that a peer holds; a host that reads no peer has none
  readonly readPeerCall?: (ticketId: string) => Promise<PeerCall>;

  // the room that a fetch holds before it stages a file; a task runs at once by default
  readonly diskBudget?: Pick<DiskBudget, 'withRoom'>;

  // runs each transaction of the host's operations, so a test can stop the host between steps
  readonly withTransaction?: <T>(run: (trx: ImpTransaction) => Promise<T>) => Promise<T>;

  // wakes the seal reconciler; a call runs a seal pass at once by default
  readonly triggerSeal?: () => void;

  // a backend that wraps the host's own, such as one that stops after a step
  readonly storage?: StorageBackend;

  // the hash that a publish runs on a part, such as one that counts its calls
  readonly hashParts?: RunPartHashes;
}

// a file of this length with these bytes at these offsets, and holes everywhere else
interface SparseBytes {
  readonly sizeBytes: number;
  readonly extents: readonly { readonly offset: number; readonly bytes: Uint8Array }[];
}

interface SleepFiles {
  readonly vmstate: string | Uint8Array;
  readonly mem: string | Uint8Array | SparseBytes;
}

interface SetsOptions extends HostOptions {
  // the backend that the host stores its files on, in place of the XFS one
  readonly buildStorage?: (dataDir: string) => StorageBackend;

  // the folder that holds the data directory, such as a small real filesystem
  readonly parentDir?: string;
}

// One host's artifact stack with the sets on it. Each call makes a host of its own, so two calls
// that share a repository stand for two hosts that share a registry.
export async function createTestArtifactSets(options: Readonly<SetsOptions> = {}) {
  const baseOptions = {
    ...(options.parentDir !== undefined && { parentDir: options.parentDir }),
    ...(options.buildStorage !== undefined && { buildStorage: options.buildStorage }),
  };

  const seals = new Set<Promise<unknown>>();

  // a seal that a test left running must end before the test's database closes. Bun runs the
  // finish callbacks in the order they were added, so this one comes before the base's.
  onTestFinished(async () => {
    await Promise.allSettled(seals);
  });

  const base = await createTestArtifacts(baseOptions);

  // each build stands for one impd process over the same database and files
  const createHost = (hostOptions: Readonly<HostOptions> = options) => {
    const late: { artifacts: ArtifactService | null } = { artifacts: null };
    const storage = hostOptions.storage ?? base.storage;

    const sets = createArtifactSets({
      db: base.db,
      storage,
      now: base.clock.now,
      hashParts:
        hostOptions.hashParts ?? ((paths, signal) => runPartHashes(paths, signal, runCommand)),
      diskBudget: hostOptions.diskBudget ?? { withRoom: (_bytes, task) => task() },
      findRunner: () => stack.runner,
      findArtifacts: () => {
        if (late.artifacts === null) {
          throw new Error('the artifact service is not built');
        }

        return late.artifacts;
      },
      repositories: hostOptions.repositories ?? {},
      connectPeer:
        hostOptions.connectPeer ??
        (() => {
          throw new Error('this host reads no peer');
        }),
      readPeerCall:
        hostOptions.readPeerCall ??
        options.readPeerCall ??
        (() => Promise.reject(new Error('this host reads no peer'))),
    });

    const stack = base.createStack({
      storage,
      definitions: sets.definitions,
      ...(hostOptions.withTransaction !== undefined && {
        withTransaction: hostOptions.withTransaction,
      }),
      triggerSeal:
        hostOptions.triggerSeal ??
        (() => {
          const sealing = stack.sealer.reconciler.reconcile(base.reconcilerContext);

          seals.add(sealing);
        }),
    });

    late.artifacts = stack.artifacts;

    return { sets, artifacts: stack.artifacts, runner: stack.runner };
  };

  const host = createHost();

  return {
    ...base,
    ...host,
    createHost,

    // a sleep artifact with the two parts that a real sleep has
    createSleep: async (impId: string, files: Readonly<SleepFiles>, tag?: Tag) => {
      const operationId = Bun.randomUUIDv7();
      const stageKey = buildSleepStageKey(impId, operationId);

      const directory = await base.storage.openStage(stageKey);

      writeFileSync(join(directory, 'vmstate'), files.vmstate);
      writeMemory(join(directory, 'mem'), files.mem);

      return host.artifacts.commitStaged({
        kind: 'sleep',
        origin: { impId },
        operationId,
        stageKey,
        parts: ['vmstate', 'mem'],
        meta: {},
        ...(tag !== undefined && { tag }),
      });
    },

    createImage: async (impId: string, content: string, tagName?: string, parentId?: string) => {
      await base.seed.impDisk(impId, content);

      const result = await host.artifacts.createArtifact({
        kind: 'image',
        origin: null,
        source: { kind: 'imp-disk', impId },
        holder: 'pin:test',
        ...(tagName !== undefined && { tag: { scope: 'images', name: tagName } }),
        ...(parentId !== undefined && { parentId }),
      });

      return base.requireCreated(result);
    },
  };
}

function writeMemory(path: string, mem: SleepFiles['mem']): void {
  if (typeof mem === 'string' || mem instanceof Uint8Array) {
    writeFileSync(path, mem);

    return;
  }

  const fd = openSync(path, 'w');

  for (const extent of mem.extents) {
    writeSync(fd, extent.bytes, 0, extent.bytes.length, extent.offset);
  }

  ftruncateSync(fd, mem.sizeBytes);
  closeSync(fd);
}
