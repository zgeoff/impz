import { expect, test } from 'bun:test';
import { sql } from 'kysely';
import { readImpById } from '../../../core/rows/list-imps';
import { createImage } from '../../../services/images/storage/create-image';
import { buildMockNewImage } from '../../../test-utils/imps/build-mock-new-image';
import { buildMockNewImp } from '../../../test-utils/imps/build-mock-new-imp';
import { createImp } from '../../../test-utils/platform/create-imp';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { seedImpFact } from '../../../test-utils/platform/seed-imp-fact';
import { runMigrations, runMigrationsTo } from '../run-migrations';

test('it reads an imp stored before VM IDs with no vmId', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '048_add_image_arch');

  await sql`
    INSERT INTO images (id, name, ref, digest, size_bytes, created_at)
    VALUES ('img-old', 'old', 'ubuntu:24.04', 'sha256:aaaa', 1024, 1)
  `.execute(db);

  await sql`
    INSERT INTO imps (id, name, image_id, image_digest, state, vcpus, memory_mib, slot, ip, created_at, last_active_at, pid)
    VALUES ('imp-old', 'old', 'img-old', 'sha256:aaaa', 'running', 1, 256, 1, '10.66.0.2', 1, 1, 4242)
  `.execute(db);

  await runMigrations(db);

  const read = await readImpById(db, 'imp-old');

  expect(read).toMatchObject({ state: 'running', vmId: null });
});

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
