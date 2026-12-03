import { onTestFinished } from 'bun:test';
import { createArtifactSets } from '../../imp-ops/artifact-sets/create-artifact-sets';
import type { ArtifactRepository, ArtifactRepositoryKind } from '../../imp-ops/artifact-sets/types';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { runPartHashes } from '../../vm/storage/artifacts/run-part-hashes';
import type { ArtifactService } from '../../vm/storage/artifacts/types';
import type { DiskBudget } from '../../vm/storage/disk-budget';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { createTestArtifacts } from '../vm/create-test-artifacts';

interface HostOptions {
  readonly repositories?: Readonly<Partial<Record<ArtifactRepositoryKind, ArtifactRepository>>>;

  // the room that a fetch holds before it stages a file; a task runs at once by default
  readonly diskBudget?: Pick<DiskBudget, 'withRoom'>;

  // runs each transaction of the host's operations, so a test can stop the host between steps
  readonly withTransaction?: <T>(run: (trx: ImpTransaction) => Promise<T>) => Promise<T>;

  // wakes the seal reconciler; a call runs a seal pass at once by default
  readonly triggerSeal?: () => void;

  // a backend that wraps the host's own, such as one that stops after a step
  readonly storage?: StorageBackend;
}

interface SetsOptions extends HostOptions {
  // the folder that holds the data directory, such as a small real filesystem
  readonly parentDir?: string;
}

// One host's artifact stack with the sets on it. Each call makes a host of its own, so two calls
// that share a repository stand for two hosts that share a registry.
export async function createTestArtifactSets(options: Readonly<SetsOptions> = {}) {
  const baseOptions = options.parentDir === undefined ? {} : { parentDir: options.parentDir };

  const base = await createTestArtifacts(baseOptions);

  const seals = new Set<Promise<unknown>>();

  // a seal that a test left running must end before the test's database closes
  onTestFinished(async () => {
    await Promise.allSettled(seals);
  });

  // each build stands for one impd process over the same database and files
  const createHost = (hostOptions: Readonly<HostOptions> = options) => {
    const late: { artifacts: ArtifactService | null } = { artifacts: null };
    const storage = hostOptions.storage ?? base.storage;

    const sets = createArtifactSets({
      db: base.db,
      storage,
      now: base.clock.now,
      hashParts: runPartHashes,
      diskBudget: hostOptions.diskBudget ?? { withRoom: (_bytes, task) => task() },
      findRunner: () => stack.runner,
      findArtifacts: () => {
        if (late.artifacts === null) {
          throw new Error('the artifact service is not built');
        }

        return late.artifacts;
      },
      repositories: hostOptions.repositories ?? {},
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
