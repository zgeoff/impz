import { expect, test } from 'bun:test';
import { withImpTransaction } from '../../core/rows/with-imp-transaction';
import { withRefusableTransaction } from '../../core/rows/with-refusable-transaction';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { seedImp } from '../../test-utils/platform/seed-imp';
import { createTestPolicyCore } from '../../test-utils/services/create-test-policy-core';
import { seedNetworkPolicy } from '../../test-utils/services/seed-network-policy';

async function setupTest() {
  const database = await createTestDatabase(() => 1_700_000_000_000);
  const core = await createTestPolicyCore(database.db);

  return { db: database.db, core };
}

test('it refuses a network that the host lacks, and keeps nothing it wrote', async () => {
  const ctx = await setupTest();
  const imp = await seedImp(ctx);

  const answer = await withRefusableTransaction(ctx.db, (trx) =>
    ctx.core.writeNewPolicy(trx, imp.id, {
      policy: { mode: 'open', allow: [] },
      networks: ['lab'],
      makesNetworks: false,
    }),
  );

  expect(answer).toMatchObject({
    code: 'NOT_FOUND',
    data: { kind: 'network', name: 'lab' },
  });

  const policy = await ctx.core.store.readPolicy(imp.id);

  expect(policy).toStrictEqual({ mode: 'none', allow: [] });
});

test('it makes the network that a restored imp was on when the host lacks it', async () => {
  const ctx = await setupTest();
  const imp = await seedImp(ctx);

  await withImpTransaction(ctx.db, (trx) =>
    ctx.core.writeNewPolicy(trx, imp.id, {
      policy: { mode: 'open', allow: [] },
      networks: ['lab'],
      makesNetworks: true,
    }),
  );

  const networks = await ctx.core.store.listNetworks();
  const joined = await ctx.core.store.readNetworks(imp.id);

  expect(networks).toStrictEqual([
    { id: expect.toBeString(), name: 'lab', created_at: 1_700_000_000_000 },
  ]);

  expect(joined).toStrictEqual(['lab']);
});

test('it puts an imp on a network that is there, once for a name given twice', async () => {
  const ctx = await setupTest();
  const web = await seedImp(ctx, { name: 'web', slot: 0, ip: '10.66.0.2' });
  const db = await seedImp(ctx, { name: 'db', slot: 1, ip: '10.66.0.6' });

  await seedNetworkPolicy(ctx.db, web.id, { networks: ['lab'] });

  await withImpTransaction(ctx.db, (trx) =>
    ctx.core.writeNewPolicy(trx, db.id, {
      policy: { mode: 'open', allow: [] },
      networks: ['lab', 'lab'],
      makesNetworks: false,
    }),
  );

  const members = await ctx.core.store.listMembers();

  expect(members.map((member) => [member.network, member.name])).toStrictEqual([
    ['lab', 'db'],
    ['lab', 'web'],
  ]);
});
