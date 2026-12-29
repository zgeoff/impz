import { expect, test } from 'bun:test';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { readImpById } from '../../platform/db/list-imps';
import { seedAwakeUntil } from './seed-awake-until';

test('it writes the supplied awake deadline to an imp', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await startTestImpd(stack);

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'willow' });

  const until = Date.UTC(2026, 7, 1);

  await seedAwakeUntil(ctx.impd.tableCore, imp.id, until);

  const row = await readImpById(ctx.db, imp.id);

  expect(row?.holdUntil).toStrictEqual(new Date(until));
});
