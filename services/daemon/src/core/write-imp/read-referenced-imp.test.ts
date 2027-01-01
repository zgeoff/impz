import { expect, test } from 'bun:test';
import { toTagged } from '@zgeoff/std';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { seedImpClaim } from '../../test-utils/platform/seed-imp-claim';
import { seedProjectImp } from '../../test-utils/platform/seed-project-imp';
import type { ImpID } from '../tables/types';
import { readReferencedImp } from './read-referenced-imp';

function setupTest() {
  return createTestDatabase();
}

test('#readReferencedImp reads who an imp is and the claim on it', async () => {
  const ctx = await setupTest();
  const imp = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop' });

  await seedImpClaim(ctx, imp.id);

  const found = await readReferencedImp(ctx.db, { kind: 'name', project: 'shop', name: 'pr-142' });

  expect(found).toStrictEqual({
    id: toTagged<ImpID>(imp.id),
    name: 'pr-142',
    project: 'shop',
    owner: null,
    labels: {},
    claim: {
      ownerMay: 'keep',
      isHidden: false,
      refusal: { kind: 'refused', code: 'MOVING', message: 'the imp is moving' },
    },
  });
});

test('#readReferencedImp reads an imp that nobody claims with a null claim', async () => {
  const ctx = await setupTest();
  const imp = await seedProjectImp(ctx, { name: 'dev' });
  const found = await readReferencedImp(ctx.db, { kind: 'id', id: imp.id });

  expect(found?.claim).toBeNull();
});

test('#readReferencedImp finds no imp as null', async () => {
  const ctx = await setupTest();
  const found = await readReferencedImp(ctx.db, { kind: 'name', project: null, name: 'dev' });

  expect(found).toBeNull();
});
