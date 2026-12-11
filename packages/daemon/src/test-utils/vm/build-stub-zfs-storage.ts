import { existsSync, writeFileSync } from 'node:fs';
import { $ } from 'bun';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { createZfsBackend } from '../../vm/storage/zfs/zfs-backend';
import { buildStubZfs } from './build-stub-zfs';
import type { StubZfs } from './build-stub-zfs';

export function buildStubZfsStorage(
  root: string,

  options: Readonly<{ moduleVersion?: string; isUiomoveBugAllowed?: boolean }> = {},
) {
  const moduleVersion = options.moduleVersion ?? '2.4.4';
  const made: { pool: StubZfs | null } = { pool: null };

  // An impd that restarts makes its storage again on the same pool, as a real restart finds its
  // datasets where it left them.
  const createStorage = (dataDir: string): StorageBackend => {
    const zfs = made.pool ?? buildStubZfs({ root, rootDir: dataDir });

    zfs.restart();

    made.pool = zfs;

    const backend = createZfsBackend({
      dataDir,
      root,
      run: zfs.run,
      streams: zfs.streams,
      readMounts: zfs.readMounts,
      readModuleVersion: () => moduleVersion,
      isUiomoveBugAllowed: options.isUiomoveBugAllowed === true,
    });

    const writeDisk = (impId: string) => {
      const disk = backend.resolveImpPaths(impId).disk;

      if (!existsSync(disk)) {
        writeFileSync(disk, 'disk');
      }
    };

    return {
      ...backend,

      // a real clone carries the disk's file into the artifact, which the fake's clone leaves empty
      captureArtifactDisk: async (key, impId) => {
        const bytes = await backend.captureArtifactDisk(key, impId);
        const part = await backend.openPart(key, 'disk');

        // cp keeps the disk's holes, which Bun's copy fills with zeros on a tmpfs
        if (!existsSync(part)) {
          await $`cp --sparse=always ${backend.resolveImpPaths(impId).disk} ${part}`.quiet();
        }

        return bytes;
      },
      receiveMoveSnapshots: async (impId, steps, readStep, buildId) => {
        const received = await backend.receiveMoveSnapshots(impId, steps, readStep, buildId);

        writeDisk(impId);

        return received;
      },
    };
  };

  const readPool = (): StubZfs => {
    if (made.pool === null) {
      throw new Error('no pool: the storage was never made');
    }

    return made.pool;
  };

  return { createStorage, readPool };
}
