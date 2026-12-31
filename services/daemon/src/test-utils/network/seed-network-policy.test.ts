import { expect, test } from 'bun:test';
import { createTestDatabase } from '../platform/create-test-database';
import { seedImp } from '../platform/seed-imp';
import { createTestPolicyCore } from './create-test-policy-core';
import { seedNetworkPolicy } from './seed-network-policy';

test('it opens an imp that names no policy, and puts it on no network', async () => {
  const ctx = await createTestDatabase();
  const core = await createTestPolicyCore(ctx.db);
  const imp = await seedImp(ctx);

  await seedNetworkPolicy(ctx.db, imp.id);

  const copied = await core.store.readCopied('kept', imp.id);

  expect(copied).toStrictEqual({ mode: 'open', allow: [], networks: [] });
});

test('it gives the imp the policy and the networks it names', async () => {
  const ctx = await createTestDatabase();
  const core = await createTestPolicyCore(ctx.db);
  const imp = await seedImp(ctx);

  await seedNetworkPolicy(ctx.db, imp.id, {
    policy: { mode: 'box', allow: ['github.com'] },
    networks: ['lab'],
  });

  const copied = await core.store.readCopied('kept', imp.id);

  expect(copied).toStrictEqual({ mode: 'box', allow: ['github.com'], networks: ['lab'] });
});
