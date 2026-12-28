import { expect, test } from 'bun:test';
import * as z from 'zod';
import { RESTORE_TRIALS, ZFS_RESTORE_SHARDS, pickZfsRestoreTrials } from './restore-trials';

test('it covers every manual ZFS restore trial once across the three CI shards', () => {
  const manual = pickZfsRestoreTrials(undefined);
  const shards = ZFS_RESTORE_SHARDS.map((shard) => pickZfsRestoreTrials(shard));
  const combined = shards.flat();

  expect(manual).toStrictEqual(RESTORE_TRIALS);
  expect(combined).toHaveLength(manual.length);
  expect(new Set(combined)).toStrictEqual(new Set(manual));

  expect(shards.map((rows) => rows.length)).toSatisfyAll(
    (count: number) => Math.abs(count - manual.length / shards.length) < 1,
  );
});

test('it refuses an unknown ZFS restore shard', () => {
  expect(() => pickZfsRestoreTrials('4')).toThrow('Unknown ZFS restore shard');
});

test('it assigns each ZFS restore shard to one runner', async () => {
  const source = await Bun.file(
    new URL('../../../../../.github/workflows/main.yml', import.meta.url),
  ).text();

  const entry = z.object({ shard: z.number() });
  const matrix = z.object({ include: z.array(entry) });
  const strategy = z.object({ matrix });

  const workflow = z.object({
    jobs: z.object({ zfs: z.object({ strategy }) }),
  });

  const parsed = workflow.parse(Bun.YAML.parse(source));
  const assigned = parsed.jobs.zfs.strategy.matrix.include.map((row) => String(row.shard));

  expect(assigned.toSorted()).toStrictEqual(ZFS_RESTORE_SHARDS.toSorted());
});
