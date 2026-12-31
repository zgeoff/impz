import { expect, onTestFinished, test } from 'bun:test';
import { mkdirSync, renameSync, rmSync, statSync, truncateSync } from 'node:fs';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { openDatabaseFile } from '@impz/testing/stand-in/platform/open-database-file';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import invariant from 'tiny-invariant';
import { readImpById } from '../../../platform/db/list-imps';
import type { ImpDatabase } from '../../../platform/db/open-database';
import { getStubPid } from '../../../test-utils/imps/get-stub-pid';
import { readLoggedEvents } from '../../../test-utils/platform/read-logged-events';
import { seedOperation } from '../../../test-utils/platform/seed-operation';
import { readSleepMeta } from '../../../test-utils/vm/read-sleep-meta';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const copy: { db?: ImpDatabase } = {};

  const harness = await startTestImpd(stack, { wrapDatabase: (db) => copy.db ?? db });

  // starts impd again on an older copy of its database, beside the disks as they are
  const restartOnCopy = async (bytes: Uint8Array) => {
    const path = `${harness.dataDir}/copy.sqlite`;

    await Bun.write(path, bytes);

    const restored = await openDatabaseFile(path, harness.now);

    stack.defer(() => restored.destroy());

    copy.db = restored;

    await harness.restartImpd();

    return restored;
  };

  await harness.createTestImage('ubuntu');

  const name = 'alder';

  const created = await createReadyImp(harness.client, { name, diskMib: 2048 });

  const id = created.id;
  const disk = harness.storage.resolveImpPaths(id).disk;

  const read = async () => {
    const imp = await readImpById(harness.db, id);

    invariant(imp);

    return imp;
  };

  return Object.assign(harness, { name, id, disk, read, restartOnCopy });
}

test.each([
  { state: 'running', actual: 3072, pending: true },
  { state: 'stopped', actual: 1024, pending: false },
  { state: 'sleeping', actual: 3072, pending: true },
  { state: 'sleeping', actual: 1024, pending: false },
])('it measures a $state disk at $actual MiB without a resize event', async (row) => {
  const ctx = await setupTest();

  const target = { name: ctx.name };

  if (row.state === 'sleeping') {
    await ctx.client.imps.sleep(target);
  } else if (row.state === 'stopped') {
    await ctx.client.imps.stop(target);
  }

  const before = await ctx.read();
  const memory = await readSleepMeta(ctx.db, ctx.id);
  const head = await ctx.db.log.readHead();

  const bytes = row.actual * 1024 ** 2;

  truncateSync(ctx.disk, bytes);

  await ctx.restartImpd();

  const after = await ctx.read();
  const saved = await readSleepMeta(ctx.db, ctx.id);
  const events = await readLoggedEvents(ctx.db, head);

  expect(after).toMatchObject({
    state: row.state,
    vmId: before.vmId,
    diskBytes: bytes,
    isDiskGrowPending: row.pending,
    awakeSince: before.awakeSince,
    sleptAt: before.sleptAt,
  });

  expect(saved).toStrictEqual(memory);

  expect(
    events.some((event) => event.ev === 'ImpChanged' && event.reason === 'resized'),
  ).toBeFalse();

  expect(ctx.logs).toContainEqual(
    expect.toInclude(
      [
        'disk measures',
        String(bytes),
        'bytes, previously recorded as',
        String(before.diskBytes),
      ].join(' '),
    ),
  );

  if (row.state === 'sleeping' && row.pending) {
    await ctx.client.imps.wake(target);

    const awake = await ctx.read();

    expect(awake.isDiskGrowPending).toBeFalse();
    expect(ctx.fake.grows).toStrictEqual([{ disk: ctx.disk, diskBytes: bytes }]);
  }
});

test('it writes the size of a disk that differs from its row, with a database from before a growth', async () => {
  const ctx = await setupTest();

  await ctx.client.imps.stop({ name: ctx.name });

  const bytes = ctx.db.sqlite.serialize();

  await ctx.client.imps.resizeDisk({ name: ctx.name, diskMib: 3072 });

  const restored = await ctx.restartOnCopy(bytes);
  const after = await readImpById(restored, ctx.id);

  expect({ row: after?.diskBytes, disk: statSync(ctx.disk).size }).toStrictEqual({
    row: 3072 * 1024 ** 2,
    disk: 3072 * 1024 ** 2,
  });
});

test('it writes the size of a disk that differs from its row, with a database from before a restore', async () => {
  const ctx = await setupTest();

  await ctx.client.imps.stop({ name: ctx.name });
  await ctx.client.checkpoints.create({ name: ctx.name, label: 'small' });
  await ctx.client.imps.resizeDisk({ name: ctx.name, diskMib: 3072 });

  const bytes = ctx.db.sqlite.serialize();

  await ctx.client.checkpoints.restore({ name: ctx.name, checkpoint: 'small' });

  const restored = await ctx.restartOnCopy(bytes);
  const after = await readImpById(restored, ctx.id);

  expect({ row: after?.diskBytes, disk: statSync(ctx.disk).size }).toStrictEqual({
    row: 2048 * 1024 ** 2,
    disk: 2048 * 1024 ** 2,
  });
});

