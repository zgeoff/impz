import { expect, mock, onTestFinished, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { readImpEnv } from '@impz/shared/test-utils/read-imp-env';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { updateEnv } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { readImpByName } from '../../platform/db/list-imps';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { buildImpPaths } from '../../vm/storage/build-imp-paths';
import { createDiskBudget } from './disk-budget';

function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  return startTestImpd(stack, { env: readImpEnv() });
}

test('it allows a write that leaves the reserve free', async () => {
  const budget = createDiskBudget({
    storage: {
      readUsage: () =>
        Promise.resolve({ usedBytes: 92 * 1024 ** 3, availableBytes: 8 * 1024 ** 3 }),
    },
    reserveBytes: null,
  });

  await expect(budget.requireRoom(3 * 1024 ** 3)).toResolve();
});

test('it refuses a write that would leave less than the reserve', async () => {
  const budget = createDiskBudget({
    storage: {
      readUsage: () =>
        Promise.resolve({ usedBytes: 92 * 1024 ** 3, availableBytes: 8 * 1024 ** 3 }),
    },
    reserveBytes: null,
  });

  await expect(budget.requireRoom(4 * 1024 ** 3)).rejects.toMatchObject({
    code: 'DISK_FULL',
    message:
      'not enough free disk: 8.0 GiB free, 4.0 GiB wanted, and 5.0 GiB is held in reserve (IMP_DISK_RESERVE_GIB)',
    data: {
      availableBytes: 8 * 1024 ** 3,
      reserveBytes: 5 * 1024 ** 3,
      requestedBytes: 4 * 1024 ** 3,
    },
  });
});

test('it reserves 5 GiB of a filesystem of 100 GiB or less', async () => {
  const budget = createDiskBudget({
    storage: {
      readUsage: () =>
        Promise.resolve({ usedBytes: 40 * 1024 ** 3, availableBytes: 60 * 1024 ** 3 }),
    },
    reserveBytes: null,
  });

  const status = await budget.readStatus();

  expect(status.reserveBytes).toBe(5 * 1024 ** 3);
});

test('it reserves 5 % of a filesystem larger than 100 GiB', async () => {
  const budget = createDiskBudget({
    storage: {
      readUsage: () =>
        Promise.resolve({ usedBytes: 100 * 1024 ** 3, availableBytes: 300 * 1024 ** 3 }),
    },
    reserveBytes: null,
  });

  const status = await budget.readStatus();

  expect(status.reserveBytes).toBe(20 * 1024 ** 3);
});

test('it refuses a write while another write under way holds the room', async () => {
  const budget = createDiskBudget({
    storage: {
      readUsage: () =>
        Promise.resolve({ usedBytes: 90 * 1024 ** 3, availableBytes: 10 * 1024 ** 3 }),
    },
    reserveBytes: 4 * 1024 ** 3,
  });

  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  const sleeping = budget.withRoom(4 * 1024 ** 3, () => {
    started.resolve();

    return release.promise;
  });

  onTestFinished(() => {
    release.resolve();
  });

  await started.promise;

  await expect(budget.requireRoom(4 * 1024 ** 3)).rejects.toMatchObject({ code: 'DISK_FULL' });

  release.resolve();

  await sleeping;
});

test('it reports the room a write under way holds as pending', async () => {
  const budget = createDiskBudget({
    storage: {
      readUsage: () =>
        Promise.resolve({ usedBytes: 90 * 1024 ** 3, availableBytes: 10 * 1024 ** 3 }),
    },
    reserveBytes: 4 * 1024 ** 3,
  });

  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  const sleeping = budget.withRoom(4 * 1024 ** 3, () => {
    started.resolve();

    return release.promise;
  });

  onTestFinished(() => {
    release.resolve();
  });

  await started.promise;

  const status = await budget.readStatus();

  release.resolve();

  await sleeping;

  expect(status).toStrictEqual({
    usedBytes: 90 * 1024 ** 3,
    availableBytes: 10 * 1024 ** 3,
    pendingBytes: 4 * 1024 ** 3,
    reserveBytes: 4 * 1024 ** 3,
    isLow: true,
  });
});

