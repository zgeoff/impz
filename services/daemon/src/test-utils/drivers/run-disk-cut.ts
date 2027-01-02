import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runCommand, runStreamed } from '@impz/process-bun';
import { buildTimeSortedIds } from '@impz/shared/test-utils/build-time-sorted-ids';
import { openSharedDatabase } from '@impz/testing/stand-in/platform/open-shared-database';
import { systemClock, toTagged } from '@zgeoff/std';
import { loadConfig } from '../../config';
import type { StageMark } from '../../core/drivers/disk/types';
import { readLiveStorage } from '../../core/files/read-live-storage';
import { createImpdDisk } from '../../impd/create-impd-disk';
import { createFixtureStorage } from './create-fixture-storage';
import { DISK_CALLS } from './disk-calls';
import { DiskCallSchema, ResourceSchema } from './types';
import type { DiskCut } from './types';

const resource = ResourceSchema.parse(JSON.parse(process.argv[2] ?? ''));
const call = DiskCallSchema.parse(process.argv[3]);
const isUnit = resource.kind === 'stand-in' || resource.kind === 'stub-zfs';
const storage = createFixtureStorage(resource, undefined, visit);
let starts = 0;

const driver = await startDriver();

visit('before');

const automaticStarts = starts;

const result = await DISK_CALLS[call](driver, toTagged<StageMark>(process.argv[5] ?? ''));

const observation =
  call === 'start' && isUnit ? { explicitStarts: starts - automaticStarts } : result;

visit('after', observation);
throw new Error(`did not reach ${process.argv[4]}`);

function visit(moment: DiskCut, value?: unknown) {
  if (moment === process.argv[4]) {
    writeFileSync(join(resource.directory, 'cut'), JSON.stringify({ call, moment, value }), {
      flag: 'wx',
    });

    process.kill(process.pid, 'SIGKILL');
  }
}

async function startDriver() {
  if (call === 'start' || !isUnit) {
    const daemon = await import('./start-disk-impd');

    const stack = new AsyncDisposableStack();

    if (!isUnit) {
      return daemon.startDiskImpd(stack, resource, storage);
    }

    return daemon.startDiskImpd(stack, resource, {
      ...storage,
      start: async (live) => {
        await storage.start(live);

        starts += 1;
      },
    });
  }

  const config = loadConfig({ IMP_DATA_DIR: resource.directory });

  const disk = createImpdDisk(
    config,
    {
      storage,
      clock: systemClock,
      openDatabase: openSharedDatabase,
      operationIds: buildTimeSortedIds(),
      fetch,
      runCommand,
      runStreamed,
      spawn: Bun.spawn,
      spawnSync: Bun.spawnSync,
    },
    () => false,
  );

  const db = await openSharedDatabase(join(resource.directory, 'daemon.sqlite'));
  const live = await readLiveStorage(db);

  await disk.storage.start(live);

  return disk;
}
