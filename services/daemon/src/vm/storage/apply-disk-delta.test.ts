import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runCommand } from '@impz/process-bun';
import invariant from 'tiny-invariant';
import { runChecked } from '../../platform/process/run-checked';
import { createZfsTestDataset } from '../../test-utils/vm/create-zfs-test-dataset';
import { readZfsTestPool } from '../../test-utils/vm/read-zfs-test-pool';
import { applyDiskDelta } from './apply-disk-delta';
import { DiskDeltaError } from './disk-delta-error';
import { writeDiskDelta } from './write-disk-delta';

// under /var/tmp, which sits on disk, so a punched hole frees its blocks as it would on a host
function setupTest() {
  const directory = mkdtempSync('/var/tmp/impd-delta-test-');

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const path = (name: string) => join(directory, name);

  return {
    path,

    // writes the delta from base to current, applies it over a copy of base, and answers the result
    roundTrip: async (base: Buffer | null, current: Buffer) => {
      writeFileSync(path('current'), current);
      writeFileSync(path('working'), base ?? '');
      writeFileSync(path('base'), base ?? '');

      const basePath = base === null ? null : path('base');

      const written = await writeDiskDelta(basePath, path('current'), path('delta'));

      await applyDiskDelta({
        delta: path('delta'),
        target: path('working'),
        diskBytes: written.diskBytes,
      });

      return readFileSync(path('working'));
    },
    writeRecords: (
      records: readonly (readonly [bigint, number, number])[],
      cutBytes: number | undefined,
    ) => {
      const parts = records.map(([offset, length, kind]) => {
        const header = Buffer.alloc(13);

        header.writeBigUInt64LE(offset, 0);
        header.writeUInt32LE(length, 8);
        header.writeUInt8(kind, 12);

        const dataBytes = kind === 0 ? length : 0;

        return Buffer.concat([header, Buffer.alloc(dataBytes, 5)]);
      });

      writeFileSync(path('delta'), Buffer.concat(parts).subarray(0, cutBytes));
    },
  };
}

test('it rebuilds a disk with data and holes from an empty disk', async () => {
  const ctx = setupTest();
  const current = Buffer.alloc(4 * 1024 ** 2);

  current.fill(3, 4096, 3 * 4096);
  current.fill(8, 3 * 1024 ** 2, 3 * 1024 ** 2 + 4096);

  const rebuilt = await ctx.roundTrip(null, current);

  expect(rebuilt).toStrictEqual(current);
});

test('it rebuilds a disk whose base had data where the disk now has zeros', async () => {
  const ctx = setupTest();
  const base = Buffer.alloc(2 * 1024 ** 2, 6);
  const current = Buffer.from(base);

  current.fill(0, 0, 1024 ** 2);

  const rebuilt = await ctx.roundTrip(base, current);

  expect(rebuilt).toStrictEqual(current);
});

test('it frees the blocks of a run that is now zeros', async () => {
  const ctx = setupTest();
  const base = Buffer.alloc(4 * 1024 ** 2, 6);
  const current = Buffer.alloc(4 * 1024 ** 2);

  current.fill(6, 0, 4096);

  await ctx.roundTrip(base, current);

  expect(statSync(ctx.path('working')).blocks * 512).toBeLessThan(1024 ** 2);
});

test('it rebuilds a disk that grew past its base', async () => {
  const ctx = setupTest();
  const base = Buffer.alloc(1024 ** 2, 2);
  const current = Buffer.alloc(3 * 1024 ** 2, 2);

  current.fill(9, 2 * 1024 ** 2, 2 * 1024 ** 2 + 4096);
  current.fill(0, 1024 ** 2, 2 * 1024 ** 2);

  const rebuilt = await ctx.roundTrip(base, current);

  expect(rebuilt).toStrictEqual(current);
});

test('it rebuilds a disk shorter than its base', async () => {
  const ctx = setupTest();
  const base = Buffer.alloc(3 * 1024 ** 2, 2);
  const current = Buffer.alloc(1024 ** 2, 2);

  current.fill(4, 0, 4096);

  const rebuilt = await ctx.roundTrip(base, current);

  expect(rebuilt).toStrictEqual(current);
});

test('it rebuilds a disk whose last page is short as that page filled out with zeros', async () => {
  const ctx = setupTest();
  const current = Buffer.from('a disk of a few bytes');

  const rebuilt = await ctx.roundTrip(null, current);

  const expected = Buffer.alloc(4096);

  current.copy(expected);

  expect(rebuilt).toStrictEqual(expected);
});