test('it frees the room a write held once the write ends', async () => {
  const budget = createDiskBudget({
    storage: {
      readUsage: () =>
        Promise.resolve({ usedBytes: 90 * 1024 ** 3, availableBytes: 10 * 1024 ** 3 }),
    },
    reserveBytes: 4 * 1024 ** 3,
  });

  await budget.withRoom(4 * 1024 ** 3, () => Promise.resolve());

  const status = await budget.readStatus();

  expect(status.pendingBytes).toBe(0);
});

test('it holds the largest total a growing write has asked for', async () => {
  const budget = createDiskBudget({
    storage: {
      readUsage: () =>
        Promise.resolve({ usedBytes: 90 * 1024 ** 3, availableBytes: 10 * 1024 ** 3 }),
    },
    reserveBytes: 4 * 1024 ** 3,
  });

  const seen: number[] = [];

  await budget.withGrowingRoom(async (grow) => {
    await grow(1024 ** 3, 0);
    await grow(1024 ** 3 / 2, 0);

    const grown = await budget.readStatus();

    seen.push(grown.pendingBytes);

    await grow(5 * 1024 ** 3, 0);

    const regrown = await budget.readStatus();

    seen.push(regrown.pendingBytes);
  });

  const after = await budget.readStatus();

  expect(seen).toStrictEqual([1024 ** 3, 5 * 1024 ** 3]);
  expect(after.pendingBytes).toBe(0);
});

test('it refuses a growing write that grows past the reserve and frees what it held', async () => {
  const budget = createDiskBudget({
    storage: {
      readUsage: () =>
        Promise.resolve({ usedBytes: 90 * 1024 ** 3, availableBytes: 10 * 1024 ** 3 }),
    },
    reserveBytes: 4 * 1024 ** 3,
  });

  const growing = budget.withGrowingRoom(async (grow) => {
    await grow(5 * 1024 ** 3, 0);
    await grow(7 * 1024 ** 3, 0);
  });

  await expect(growing).rejects.toMatchObject({
    code: 'DISK_FULL',
    data: {
      availableBytes: 5 * 1024 ** 3,
      reserveBytes: 4 * 1024 ** 3,
      requestedBytes: 2 * 1024 ** 3,
    },
  });

  const status = await budget.readStatus();

  expect(status.pendingBytes).toBe(0);
});

test('it counts the bytes a growing write has written once', async () => {
  const disk = { usedBytes: 90 * 1024 ** 3, availableBytes: 10 * 1024 ** 3 };

  const budget = createDiskBudget({
    storage: { readUsage: () => Promise.resolve({ ...disk }) },
    reserveBytes: 4 * 1024 ** 3,
  });

  const growing = budget.withGrowingRoom(async (grow) => {
    await grow(4 * 1024 ** 3, 0);

    disk.usedBytes += 3 * 1024 ** 3;
    disk.availableBytes -= 3 * 1024 ** 3;

    await grow(5 * 1024 ** 3, 3 * 1024 ** 3);

    const grown = await budget.readStatus();

    return grown.pendingBytes;
  });

  await expect(growing).resolves.toBe(5 * 1024 ** 3);
});

test('it limits preflight credit to the growing write that already reserved the bytes', async () => {
  const disk = { usedBytes: 0, availableBytes: 80 };

  const budget = createDiskBudget({
    storage: { readUsage: () => Promise.resolve({ ...disk }) },
    reserveBytes: 20,
  });

  const result = await budget.withGrowingRoom(async (grow, withRoomCredit) => {
    await grow(60, 0);

    disk.usedBytes = 10;
    disk.availableBytes = 70;

    return Promise.allSettled([withRoomCredit(10, () => budget.checkRoom(0)), budget.checkRoom(0)]);
  });

  expect(result).toStrictEqual([
    { status: 'fulfilled', value: undefined },
    { status: 'rejected', reason: expect.objectContaining({ code: 'DISK_FULL' }) },
  ]);
});

