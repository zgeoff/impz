import { expect, test } from 'bun:test';
import { stat, truncate } from 'node:fs/promises';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { readImpById } from '../../platform/db/list-imps';
import { buildImpPaths } from '../../vm/storage/build-imp-paths';
import { readLoggedEvents } from './read-logged-events';
import { runKillTrial } from './run-kill-trial';
import { seedImpFact } from './seed-imp-fact';

test.each([
  { stopAt: 1, before: 6, events: [], rowBytes: 6, diskBytes: 6, restarted: true },
  { stopAt: 2, before: 4096, events: [4096], rowBytes: 6, diskBytes: 6, restarted: true },
  { stopAt: 3, before: 4096, events: [4096], rowBytes: 6, diskBytes: 6, restarted: true },
  { stopAt: 4, before: 4096, events: [4096], rowBytes: 4096, diskBytes: 4096, restarted: true },
  { stopAt: 5, before: 4096, events: [4096], rowBytes: 4096, diskBytes: 4096, restarted: false },
])('it rechecks a row written before its disk at kill point $stopAt', async (row) => {
  const trial = await runKillTrial({
    stopAt: row.stopAt,
    arrange: async (ctx, wrapCall) => {
      await ctx.createTestImage('ubuntu');

      const created = await createReadyImp(ctx.client, { name: 'fern' });

      const disk = buildImpPaths(ctx.dataDir, created.id).disk;
      const first = ctx.impd;

      const head = await ctx.db.log.readHead();

      return {
        run: async () => {
          await seedImpFact(ctx.db, created.id, { kind: 'disk-grown', diskBytes: 4096 });
          await wrapCall('grow', () => truncate(disk, 4096));
        },
        beforeRestart: async (db) => {
          const imp = await readImpById(db, created.id);
          const file = await stat(disk);

          expect(imp?.diskBytes).toBe(row.before);
          expect(file.size).toBe(row.diskBytes);
        },
        read: async () => {
          const imp = await readImpById(ctx.impd.db, created.id);
          const file = await stat(disk);

          // The event still exposes the write made before the interrupted disk call.
          const log = await readLoggedEvents(ctx.impd.db, head);

          const resized: readonly number[] = log.flatMap((event) =>
            event.ev === 'ImpChanged' && event.reason === 'resized' ? [event.imp.diskBytes] : [],
          );

          expect(resized).toStrictEqual(row.events);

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
