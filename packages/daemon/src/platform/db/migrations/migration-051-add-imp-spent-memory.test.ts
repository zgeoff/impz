import { expect, test } from 'bun:test';
import { sql } from 'kysely';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { createImp } from '../list-imps';
import { readSpentMemoryAt } from '../read-spent-memory-at';
import { runMigrations, runMigrationsTo } from '../run-migrations';

test('it reads an imp stored before spent memory as one with none', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '050_drop_imp_pid');

  await sql`
    INSERT INTO images (id, name, ref, digest, size_bytes, created_at)
    VALUES ('img-old', 'old', 'ubuntu:24.04', 'sha256:aaaa', 1024, 1)
  `.execute(db);

  await sql`
    INSERT INTO imps (id, name, image_id, image_digest, state, vcpus, memory_mib, slot, ip, created_at, last_active_at)
    VALUES ('imp-old', 'old', 'img-old', 'sha256:aaaa', 'sleeping', 1, 256, 1, '10.66.0.2', 1, 1)
  `.execute(db);

  await runMigrations(db);

  const spentAt = await readSpentMemoryAt(db, 'imp-old');

  expect(spentAt).toBeNull();
});

test('it keeps the memory that a later write names', async () => {
  const db = createUnmigratedDatabase();

  await runMigrations(db);

  await sql`
    INSERT INTO images (id, name, ref, digest, size_bytes, created_at)
    VALUES ('img-new', 'new', 'ubuntu:24.04', 'sha256:bbbb', 1024, 1)
  `.execute(db);

  await createImp(db, {
    id: 'imp-new',
    name: 'new',
    imageId: 'img-new',
    imageDigest: 'sha256:bbbb',
    vcpus: 1,
    memoryMib: 256,
    slot: 1,
    ip: '10.66.0.2',
  });

  await sql`UPDATE imps SET spent_memory_at = 1700 WHERE id = 'imp-new'`.execute(db);

  const spentAt = await readSpentMemoryAt(db, 'imp-new');

  expect(spentAt).toBe(1700);
});
