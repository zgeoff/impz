import { onTestFinished } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineOperation, queueOperation } from '@impz/durable';
import { runCommand } from '@impz/process-bun';
import { openSharedDatabase } from '@impz/testing/stand-in/platform/open-shared-database';
import invariant from 'tiny-invariant';
import { createDiskDriver } from '../../drivers/disk/create-disk-driver';
import type { CommandRunner } from '../../platform/process/command-runner';
import { readLiveStorage } from '../../vm/storage/read-live-storage';
import { createZfsTestDataset } from '../vm/create-zfs-test-dataset';
import { readZfsTestPool } from '../vm/read-zfs-test-pool';
import { WORK_ID } from './constants';
import { createFixtureStorage } from './create-fixture-storage';
import { createPoolRunner } from './create-pool-runner';
import { createStubPool } from './create-stub-pool';
import type { DiskFixture } from './types';

export async function createDiskResource(kind: DiskFixture) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const directory = await mkdtemp(join(tmpdir(), 'disk-impd-'));

  stack.defer(() => rm(directory, { recursive: true, force: true }));

  const resource = { ...(await createResource(stack, kind)), kind, directory };

  createStubPool(resource, stack);

  const command = kind === 'stub-zfs' ? createPoolRunner(resource) : runCommand;

  return { stack, resource, command };
}

export async function createDiskFixture(kind: DiskFixture) {
  const fixture = await createDiskResource(kind);

  const stack = fixture.stack;
  const resource = fixture.resource;
  const command = fixture.command;
  const directory = resource.directory;
  const run: { command: CommandRunner } = { command };

  const driver = createDiskDriver(
    createFixtureStorage(resource, (...args) => run.command(...args)),
    runCommand,
  );

  stack.defer(driver.storage.stop);

  const db = await openSharedDatabase(join(directory, 'daemon.sqlite'));

  try {
    const definition = defineOperation({
      kind: 'fixture-capture',
      parseParams: () => ({}),
      steps: { capture: { onRestart: 'fail', run: () => Promise.resolve({}) } },
    });

    await db.transaction().execute((trx) =>
      queueOperation(
        trx,
        definition,
        {
          principal: 'impd',
          targetId: null,
          params: {},
          parentId: null,
          retryKey: null,
          now: Date.now(),
        },
        { next: () => WORK_ID },
      ),
    );

    const live = await readLiveStorage(db);

    await driver.storage.start(live);
  } finally {
    await db.destroy();
  }

  return {
    driver,
    resource,
    command,
    stack,
    setCommand: (runner: CommandRunner) => {
      run.command = runner;
    },
  };
}

async function createResource(stack: AsyncDisposableStack, kind: DiskFixture) {
  if (kind === 'zfs') {
    const pool = readZfsTestPool();

    invariant(pool);

    return createZfsTestDataset(stack, pool);
  }

  const parent = kind === 'xfs' ? process.env['IMP_TEST_SMALL_FS'] : tmpdir();

  invariant(parent !== undefined && parent !== '');

  const dataDir = await mkdtemp(join(parent, 'disk-driver-'));

  stack.defer(() => rm(dataDir, { recursive: true, force: true }));

  return { dataDir, root: kind === 'stub-zfs' ? 'tank/disk' : null };
}
