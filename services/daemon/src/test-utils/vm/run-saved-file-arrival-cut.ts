import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runCommand } from '@impz/process-bun';
import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { createSavedFiles } from '../../core/files/create-saved-files';
import { readLiveStorage } from '../../core/files/read-live-storage';
import { createTransactions } from '../../core/tables/create-transactions';
import type { FilesID } from '../../core/tables/types';
import { createImpdFileStorage } from '../../impd/create-impd-file-storage';
import { openHostDatabase } from '../../impd/open-host-database';
import type { CommandOptions } from '../../platform/process/command-runner';
import { createXfsBackend } from '../../vm/storage/create-xfs-backend';
import { createDiskBudget } from '../../vm/storage/disk-budget';
import { isDiskFullError } from '../../vm/storage/disk-full-error';
import { createFixtureStorage } from '../disk/create-fixture-storage';

const [dataDir, cut, root, form = 'stream'] = Bun.argv.slice(2);

invariant(dataDir !== undefined);
invariant(form === 'stream' || form === 'write');

invariant(
  cut === 'staged' ||
    cut === 'before-rename' ||
    cut === 'in-rename' ||
    cut === 'after-rename' ||
    cut === 'published' ||
    cut === 'reuse-sealing',
);

function now(): number {
  return 1_750_000_000_000;
}

const db = await openHostDatabase(join(dataDir, 'arrival.sqlite'), now);

let isSourceSaved = false;

async function run(argv: readonly string[], options?: Readonly<CommandOptions>) {
  const isPublication =
    isSourceSaved &&
    argv[0] === 'zfs' &&
    argv[1] === 'rename' &&
    argv[3]?.startsWith(`${root}/artifacts/saved-`) === true;

  if (isPublication && cut === 'before-rename') {
    process.kill(process.pid, 'SIGKILL');
  }

  const running = runCommand(argv, options);

  // The command has started, and goes on without this process.
  if (isPublication && cut === 'in-rename') {
    process.kill(process.pid, 'SIGKILL');
  }

  const result = await running;

  if (isPublication && result.exitCode === 0 && cut === 'after-rename') {
    process.kill(process.pid, 'SIGKILL');
  }

  return result;
}

const backend =
  root === undefined
    ? createXfsBackend({ dataDir, now, run: runCommand })
    : createFixtureStorage({ dataDir, directory: dataDir, kind: 'zfs', root }, run);

if (root !== undefined) {
  const live = await readLiveStorage(db);

  await backend.start(live);
}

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
        if (root === undefined && cut === 'before-rename') {
          process.kill(process.pid, 'SIGKILL');
        }

        await backend.renameArtifact(from, to);

        if (root === undefined && cut === 'after-rename') {
          process.kill(process.pid, 'SIGKILL');
        }
      },
    },
  }),
  now,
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
const sourceID = toTagged<FilesID>('f-source');
const streams = saved.files.streams;

if (streams !== null) {
  const source = await saved.files.createFiles(
    { id: sourceID, kind: 'image', hold: { holder: holds.buildHolder('source') }, roomBytes: 4096 },
    (paths) => writeFile(paths.disk, 'disk'),
  );

  invariant('id' in source, JSON.stringify(source));

  isSourceSaved = true;
}

const result = await saved.files.createFiles(
  {
    id,
    kind: 'image',
    hold,
    roomBytes: 0,
  },
  async (paths) => {
    if (streams === null || form === 'write') {
      await writeFile(paths.disk, 'disk');
    } else {
      invariant(paths.receive);

      const sent = await streams.open(sourceID);

      await paths.receive(sent.body, { maxBytes: sent.maxBytes, diskBytes: 4 });
    }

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
