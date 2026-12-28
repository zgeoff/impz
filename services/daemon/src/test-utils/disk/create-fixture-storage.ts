import { readFileSync } from 'node:fs';
import { copyFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createStreamRunner, runCommand } from '@impz/process-bun';
import type { CommandRunner } from '../../platform/process/command-runner';
import { writeToDisk } from '../../platform/process/write-file-durably';
import { createXfsBackend } from '../../vm/storage/create-xfs-backend';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { createZfsBackend } from '../../vm/storage/zfs/zfs-backend';
import { WORK_ID } from './constants';
import { createPoolRunner } from './create-pool-runner';
import type { Resource } from './types';

export function createFixtureStorage(
  resource: Readonly<Resource>,
  run: CommandRunner = resource.kind === 'stub-zfs' ? createPoolRunner(resource) : runCommand,
  cut?: string,
  flush = writeToDisk,
): StorageBackend {
  if (resource.root !== null) {
    return createZfsBackend({
      dataDir: resource.dataDir,
      root: resource.root,
      ...(resource.kind === 'stub-zfs' && {
        readModuleVersion: () => '2.4.4',
        readMounts: () => readFileSync(join(resource.directory, 'mounts'), 'utf8'),
      }),
      run: async (argv, options) => {
        const result = await run(argv, options);

        const isCloned = cut === 'cloned' && argv[1] === 'clone';

        const isSaved =
          cut === 'saved' &&
          argv[1] === 'rename' &&
          argv.at(-1)?.endsWith(`/old-${WORK_ID}`) === true;

        if ((isCloned || isSaved) && result.exitCode === 0) {
          process.kill(process.pid, 'SIGKILL');
        }

        return result;
      },
      writeToDisk: (paths) => {
        flush(paths);

        return Promise.resolve();
      },
      streams: createStreamRunner(),
      isUiomoveBugAllowed: true,
    });
  }

  return createXfsBackend({
    dataDir: resource.dataDir,
    now: Date.now,
    writeToDisk: (paths) => {
      flush(paths);

      if (cut === 'saved' && paths.includes(join(resource.dataDir, 'staging', `old-${WORK_ID}`))) {
        process.kill(process.pid, 'SIGKILL');
      }
    },
    run,
    ...(resource.kind === 'stand-in' && { cloneFile: copyFile }),
  });
}