test('it refuses a growing write that has written part of its hold and grows past the reserve', async () => {
  const disk = { usedBytes: 90 * 1024 ** 3, availableBytes: 10 * 1024 ** 3 };

  const budget = createDiskBudget({
    storage: { readUsage: () => Promise.resolve({ ...disk }) },
    reserveBytes: 4 * 1024 ** 3,
  });

  const growing = budget.withGrowingRoom(async (grow) => {
    await grow(4 * 1024 ** 3, 0);

    disk.usedBytes += 3 * 1024 ** 3;
    disk.availableBytes -= 3 * 1024 ** 3;

    await grow(7 * 1024 ** 3, 3 * 1024 ** 3);
  });

  await expect(growing).rejects.toMatchObject({
    code: 'DISK_FULL',
    data: {
      availableBytes: 6 * 1024 ** 3,
      reserveBytes: 4 * 1024 ** 3,
      requestedBytes: 3 * 1024 ** 3,
    },
  });
});

test('it counts another write as no part of a growing write', async () => {
  const disk = { usedBytes: 88 * 1024 ** 3, availableBytes: 12 * 1024 ** 3 };

  const budget = createDiskBudget({
    storage: { readUsage: () => Promise.resolve({ ...disk }) },
    reserveBytes: 4 * 1024 ** 3,
  });

  const growing = budget.withGrowingRoom(async (grow) => {
    await grow(6 * 1024 ** 3, 0);

    disk.usedBytes += 3 * 1024 ** 3;
    disk.availableBytes -= 3 * 1024 ** 3;

    await grow(8 * 1024 ** 3, 0);
  });

  await expect(growing).rejects.toMatchObject({
    code: 'DISK_FULL',
    data: { availableBytes: 3 * 1024 ** 3, requestedBytes: 2 * 1024 ** 3 },
  });
});

test('it counts back no more than a growing write holds', async () => {
  const disk = { usedBytes: 90 * 1024 ** 3, availableBytes: 10 * 1024 ** 3 };

  const budget = createDiskBudget({
    storage: { readUsage: () => Promise.resolve({ ...disk }) },
    reserveBytes: 4 * 1024 ** 3,
  });

  const growing = budget.withGrowingRoom(async (grow) => {
    await grow(1024 ** 3, 0);

    disk.usedBytes += 1024 ** 3;
    disk.availableBytes -= 1024 ** 3;

    await grow(7 * 1024 ** 3, 4 * 1024 ** 3);
  });

  await expect(growing).rejects.toMatchObject({
    code: 'DISK_FULL',
    data: { availableBytes: 9 * 1024 ** 3, requestedBytes: 6 * 1024 ** 3 },
  });
});

test('it frees all a growing write held when its task throws', async () => {
  const budget = createDiskBudget({
    storage: {
      readUsage: () =>
        Promise.resolve({ usedBytes: 90 * 1024 ** 3, availableBytes: 10 * 1024 ** 3 }),
    },
    reserveBytes: 4 * 1024 ** 3,
  });

  const growing = budget.withGrowingRoom(async (grow) => {
    await grow(4 * 1024 ** 3, 0);

    throw new Error('the export hit its limit');
  });

  await expect(growing).rejects.toThrowWithMessage(Error, 'the export hit its limit');

  const status = await budget.readStatus();

  expect(status.pendingBytes).toBe(0);
});

test('it counts one growing write against another and frees only the refused one', async () => {
  const budget = createDiskBudget({
    storage: {
      readUsage: () =>
        Promise.resolve({ usedBytes: 90 * 1024 ** 3, availableBytes: 10 * 1024 ** 3 }),
    },
    reserveBytes: 4 * 1024 ** 3,
  });

  const firstGrown = Promise.withResolvers<void>();
  const firstEnds = Promise.withResolvers<void>();

  const first = budget.withGrowingRoom(async (grow) => {
    await grow(4 * 1024 ** 3, 0);

    firstGrown.resolve();

    await firstEnds.promise;
  });

  onTestFinished(() => {
    firstEnds.resolve();
  });

  await firstGrown.promise;

  const second = budget.withGrowingRoom(async (grow) => {
    await grow(2 * 1024 ** 3, 0);
    await grow(3 * 1024 ** 3, 0);
  });

  await expect(second).rejects.toMatchObject({
    code: 'DISK_FULL',
    data: { availableBytes: 4 * 1024 ** 3, requestedBytes: 1024 ** 3 },
  });

  const during = await budget.readStatus();

  firstEnds.resolve();

  await first;

  const after = await budget.readStatus();

  expect(during.pendingBytes).toBe(4 * 1024 ** 3);
  expect(after.pendingBytes).toBe(0);
});

