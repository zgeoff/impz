import { expect, test } from 'bun:test';
import { buildMockImpRecord } from '../../test-utils/imps/build-mock-imp-record';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { seedProjectImp } from '../../test-utils/platform/seed-project-imp';
import { formatImpTarget, readImpByTarget } from './read-imp-by-target';

function setupTest() {
  return createTestDatabase();
}

test('#readImpByTarget reads a plain name as the imp with no project that holds it', async () => {
  const ctx = await setupTest();
  const plain = await seedProjectImp(ctx, { name: 'dev' });

  await seedProjectImp(ctx, { name: 'dev', project: 'shop' });

  const imp = await readImpByTarget(ctx.db, { kind: 'name', name: 'dev' });

  expect(imp?.id).toBe(plain.id);
});

test('#readImpByTarget reads a resolved imp again by its ID', async () => {
  const ctx = await setupTest();
  const shop = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop' });
  const imp = await readImpByTarget(ctx.db, { kind: 'resolved', imp: shop });

  expect(imp?.id).toBe(shop.id);
});

test('#formatImpTarget names a plain name as the caller gave it', () => {
  expect(formatImpTarget({ kind: 'name', name: 'dev' })).toBe('dev');
});

test.each([
  { project: null, text: 'dev' },
  { project: 'shop', text: 'shop/dev' },
])('#formatImpTarget names a resolved imp as $text', (row) => {
  const imp = buildMockImpRecord({ name: 'dev', project: row.project });

  expect(formatImpTarget({ kind: 'resolved', imp })).toBe(row.text);
});
