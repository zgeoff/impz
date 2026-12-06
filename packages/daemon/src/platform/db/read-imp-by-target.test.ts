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

test('#readImpByTarget reads no imp for a name the caller found none for, even once an imp holds it', async () => {
  const ctx = await setupTest();

  await seedProjectImp(ctx, { name: 'dev' });

  const imp = await readImpByTarget(ctx.db, { kind: 'none', name: 'dev' });

  expect(imp).toBeUndefined();
});

test.each([{ kind: 'name' }, { kind: 'none' }] as const)(
  '#formatImpTarget names a $kind target by the name the caller gave',
  (row) => {
    expect(formatImpTarget({ kind: row.kind, name: 'dev' })).toBe('dev');
  },
);

test.each([
  { project: null, text: 'dev' },
  { project: 'shop', text: 'shop/dev' },
])('#formatImpTarget names a resolved imp as $text', (row) => {
  const imp = buildMockImpRecord({ name: 'dev', project: row.project });

  expect(formatImpTarget({ kind: 'resolved', imp })).toBe(row.text);
});