test('it refuses a write with an estimate of 0 once the reserve is reached', async () => {
  const budget = createDiskBudget({
    storage: {
      readUsage: () =>
        Promise.resolve({ usedBytes: 97 * 1024 ** 3, availableBytes: 3 * 1024 ** 3 }),
    },
    reserveBytes: null,
  });

  await expect(budget.requireRoom(0)).rejects.toMatchObject({
    code: 'DISK_FULL',
    data: { availableBytes: 3 * 1024 ** 3, reserveBytes: 5 * 1024 ** 3, requestedBytes: 0 },
  });
});

test('it keeps a hold for the release delay after its write ends', async () => {
  const startTimer = mock<(fire: () => void, durationMs: number) => () => void>(() => () => {});

  const budget = createDiskBudget({
    storage: {
      readUsage: () =>
        Promise.resolve({ usedBytes: 90 * 1024 ** 3, availableBytes: 10 * 1024 ** 3 }),
    },
    reserveBytes: 4 * 1024 ** 3,
    releaseDelayMs: 20_000,
    startTimer,
  });

  await budget.withRoom(2 * 1024 ** 3, () => Promise.resolve());

  const status = await budget.readStatus();

  expect(status.pendingBytes).toBe(2 * 1024 ** 3);
  expect(startTimer).toHaveBeenCalledExactlyOnceWith(expect.any(Function), 20_000);
});

test('it frees a hold once its release delay is up', async () => {
  const startTimer = mock<(fire: () => void, durationMs: number) => () => void>(() => () => {});

  const budget = createDiskBudget({
    storage: {
      readUsage: () =>
        Promise.resolve({ usedBytes: 90 * 1024 ** 3, availableBytes: 10 * 1024 ** 3 }),
    },
    reserveBytes: 4 * 1024 ** 3,
    releaseDelayMs: 20_000,
    startTimer,
  });

  await budget.withRoom(2 * 1024 ** 3, () => Promise.resolve());

  const fire = startTimer.mock.calls[0]?.[0];

  invariant(fire);
  fire();

  const status = await budget.readStatus();

  expect(status.pendingBytes).toBe(0);
});

test('it starts no release timer for a zero-byte hold', async () => {
  const startTimer = mock<(fire: () => void, durationMs: number) => () => void>(() => () => {});

  const budget = createDiskBudget({
    storage: {
      readUsage: () =>
        Promise.resolve({ usedBytes: 90 * 1024 ** 3, availableBytes: 10 * 1024 ** 3 }),
    },
    reserveBytes: 4 * 1024 ** 3,
    releaseDelayMs: 20_000,
    startTimer,
  });

  await budget.requireRoom(0);

  expect(startTimer).not.toHaveBeenCalled();
});

test('#checkRoom leaves nothing pending and starts no release timer after a check that passes', async () => {
  const startTimer = mock<(fire: () => void, durationMs: number) => () => void>(() => () => {});

  const budget = createDiskBudget({
    storage: {
      readUsage: () =>
        Promise.resolve({ usedBytes: 90 * 1024 ** 3, availableBytes: 10 * 1024 ** 3 }),
    },
    reserveBytes: 4 * 1024 ** 3,
    releaseDelayMs: 20_000,
    startTimer,
  });

  await budget.checkRoom(4 * 1024 ** 3);

  const status = await budget.readStatus();

  expect({ pendingBytes: status.pendingBytes, timers: startTimer.mock.calls.length }).toStrictEqual(
    { pendingBytes: 0, timers: 0 },
  );
});

