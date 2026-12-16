import { copyFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ArtifactRepository } from '../../imp-ops/artifact-sets/types';
import { buildArtifactsDir } from '../../vm/storage/build-imp-paths';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { createZfsBackend } from '../../vm/storage/zfs/zfs-backend';
import { buildStubZfs } from '../vm/build-stub-zfs';
import { createTestArtifactSets } from './create-test-artifact-sets';

// Two hosts that share a registry. The source stores its files on the named backend, and the
// target on XFS. Its `host` is the source's host to publish from and capture on.
export async function createTestBackendSets(backend: 'xfs' | 'zfs', registry: ArtifactRepository) {
  const repositories = { registry };

  const source = await createTestArtifactSets({
    repositories,
    ...(backend === 'zfs' && { buildStorage: createZfsStorage }),
  });

  const target = await createTestArtifactSets({ repositories });

  if (backend === 'xfs') {
    return { source, target, host: source };
  }

  await source.storage.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  // the fake's clone carries no files, so the capture copies the imp's disk in as a clone would
  const captureStorage: StorageBackend = {
    ...source.storage,
    captureArtifactDisk: async (key, impId) => {
      const bytes = await source.storage.captureArtifactDisk(key, impId);

      copyFileSync(
        source.storage.resolveImpPaths(impId).disk,
        join(buildArtifactsDir(source.dataDir), key, 'rootfs.ext4'),
      );

      return bytes;
    },
  };

  return { source, target, host: source.createHost({ repositories, storage: captureStorage }) };
}

function createZfsStorage(dataDir: string) {
  const fake = buildStubZfs({ root: 'tank/imp', rootDir: dataDir });

  return createZfsBackend({
    dataDir,
    root: 'tank/imp',
    run: fake.run,
    streams: fake.streams,
    readMounts: fake.readMounts,
    readModuleVersion: () => '2.4.4',
  });
}
