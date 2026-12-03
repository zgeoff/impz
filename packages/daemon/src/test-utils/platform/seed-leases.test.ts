import { expect, test } from 'bun:test';
import { createImage } from '../../platform/db/create-image';
import { createImp } from '../../platform/db/list-imps';
import { listLeases } from '../../platform/db/list-leases';
import { buildMockNewImage } from '../imps/build-mock-new-image';
import { buildMockNewImp } from '../imps/build-mock-new-imp';
import { createTestDatabase } from './create-test-database';
import { seedLeases } from './seed-leases';

test('it holds the imp under the number of leases that is asked', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  await seedLeases(ctx, imp.id, { count: 3, nowMs: 1000 });

  const leases = await listLeases(ctx.db, 1000, [imp.id]);

  expect(leases.map((lease) => lease.principal)).toStrictEqual([
    'tailnet:n0',
    'tailnet:n1',
    'tailnet:n2',
  ]);
});