test('it writes no record for a disk equal to its base', async () => {
  const ctx = setupTest();
  const base = Buffer.alloc(2 * 1024 ** 2, 1);

  writeFileSync(ctx.path('base'), base);
  writeFileSync(ctx.path('current'), base);

  const written = await writeDiskDelta(ctx.path('base'), ctx.path('current'), ctx.path('delta'));

  expect(written).toStrictEqual({ deltaBytes: 0, diskBytes: 2 * 1024 ** 2 });
});

// The base's records stay in a snapshot, as an earlier checkpoint keeps them, so each record the
// replay rewrites takes new space: `written` counts it.
test.skipIf(readZfsTestPool() === null)(
  'it takes no more new space on a zfs pool than the delta’s length when each 16 KiB record changed one page',
  async () => {
    const ctx = setupTest();

    const stack = new AsyncDisposableStack();

    onTestFinished(() => stack.disposeAsync());

    const pool = readZfsTestPool();

    invariant(pool !== null);

    const dataset = await createZfsTestDataset(stack, pool);

    await runChecked(
      ['zfs', 'set', 'recordsize=16K', 'compression=off', dataset.root],
      {},
      runCommand,
    );

    const base = Buffer.from(crypto.getRandomValues(new Uint8Array(8 * 1024 ** 2)));
    const current = Buffer.from(base);

    for (let offset = 0; offset < current.length; offset += 16_384) {
      current.set(crypto.getRandomValues(new Uint8Array(4096)), offset);
    }

    writeFileSync(ctx.path('base'), base);
    writeFileSync(ctx.path('current'), current);

    const delta = await writeDiskDelta(ctx.path('base'), ctx.path('current'), ctx.path('delta'));

    const working = join(dataset.dataDir, 'working');
    const poolName = dataset.root.split('/')[0] ?? dataset.root;

    writeFileSync(working, base);

    await runChecked(['zpool', 'sync', poolName], {}, runCommand);
    await runChecked(['zfs', 'snapshot', `${dataset.root}@checkpoint`], {}, runCommand);
    await applyDiskDelta({ delta: ctx.path('delta'), target: working, diskBytes: delta.diskBytes });
    await runChecked(['zpool', 'sync', poolName], {}, runCommand);

    const written = await runChecked(
      ['zfs', 'get', '-Hp', '-o', 'value', 'written', dataset.root],
      {},
      runCommand,
    );

    expect(Number(written.trim())).toBeLessThanOrEqual(delta.deltaBytes + 512 * 1024);
  },
);

// Each row's records come after one valid record, which fills the disk's first 8 KiB with 5s;
// the disk holds 1s elsewhere, and the refused record would change the page at 8 KiB or the first.
test.each([
  ['a misaligned offset', [[8292n, 4096, 0]], undefined],
  ['a misaligned length', [[8192n, 5000, 0]], undefined],
  ['a length past 1 MiB', [[8192n, 2 * 1024 ** 2, 0]], undefined],
  ['a record that overlaps the one before it', [[4096n, 4096, 1]], undefined],
  ['a record out of order', [[0n, 4096, 1]], undefined],
  ['a record past the end of the disk', [[2n * BigInt(1024 ** 2), 4096, 1]], undefined],
  ['an offset past 2^53', [[2n ** 60n, 4096, 1]], undefined],
  ['a record cut short', [[8192n, 8192, 0]], 13 + 8192 + 13 + 100],
  ['a header cut short', [[8192n, 4096, 1]], 13 + 8192 + 10],
  ['a bad kind', [[8192n, 4096, 7]], undefined],
] as const)('it refuses %s before it writes that record', async (_, records, cutBytes) => {
  const ctx = setupTest();
  const disk = Buffer.alloc(2 * 1024 ** 2, 1);

  writeFileSync(ctx.path('working'), disk);

  ctx.writeRecords([[0n, 8192, 0], ...records], cutBytes);

  const applied = applyDiskDelta({
    delta: ctx.path('delta'),
    target: ctx.path('working'),
    diskBytes: 2 * 1024 ** 2,
  });

  await expect(applied).rejects.toBeInstanceOf(DiskDeltaError);

  await Promise.allSettled([applied]);

  const expected = Buffer.from(disk);

  expected.fill(5, 0, 8192);

  expect(readFileSync(ctx.path('working'))).toStrictEqual(expected);
});
