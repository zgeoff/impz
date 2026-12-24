import { expect, test } from 'bun:test';
import { createImage } from '../../../platform/db/create-image';
import { createImp, readImpById } from '../../../platform/db/list-imps';
import { runFeatureMigrations } from '../../../platform/db/run-migrations';
import { buildMockNewImage } from '../../../test-utils/imps/build-mock-new-image';
import { buildMockNewImp } from '../../../test-utils/imps/build-mock-new-imp';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { LEASE_MIGRATIONS } from '../lease-migrations';
import { seedLease } from './seed-lease';

test('it keeps the imp awake until the latest end of the leases it seeds', async () => {
  const ctx = await createTestDatabase();

  await runFeatureMigrations(ctx.db, [{ name: 'leases', migrations: LEASE_MIGRATIONS }]);

  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  await seedLease(ctx.db, { impID: imp.id, until: 120_000 });
  await seedLease(ctx.db, { impID: imp.id, until: 60_000 });

  const seeded = await readImpById(ctx.db, imp.id);

  expect(seeded?.holdUntil).toStrictEqual(new Date(120_000));
});
