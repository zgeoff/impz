import { expect, onTestFinished, test } from 'bun:test';
import { openMigratedCopy } from '@impz/testing/stand-in/platform/open-migrated-copy';
import { runSql } from '../../test-utils/platform/run-sql';
import { buildRefused } from '../tables/refused';
import { withRefusableTransaction } from './with-refusable-transaction';

async function setupTest() {
  const db = await openMigratedCopy(() => 1000);

  onTestFinished(() => db.destroy());

  await runSql(db, 'create temp table notes (label text)');

  return { db, listNotes: () => runSql(db, 'select label from notes') };
}

test('it keeps the writes of work that returns a value, and hands the value back', async () => {
  const ctx = await setupTest();

  const answer = await withRefusableTransaction(ctx.db, async (trx) => {
    await runSql(trx, "insert into notes values ('kept')");

    return 'done';
  });

  const notes = await ctx.listNotes();

  expect({ answer, notes }).toStrictEqual({ answer: 'done', notes: [{ label: 'kept' }] });
});

test('it drops the writes of work that returns a refusal, and hands the refusal back', async () => {
  const ctx = await setupTest();

  const refusal = buildRefused('CONFLICT', 'the name is taken', { kind: 'image', name: 'web' });

  const answer = await withRefusableTransaction(ctx.db, async (trx) => {
    await runSql(trx, "insert into notes values ('dropped')");

    return refusal;
  });

  const notes = await ctx.listNotes();

  expect({ answer, notes }).toStrictEqual({ answer: refusal, notes: [] });
});

test('it drops the writes of work that fails, and throws the failure on', async () => {
  const ctx = await setupTest();

  const failure = new Error('the disk broke');

  const working = withRefusableTransaction(ctx.db, async (trx) => {
    await runSql(trx, "insert into notes values ('dropped')");

    throw failure;
  });

  await expect(working).rejects.toBe(failure);

  const notes = await ctx.listNotes();

  expect(notes).toStrictEqual([]);
});
