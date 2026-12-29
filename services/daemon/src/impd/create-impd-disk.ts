import type { Config } from '../config';
import { createDiskDriver } from '../drivers/disk/create-disk-driver';
import { createStorageBackend } from '../vm/storage/create-storage-backend';
import type { ImpdBoundaries } from './impd-deps';
import { recoverSavedFilePaths } from './recover-saved-file-paths';

export function createImpdDisk(
  config: Config,
  boundaries: Readonly<ImpdBoundaries>,
  isKernelOopsed: () => boolean,
) {
  const backend =
    boundaries.storage ??
    createStorageBackend(config, {
      now: boundaries.clock.now,
      run: boundaries.runCommand,
      streams: boundaries.createStreamRunner(),
      zfs: { isKernelOopsed },
    });

  return createDiskDriver(
    {
      ...backend,
      start: async (live) => {
        await recoverSavedFilePaths(config.dataDir, boundaries.runCommand);

        await backend.start(live);
      },
    },
    boundaries.runCommand,
  );
}
