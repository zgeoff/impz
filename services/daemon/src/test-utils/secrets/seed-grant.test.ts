import { expect, test } from 'bun:test';
import { createImp } from '../../platform/db/list-imps';
import { buildMockNewImp } from '../imps/build-mock-new-imp';
import { createTestDatabase } from '../platform/create-test-database';
import { seedSecret } from '../platform/seed-secret';
import { listGrants } from './list-grants';
import { seedGrant } from './seed-grant';

test('it gives the imp the secret', async () => {
  const ctx = await createTestDatabase();
  const imp = await createImp(ctx.db, buildMockNewImp());

  await seedSecret(ctx, { name: 'npm', kind: 'static', rules: [], valueFile: 'npm' });
  await seedGrant(ctx, imp.name, 'npm');

  const grants = await listGrants(ctx, imp.name);

  expect(grants).toStrictEqual([{ secret: 'npm', filter: null, scope: null }]);
});

test('it throws what the service refuses', async () => {
  const ctx = await createTestDatabase();
  const imp = await createImp(ctx.db, buildMockNewImp());

  await expect(seedGrant(ctx, imp.name, 'gone')).rejects.toThrow();
});
