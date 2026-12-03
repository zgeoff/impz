import { onTestFinished } from 'bun:test';
import { createArtifactSets } from '../../imp-ops/artifact-sets/create-artifact-sets';
import type { ArtifactRepository } from '../../imp-ops/artifact-sets/types';
import { runPartHashes } from '../../vm/storage/artifacts/run-part-hashes';
import type { ArtifactService } from '../../vm/storage/artifacts/types';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { createTestArtifacts } from '../vm/create-test-artifacts';

interface HostOptions {
  readonly repositories?: Readonly<Partial<Record<'peer' | 'registry', ArtifactRepository>>>;

  // a backend that wraps the host's own, such as one that stops after a step
  readonly storage?: StorageBackend;
}

// One host's artifact stack with the sets on it. Each call makes a host of its own, so two calls
// that share a repository stand for two hosts that share a registry.
export async function createTestArtifactSets(options: Readonly<HostOptions> = {}) {
  const base = await createTestArtifacts();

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
      triggerSeal: () => {
        const sealing = stack.sealer.reconciler.reconcile(base.reconcilerContext);

        seals.add(sealing);
      },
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
