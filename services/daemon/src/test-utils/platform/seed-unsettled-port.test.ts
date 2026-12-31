import { expect, test } from 'bun:test';
import { createImp } from '../../platform/db/list-imps';
import { buildMockNewImp } from '../imps/build-mock-new-imp';
import { createTestDatabase } from './create-test-database';
import { seedUnsettledPort } from './seed-unsettled-port';

test('it leaves the service with a sent change that has no answer', async () => {
  const ctx = await createTestDatabase();
  const imp = await createImp(ctx.db, buildMockNewImp());

  await seedUnsettledPort(ctx, { impId: imp.id, service: 'web', formerPort: 3100 });

  const rows = await ctx.db.selectFrom('unsettled_addresses').selectAll().execute();

  expect(rows).toStrictEqual([
    {
      imp_id: imp.id,
      service: 'web',
      attempt: 'local-attempt',
      former_port: 3100,
      kind: 'add',
      may_have_sent: 1,
    },
  ]);
});
