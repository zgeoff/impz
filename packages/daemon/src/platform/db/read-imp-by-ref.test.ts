import { expect, test } from 'bun:test';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { seedProjectImp } from '../../test-utils/platform/seed-project-imp';
import { readImpByRef } from './read-imp-by-ref';

function setupTest() {
  return createTestDatabase();
}

test('#readImpByRef reads an imp in a project by its ID', async () => {
  const ctx = await setupTest();

  await seedProjectImp(ctx, { name: 'dev' });

  const shop = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop' });
  const imp = await readImpByRef(ctx.db, { kind: 'id', id: shop.id });

  expect(imp?.id).toBe(shop.id);
});

test.each([
  { title: 'a plain name', project: null, name: 'dev', found: 'plain' },
  { title: 'a project and a name', project: 'shop', name: 'pr-142', found: 'shop' },
  {
    title: 'a plain name that only an imp in a project holds as no imp',
    project: null,
    name: 'pr-142',
    found: 'none',
  },
  { title: 'an unknown project as no imp', project: 'blog', name: 'pr-142', found: 'none' },
] as const)('#readImpByRef reads $title', async (row) => {
  const ctx = await setupTest();
  const plain = await seedProjectImp(ctx, { name: 'dev' });
  const shop = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop' });

  const ids = { plain: plain.id, shop: shop.id, none: undefined };

  const imp = await readImpByRef(ctx.db, { kind: 'name', project: row.project, name: row.name });

  expect(imp?.id).toBe(ids[row.found]);
});