test('it keeps a pending fit when a sleeping disk measures smaller than the stored size', async () => {
  const ctx = await setupTest();

  await ctx.client.imps.sleep({ name: ctx.name });
  await ctx.client.imps.resizeDisk({ name: ctx.name, diskMib: 3072 });

  truncateSync(ctx.disk, 2 * 1024 ** 3);

  await ctx.restartImpd();

  const row = await ctx.read();

  expect(row).toMatchObject({
    state: 'sleeping',
    diskBytes: 2 * 1024 ** 3,
    isDiskGrowPending: true,
  });
});

test('it leaves the disk of a parked operation to its owner', async () => {
  const ctx = await setupTest();

  await ctx.client.imps.stop({ name: ctx.name });

  await seedOperation(ctx.db, {
    kind: 'example.io',
    params: {},
    targetId: ctx.id,
    state: 'queued',
    nowMs: ctx.now(),
  });

  truncateSync(ctx.disk, 3 * 1024 ** 3);

  await ctx.restartImpd();

  const row = await ctx.read();

  expect(row).toMatchObject({
    state: 'stopped',
    diskBytes: 2 * 1024 ** 3,
    isDiskGrowPending: false,
  });

  expect(ctx.impd.governed.operations.listParked()).toHaveLength(1);
});

test.each(['running', 'sleeping', 'stopped'])(
  'it records a missing disk on a %s imp and retains any surviving handle',
  async (state) => {
    const ctx = await setupTest();

    if (state === 'stopped') {
      await ctx.client.imps.stop({ name: ctx.name });
    }

    if (state === 'sleeping') {
      await ctx.client.imps.sleep({ name: ctx.name });
    }

    const before = await ctx.read();

    rmSync(ctx.disk);

    const head = await ctx.db.log.readHead();

    await ctx.restartImpd();
    await ctx.restartImpd();

    const row = await ctx.read();

    expect(row).toMatchObject({ state: 'error', error: 'The disk is missing.', vmId: before.vmId });

    const log = await readLoggedEvents(ctx.db, head);

    expect(
      log.filter((event) => event.ev === 'ImpChanged' && event.reason === 'failed'),
    ).toHaveLength(1);

    if (state === 'running') {
      expect(ctx.fake.alive.has(getStubPid(ctx.fake, before))).toBeTrue();
    }
  },
);

test('it keeps a row unchanged on an uncertain measurement and corrects it on a later start', async () => {
  const ctx = await setupTest();

  await ctx.client.imps.stop({ name: ctx.name });

  const before = await ctx.read();

  const copy = `${ctx.disk}.saved`;

  renameSync(ctx.disk, copy);
  mkdirSync(ctx.disk);

  await ctx.restartImpd();

  const after = await ctx.read();

  expect(after).toStrictEqual(before);
  expect(ctx.logs).toContainEqual(expect.toInclude('cannot measure the disk'));

  rmSync(ctx.disk, { recursive: true });
  truncateSync(copy, 3 * 1024 ** 3);
  renameSync(copy, ctx.disk);

  await ctx.restartImpd();

  const done = await ctx.read();

  expect(done).toMatchObject({
    state: 'stopped',
    diskBytes: 3 * 1024 ** 3,
    isDiskGrowPending: true,
  });
});

test.each(['empty', 'missing'])(
  'it reports a disk as %s once and keeps a valid public size on repeated growth',
  async (condition) => {
    const ctx = await setupTest();

    const name = ctx.name;

    await ctx.client.imps.stop({ name });

    if (condition === 'empty') {
      truncateSync(ctx.disk, 0);
    } else {
      rmSync(ctx.disk);
    }

    const head = await ctx.db.log.readHead();

    await ctx.restartImpd();

    const error = `The disk is ${condition}.`;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(ctx.client.imps.resizeDisk({ name, diskMib: 3072 })).rejects.toMatchObject({
        code: 'INTERNAL_SERVER_ERROR',
        message: error,
      });
    }

    const row = await ctx.read();

    expect(row).toMatchObject({ state: 'error', error, diskBytes: 2 * 1024 ** 3 });

    const current = await ctx.client.imps.get({ name });
    const list = await ctx.client.imps.list({});

    expect(current.diskMib).toBe(2048);
    expect(list).toContainEqual(current);

    const events = await readLoggedEvents(ctx.db, head);

    expect(
      events.filter((event) => event.ev === 'ImpChanged' && event.reason === 'failed'),
    ).toHaveLength(1);
  },
);
