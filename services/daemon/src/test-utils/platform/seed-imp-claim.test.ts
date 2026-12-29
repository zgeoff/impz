import { expect, test } from 'bun:test';
import { createTestDatabase } from './create-test-database';
import { seedImp } from './seed-imp';
import { seedImpClaim } from './seed-imp-claim';

test('it claims the imp it names and leaves the others free', async () => {
  const ctx = await createTestDatabase();
  const held = await seedImp(ctx, { name: 'ash', slot: 0, ip: '10.66.0.2' });
  const free = await seedImp(ctx, { name: 'birch', slot: 1, ip: '10.66.0.6' });

  await seedImpClaim(ctx, held.id);

  const rows = await ctx.db
    .selectFrom('imps')
    .select([
      'id',
      'claim_feature',
      'claim_key',
      'claim_owner_may',
      'claim_hidden',
      'claim_refusal',
    ])
    .orderBy('name')
    .execute();

  expect(rows).toStrictEqual([
    {
      id: held.id,
      claim_feature: 'moves',
      claim_key: 'leaving/t1',
      claim_owner_may: 'keep',
      claim_hidden: 0,
      claim_refusal: '{"kind":"refused","code":"MOVING","message":"the imp is moving"}',
    },
    {
      id: free.id,
      claim_feature: null,
      claim_key: null,
      claim_owner_may: null,
      claim_hidden: null,
      claim_refusal: null,
    },
  ]);
});
