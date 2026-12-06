import { expect, test } from 'bun:test';
import type { ImpRef } from '@impz/api';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { seedProjectImp } from '../../test-utils/platform/seed-project-imp';
import { readImpByRef } from './read-imp-by-ref';

async function setupTest() {
  const ctx = await createTestDatabase();
  const plain = await seedProjectImp(ctx, { name: 'dev' });
  const shop = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop' });

  return { ...ctx, plain, shop };
}

type Ids = Readonly<Record<'plain' | 'shop', string>>;

test.each([
  {
    title: 'an ID',
    ref: (ids: Ids): ImpRef => ({ kind: 'id', id: ids.shop }),
    found: (ids: Ids) => ids.shop,
  },
  {
    title: 'a plain name',
    ref: (): ImpRef => ({ kind: 'name', project: null, name: 'dev' }),
    found: (ids: Ids) => ids.plain,
  },
  {
    title: 'a project and a name',
    ref: (): ImpRef => ({ kind: 'name', project: 'shop', name: 'pr-142' }),
    found: (ids: Ids) => ids.shop,
  },
  {
    title: 'a plain name that only an imp in a project holds as no imp',
    ref: (): ImpRef => ({ kind: 'name', project: null, name: 'pr-142' }),
    found: () => null,
  },
  {
    title: 'an unknown project as no imp',
    ref: (): ImpRef => ({ kind: 'name', project: 'blog', name: 'pr-142' }),
    found: () => null,
  },
])('#readImpByRef reads $title', async (row) => {
  const ctx = await setupTest();

  const ids = { plain: ctx.plain.id, shop: ctx.shop.id };

  const imp = await readImpByRef(ctx.db, row.ref(ids));

  expect(imp?.id ?? null).toBe(row.found(ids));
});
