import { expect, test } from 'bun:test';
import { readImpById } from '../../../core/rows/list-imps';
import { createImage } from '../../../impd/images/create-image';
import { buildMockNewImp } from '../../../test-utils/core/build-mock-new-imp';
import { createImp } from '../../../test-utils/platform/create-imp';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { seedImpFact } from '../../../test-utils/platform/seed-imp-fact';
import { buildMockNewImage } from '../../../test-utils/services/build-mock-new-image';
import { runMigrations } from '../run-migrations';

test('it stores the vmId that a state change writes', async () => {
  const db = createUnmigratedDatabase();

  await runMigrations(db);

  const image = await createImage(db, buildMockNewImage());

  const imp = await createImp(
    db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  await seedImpFact(db, imp.id, {
    kind: 'running',
    how: 'booted',
    vmID: 'v_0123',
    bootID: null,
    cause: 'start',
    firecrackerVersion: 'v1.17.0',
    identityReset: false,
    detail: {},
  });

  const read = await readImpById(db, imp.id);

  expect(read).toMatchObject({ vmId: 'v_0123' });
});
