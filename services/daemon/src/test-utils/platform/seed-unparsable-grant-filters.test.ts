import { expect, test } from 'bun:test';
import { createImp } from '../../platform/db/list-imps';
import { buildMockNewImp } from '../imps/build-mock-new-imp';
import { seedGrant } from '../secrets/seed-grant';
import { createTestDatabase } from './create-test-database';
import { seedSecret } from './seed-secret';
import { seedUnparsableGrantFilters } from './seed-unparsable-grant-filters';

test('it leaves the grants of the imp with a filter that cannot be read', async () => {
  const ctx = await createTestDatabase();
  const imp = await createImp(ctx.db, buildMockNewImp({ name: 'dev' }));

  await seedSecret(ctx, { name: 'npm', kind: 'static', rules: [], valueFile: 'npm' });
  await seedGrant(ctx, 'dev', 'npm');
  await seedUnparsableGrantFilters(ctx, imp.id);

  const rows = await ctx.db.selectFrom('grants').select('filter').execute();

  expect(rows).toStrictEqual([{ filter: 'not json' }]);
});
