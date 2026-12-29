import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runCommand } from '@impz/process-bun';
import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { createSavedFiles } from '../../core/files/create-saved-files';
import { createTransactions } from '../../core/tables/create-transactions';
import type { FilesID } from '../../core/tables/types';
import { createImpdFileStorage } from '../../impd/create-impd-file-storage';
import { openHostDatabase } from '../../impd/open-host-database';
import { createXfsBackend } from '../../vm/storage/create-xfs-backend';
import { createDiskBudget } from '../../vm/storage/disk-budget';
import { isDiskFullError } from '../../vm/storage/disk-full-error';

const [dataDir, cut] = Bun.argv.slice(2);

invariant(dataDir !== undefined);

invariant(
  cut === 'staged' ||
    cut === 'before-rename' ||
    cut === 'after-rename' ||
    cut === 'published' ||
    cut === 'reuse-sealing',
);

function now(): number {
  return 1_750_000_000_000;
}

const db = await openHostDatabase(join(dataDir, 'arrival.sqlite'), now);

const backend = createXfsBackend({ dataDir, now, run: runCommand });
const budget = createDiskBudget({ storage: backend, reserveBytes: 0 });
const transactions = createTransactions(db);

const saved = createSavedFiles({
  transactions,
  storage: createImpdFileStorage({
    dataDir,
    run: runCommand,
    storage: {
      ...backend,
      renameArtifact: async (from, to) => {
        if (cut === 'before-rename') {
          process.kill(process.pid, 'SIGKILL');
        }

        await backend.renameArtifact(from, to);

        if (cut === 'after-rename') {
          process.kill(process.pid, 'SIGKILL');
        }
      },
    },
  }),
  now,
  gate: { join: (work) => work() },
  withGrowingRoom: budget.withGrowingRoom,
  checkRoom: budget.checkRoom,
  isDiskFull: isDiskFullError,
  seal: () => {
    if (cut === 'reuse-sealing') {
      process.kill(process.pid, 'SIGKILL');
    }

    return Promise.resolve();
  },
  sweep: () => Promise.resolve({ kept: [], removed: [] }),
  readDiskUse: () =>
    Promise.resolve({ room: { freeBytes: 0, totalBytes: 0, reservedBytes: 0 }, imps: null }),
});

const holds = saved.openHolds('test-files');
const id = toTagged<FilesID>('f-cut');
const hold = { holder: holds.buildHolder('cut') };

const result = await saved.files.createFiles(
  {
    id,
    kind: 'image',
    hold,
    roomBytes: 0,
  },
  async (paths) => {
    await writeFile(paths.disk, 'disk');

    if (cut === 'staged') {
      process.kill(process.pid, 'SIGKILL');
    }
  },
);

if (cut === 'published' && 'id' in result) {
  process.kill(process.pid, 'SIGKILL');
}

if (cut === 'reuse-sealing') {
  invariant('id' in result);

  await transactions.transact((trx) => saved.files.dropFiles(trx, hold));

  await saved.files.createFiles(
    { id, kind: 'image', digest: 'sha256:expected', hold, roomBytes: 0 },
    () => {
      throw new Error('The existing disk must not be written again.');
    },
  );
}

throw new Error(`Missed the cut ${cut}: ${JSON.stringify(result)}`);
