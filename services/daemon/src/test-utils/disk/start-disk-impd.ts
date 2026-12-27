import { join } from 'node:path';
import { openSharedDatabase } from '@impz/testing/stand-in/platform/open-shared-database';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { createFixtureStorage } from './create-fixture-storage';
import type { Resource } from './types';

export async function startDiskImpd(
  stack: AsyncDisposableStack,
  resource: Readonly<Resource>,
  killBeforeMount = false,
) {
  const backend = createFixtureStorage(resource, undefined, killBeforeMount);

  const daemon = await startTestImpd(stack, {
    dataDir: resource.directory,
    openDatabase: (now) => openSharedDatabase(join(resource.directory, 'daemon.sqlite'), now),
    createStorage: () => backend,
  });

  return daemon.impd.disk;
}
