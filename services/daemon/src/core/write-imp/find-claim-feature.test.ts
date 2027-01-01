import { expect, test } from 'bun:test';
import invariant from 'tiny-invariant';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { seedImp } from '../../test-utils/platform/seed-imp';
import { seedImpClaim } from '../../test-utils/platform/seed-imp-claim';
import { findClaimFeature } from './find-claim-feature';
import { readReferencedImp } from './read-referenced-imp';

function setupTest() {
  return createTestDatabase();
}

test('#findClaimFeature finds the feature that claimed an imp', async () => {
  const ctx = await setupTest();
  const seeded = await seedImp(ctx, { name: 'ash', slot: 0, ip: '10.66.0.2' });

  await seedImpClaim(ctx, seeded.id, 'images');

  const imp = await readReferencedImp(ctx.db, { kind: 'id', id: seeded.id });

  invariant(imp !== null, 'the seeded imp has no row');

  expect(findClaimFeature(imp.claim)).toBe('images');
});

test('#findClaimFeature finds no feature for an imp that nobody claims', () => {
  expect(findClaimFeature(null)).toBeNull();
});
