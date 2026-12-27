import { expect, test } from 'bun:test';
import { stat, truncate } from 'node:fs/promises';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { readImpById, updateImpDisk } from '../../platform/db/list-imps';
import { buildImpPaths } from '../../vm/storage/build-imp-paths';
import { runKillTrial } from './run-kill-trial';

test.each([
  { stopAt: 1, rowBytes: 6, diskBytes: 6, restarted: true },
  { stopAt: 2, rowBytes: 4096, diskBytes: 6, restarted: true },
  { stopAt: 3, rowBytes: 4096, diskBytes: 6, restarted: true },
  { stopAt: 4, rowBytes: 4096, diskBytes: 4096, restarted: true },
  { stopAt: 5, rowBytes: 4096, diskBytes: 4096, restarted: false },
])('it exposes a row written before its disk when the kill point is $stopAt', async (row) => {
  const trial = await runKillTrial({
    stopAt: row.stopAt,
    arrange: async (ctx, wrapCall) => {
      await ctx.createTestImage('ubuntu');

      const created = await createReadyImp(ctx.client, { name: 'fern' });

      const disk = buildImpPaths(ctx.dataDir, created.id).disk;
      const first = ctx.impd;

      return {
        run: async () => {
          await updateImpDisk(ctx.db, created.id, { diskBytes: 4096, isGrowPending: true });
          await wrapCall('grow', () => truncate(disk, 4096));
        },
        read: async () => {
          const imp = await readImpById(ctx.impd.db, created.id);
          const file = await stat(disk);

          return {
            restarted: ctx.impd !== first,
            rowBytes: imp?.diskBytes,
            diskBytes: file.size,
          };
        },
      };
    },
  });

  expect(trial).toStrictEqual({
    result: { rowBytes: row.rowBytes, diskBytes: row.diskBytes, restarted: row.restarted },
    killed: row.restarted,
    trace: (
      [
        { kind: 'commit', moment: 'before' },
        { kind: 'commit', moment: 'after' },
        { kind: 'driver', method: 'grow', moment: 'before' },
        { kind: 'driver', method: 'grow', moment: 'after' },
      ] as const
    ).slice(0, row.stopAt),
  });
});

test('it can interrupt a driver after it changes a disk and reports failure', async () => {
  const trial = await runKillTrial({
    stopAt: 2,
    arrange: async (ctx, wrapCall) => {
      await ctx.createTestImage('ubuntu');

      const created = await createReadyImp(ctx.client, { name: 'ash' });

      const disk = buildImpPaths(ctx.dataDir, created.id).disk;
      const calls: string[] = [];

      return {
        run: () =>
          wrapCall('grow', async () => {
            await truncate(disk, 8192);

            throw new Error('failed to sync the disk');
          }).catch(() => calls.push('handled')),
        read: async () => {
          const file = await stat(disk);

          return { calls, size: file.size };
        },
      };
    },
  });

  expect(trial).toStrictEqual({
    killed: true,
    trace: [
      { kind: 'driver', method: 'grow', moment: 'before' },
      { kind: 'driver', method: 'grow', moment: 'after' },
    ],
    result: { calls: [], size: 8192 },
  });
});
