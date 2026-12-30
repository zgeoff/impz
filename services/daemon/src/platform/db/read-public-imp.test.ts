import { expect, test } from 'bun:test';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { seedImpExposure } from '../../test-utils/platform/seed-imp-exposure';
import { seedProjectImp } from '../../test-utils/platform/seed-project-imp';
import { seedServicePort } from '../../test-utils/platform/seed-service-port';
import { listPublicImpNames, readPublicImp } from './read-public-imp';

test('#listPublicImpNames lists the host label of a public imp in a project', async () => {
  const ctx = await createTestDatabase();
  const shop = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop' });

  await seedProjectImp(ctx, { name: 'pr-143', project: 'shop' });
  await seedImpExposure(ctx.db, shop.id, { auth: 'none', user: null, hash: null });

  const names = await listPublicImpNames(ctx.db);

  expect(names).toStrictEqual(['pr-142--shop']);
});

test('#listPublicImpNames lists no label once its imp stops being public', async () => {
  const ctx = await createTestDatabase();
  const shop = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop' });

  await seedImpExposure(ctx.db, shop.id, { auth: 'none', user: null, hash: null });
  await seedImpExposure(ctx.db, shop.id, null);

  const names = await listPublicImpNames(ctx.db);

  expect(names).toStrictEqual([]);
});

test('#readPublicImp reads a public imp in a project at its host label', async () => {
  const ctx = await createTestDatabase();
  const shop = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop' });

  await seedImpExposure(ctx.db, shop.id, { auth: 'none', user: null, hash: null });

  const read = await readPublicImp(ctx.db, 'pr-142--shop');

  expect(read).toStrictEqual({
    id: shop.id,
    project: 'shop',
    name: 'pr-142',
    state: 'creating',
    stored: { auth: 'none', user: null, hash: null },
  });
});

test('#readPublicImp reads no imp at the bare name of a public imp in a project', async () => {
  const ctx = await createTestDatabase();
  const shop = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop' });

  await seedImpExposure(ctx.db, shop.id, { auth: 'none', user: null, hash: null });

  const read = await readPublicImp(ctx.db, 'pr-142');

  expect(read).toBeUndefined();
});

test('#readPublicImp reads no imp at the address of a public imp’s service', async () => {
  const ctx = await createTestDatabase();
  const shop = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop' });

  await seedImpExposure(ctx.db, shop.id, { auth: 'none', user: null, hash: null });
  await seedServicePort(ctx.db, shop.id, { service: 'web', port: 3000 });

  const read = await readPublicImp(ctx.db, 'web--pr-142--shop');

  expect(read).toBeUndefined();
});

test('#listPublicImpNames lists no address of a public imp’s service', async () => {
  const ctx = await createTestDatabase();
  const shop = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop' });

  await seedImpExposure(ctx.db, shop.id, { auth: 'none', user: null, hash: null });
  await seedServicePort(ctx.db, shop.id, { service: 'web', port: 3000 });

  const names = await listPublicImpNames(ctx.db);

  expect(names).toStrictEqual(['pr-142--shop']);
});
