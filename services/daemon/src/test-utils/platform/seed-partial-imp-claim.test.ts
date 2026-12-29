import { expect, test } from 'bun:test';
import { createTestDatabase } from './create-test-database';
import { seedImp } from './seed-imp';
import { seedPartialImpClaim } from './seed-partial-imp-claim';

test('it seeds only the claim key and reenables check constraints', async () => {
  const ctx = await createTestDatabase();
  const imp = await seedImp(ctx);

  seedPartialImpClaim(ctx, imp.id, 'private-claim-key');

  const row = await ctx.db
    .selectFrom('imps')
    .select(['claim_feature', 'claim_key', 'claim_owner_may', 'claim_hidden', 'claim_refusal'])
    .where('id', '=', imp.id)
    .executeTakeFirstOrThrow();

  const constraints = ctx.db.sqlite.query('PRAGMA ignore_check_constraints').get();

  expect({ row, constraints }).toStrictEqual({
    row: {
      claim_feature: null,
      claim_key: 'private-claim-key',
      claim_owner_may: null,
      claim_hidden: null,
      claim_refusal: null,
    },
    constraints: { ignore_check_constraints: 0 },
  });
});
