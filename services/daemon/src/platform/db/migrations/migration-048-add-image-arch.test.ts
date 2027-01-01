import { expect, test } from 'bun:test';
import { sql } from 'kysely';
import { readImageByName } from '../../../services/images/storage/create-image';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runMigrations, runMigrationsTo } from '../run-migrations';

test('it reads an image stored before guest architectures as x86_64', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '047_add_image_aliases');

  await sql`
    INSERT INTO images (id, name, ref, digest, size_bytes, created_at)
    VALUES ('img-old', 'old', 'ubuntu:24.04', 'sha256:aaaa', 1024, 1)
  `.execute(db);

  await runMigrations(db);

  const image = await readImageByName(db, 'old');

  expect(image?.arch).toBe('x86_64');
});
