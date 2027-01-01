import { expect, test } from 'bun:test';
import { listImps } from '../../platform/db/list-imps';
import { buildMockNewImp } from '../imps/build-mock-new-imp';
import { createImp } from './create-imp';
import { createTestDatabase } from './create-test-database';

test('it stores the imp that it returns', async () => {
  const ctx = await createTestDatabase();
  const imp = await createImp(ctx.db, buildMockNewImp({ name: 'ash' }));
  const stored = await listImps(ctx.db);

  expect(imp.name).toBe('ash');
  expect(stored).toStrictEqual([imp]);
});