test('#checkRoom refuses room that would leave less than the reserve', async () => {
  const budget = createDiskBudget({
    storage: {
      readUsage: () =>
        Promise.resolve({ usedBytes: 90 * 1024 ** 3, availableBytes: 10 * 1024 ** 3 }),
    },
    reserveBytes: 4 * 1024 ** 3,
  });

  await expect(budget.checkRoom(7 * 1024 ** 3)).rejects.toMatchObject({ code: 'DISK_FULL' });
});

test('it warns once when free space falls below twice the reserve', async () => {
  const logs = captureImpdLogs();

  const budget = createDiskBudget({
    storage: {
      readUsage: () =>
        Promise.resolve({ usedBytes: 97 * 1024 ** 3, availableBytes: 3 * 1024 ** 3 }),
    },
    reserveBytes: null,
  });

  await budget.readStatus();
  await budget.readStatus();

  expect(logs).toStrictEqual(['WARNING impd.disk low on disk: 3 GiB free, the reserve is 5 GiB']);
});

test('it logs low disk once per episode, not on each refusal', async () => {
  const usage = { usedBytes: 94 * 1024 ** 3, availableBytes: 6 * 1024 ** 3 };
  const logs = captureImpdLogs();

  const budget = createDiskBudget({
    storage: { readUsage: () => Promise.resolve(usage) },
    reserveBytes: 4 * 1024 ** 3,
  });

  const refusals = await Promise.allSettled([
    budget.requireRoom(4 * 1024 ** 3),
    budget.requireRoom(4 * 1024 ** 3),
  ]);

  usage.availableBytes = 20 * 1024 ** 3;

  await budget.readStatus();
  await budget.readStatus();

  expect(refusals).toMatchObject([
    { status: 'rejected', reason: { code: 'DISK_FULL' } },
    { status: 'rejected', reason: { code: 'DISK_FULL' } },
  ]);

  expect(logs).toStrictEqual([
    'WARNING impd.disk low on disk: 6 GiB free, the reserve is 4 GiB',
    'INFO impd.disk disk space is back above twice the reserve',
  ]);
});

test('it logs nothing more while free space hovers at twice the reserve', async () => {
  const usage = { usedBytes: 93 * 1024 ** 3, availableBytes: 7 * 1024 ** 3 };
  const logs = captureImpdLogs();

  const budget = createDiskBudget({
    storage: { readUsage: () => Promise.resolve(usage) },
    reserveBytes: 4 * 1024 ** 3,
  });

  await budget.readStatus();

  usage.availableBytes = 8.5 * 1024 ** 3;

  await budget.readStatus();

  usage.availableBytes = 7.5 * 1024 ** 3;

  await budget.readStatus();

  expect(logs).toStrictEqual(['WARNING impd.disk low on disk: 7 GiB free, the reserve is 4 GiB']);
});

test('it refuses a sleep the disk cannot take with DISK_FULL and leaves the imp awake', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  ctx.diskUsage.availableBytes = 6 * 1024 ** 3;

  const sleeping = ctx.client.imps.sleep({ name: 'dev' });

  await expect(sleeping).rejects.toMatchObject({ code: 'DISK_FULL' });

  const imp = await readImpByName(ctx.db, 'dev');

  expect(imp?.state).toBe('running');
  expect(existsSync(buildImpPaths(ctx.dataDir, created.id).vmstate)).toBeFalse();
});

test('it refuses an admission the disk keeps from making room with DISK_FULL', async () => {
  updateEnv('IMP_RAM_BUDGET_MIB', '1000');
  updateEnv('IMP_DEFAULT_MEMORY_MIB', '512');

  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'a' });

  ctx.diskUsage.availableBytes = 5.25 * 1024 ** 3;

  const admitting = ctx.governor.admit({
    vmId: 'v_x',
    id: 'x',
    name: 'x',
    reserveMib: 900,
    memoryMib: 900,
  });

  await expect(admitting).rejects.toMatchObject({
    code: 'DISK_FULL',
    data: { reserveBytes: 5 * 1024 ** 3 },
  });
});
