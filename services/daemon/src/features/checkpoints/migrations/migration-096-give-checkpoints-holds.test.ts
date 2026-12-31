import { expect, test } from 'bun:test';
import { REGISTERED_MIGRATIONS } from '../../../impd/registered-migrations';
import { runMigrationsTo } from '../../../platform/db/run-migrations';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runSql } from '../../../test-utils/platform/run-sql';

async function setupTest() {
  const db = createUnmigratedDatabase();

  // the first schema whose holds this migration reads
  await runMigrationsTo(db, '084_label_file_holds');

  return {
    db,
    migrate: () => runMigrationsTo(db, '096_give_checkpoints_holds', REGISTERED_MIGRATIONS),
    writeFiles: (id: string, kind: string, origin: string | null) =>
      runSql(
        db,
        `INSERT INTO artifacts (id, kind, origin_imp_id, storage_key, state, parts, size_bytes,
           created_at, last_used_at)
         VALUES (?, ?, ?, ? || '-key', 'ready', '["disk"]', 10, 1, 1)`,
        [id, kind, origin, id],
      ),
    writeHold: (id: string, holder: string, label: string | null = null) =>
      runSql(db, 'INSERT INTO file_holds (artifact_id, holder, label) VALUES (?, ?, ?)', [
        id,
        holder,
        label,
      ]),
    readHolds: () =>
      runSql(
        db,
        'SELECT artifact_id, holder, label FROM file_holds ORDER BY artifact_id, holder, label',
      ),
    readPins: () =>
      runSql(db, 'SELECT caller, files_id, imp_id FROM checkpoint_pins ORDER BY caller, files_id'),
  };
}

test('it gives a checkpoint one hold with its label, and each pin a hold and a row', async () => {
  const ctx = await setupTest();

  await ctx.writeFiles('cp-named', 'checkpoint', 'ash');
  await ctx.writeHold('cp-named', 'imp:ash');
  await ctx.writeHold('cp-named', 'imp:ash', 'clean');
  await ctx.writeHold('cp-named', 'pin:token:ci');
  await ctx.writeHold('cp-named', 'pin:root:root');
  await ctx.writeFiles('cp-plain', 'checkpoint', 'ash');
  await ctx.writeHold('cp-plain', 'imp:ash');
  await ctx.writeFiles('cp-kept', 'checkpoint', 'gone');
  await ctx.writeHold('cp-kept', 'pin:token:ci');
  await ctx.migrate();

  expect({ holds: await ctx.readHolds(), pins: await ctx.readPins() }).toStrictEqual({
    holds: [
      { artifact_id: 'cp-kept', holder: 'checkpoints:pin:token:ci', label: null },
      { artifact_id: 'cp-named', holder: 'checkpoints:ash', label: 'clean' },
      { artifact_id: 'cp-named', holder: 'checkpoints:pin:root:root', label: null },
      { artifact_id: 'cp-named', holder: 'checkpoints:pin:token:ci', label: null },
      { artifact_id: 'cp-plain', holder: 'checkpoints:ash', label: null },
    ],
    pins: [
      { caller: 'root:root', files_id: 'cp-named', imp_id: 'ash' },
      { caller: 'token:ci', files_id: 'cp-kept', imp_id: 'gone' },
      { caller: 'token:ci', files_id: 'cp-named', imp_id: 'ash' },
    ],
  });
});

test('it leaves the holds of a fork, of an operation and of files that are no checkpoint', async () => {
  const ctx = await setupTest();

  await ctx.writeFiles('cp-forked', 'checkpoint', 'ash');
  await ctx.writeHold('cp-forked', 'imp:fork:disk');
  await ctx.writeHold('cp-forked', 'operation:copy');
  await ctx.writeFiles('nap', 'sleep', 'ash');
  await ctx.writeHold('nap', 'imp:ash');
  await ctx.writeHold('nap', 'imp:ash', 'sleep');
  await ctx.migrate();

  expect({ holds: await ctx.readHolds(), pins: await ctx.readPins() }).toStrictEqual({
    holds: [
      { artifact_id: 'cp-forked', holder: 'imp:fork:disk', label: null },
      { artifact_id: 'cp-forked', holder: 'operation:copy', label: null },
      { artifact_id: 'nap', holder: 'imp:ash', label: null },
      { artifact_id: 'nap', holder: 'imp:ash', label: 'sleep' },
    ],
    pins: [],
  });
});

test.each([
  {
    problem: 'a pin of files that name no imp',
    origin: null,
    hold: { holder: 'pin:token:ci', label: null },
    message: /cp-odd, held by pin:token:ci, names no imp that it was taken from/u,
  },
  {
    problem: 'a hold of another imp',
    origin: 'ash',
    hold: { holder: 'imp:elm', label: null },
    message: /cp-odd, held by imp:elm, was taken from the imp ash/u,
  },
  {
    problem: 'a label of a disk',
    origin: 'ash',
    hold: { holder: 'imp:elm:disk', label: 'clean' },
    message: /cp-odd, held by imp:elm:disk with the label clean, was taken from the imp ash/u,
  },
  {
    problem: 'a label without a hold',
    origin: 'ash',
    hold: { holder: 'imp:ash', label: 'clean' },
    message: /cp-odd, held by imp:ash with the label clean, has a label and no hold/u,
  },
])('it stops at $problem, names the checkpoint, and changes nothing', async (row) => {
  const ctx = await setupTest();

  await ctx.writeFiles('cp-odd', 'checkpoint', row.origin);
  await ctx.writeHold('cp-odd', row.hold.holder, row.hold.label);

  await expect(ctx.migrate()).rejects.toThrowWithMessage(Error, row.message);

  const holds = await ctx.readHolds();

  expect(holds).toStrictEqual([{ artifact_id: 'cp-odd', ...row.hold }]);
});
