import { expect, test } from 'bun:test';
import { sql } from 'kysely';
import { readLegacyVmPids } from '../../../core/life/match/read-legacy-vm-pids';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { readImpById } from '../list-imps';
import { runMigrations, runMigrationsTo } from '../run-migrations';

test('it drops the pid column and keeps the vm_id of a stored imp', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '049_add_imp_vm_id');

  await sql`
    INSERT INTO images (id, name, ref, digest, size_bytes, created_at)
    VALUES ('img-old', 'old', 'ubuntu:24.04', 'sha256:aaaa', 1024, 1)
  `.execute(db);

  await sql`
    INSERT INTO imps (id, name, image_id, image_digest, state, vcpus, memory_mib, slot, ip, created_at, last_active_at, pid, vm_id)
    VALUES ('imp-old', 'old', 'img-old', 'sha256:aaaa', 'running', 1, 256, 1, '10.66.0.2', 1, 1, 4242, 'v_0123')
  `.execute(db);

  await runMigrations(db);

  const columns = await sql`SELECT name FROM pragma_table_info('imps')`.execute(db);
  const read = await readImpById(db, 'imp-old');

  expect(columns.rows).not.toContainEqual({ name: 'pid' });
  expect(read).toMatchObject({ state: 'running', vmId: 'v_0123' });
});

test('it adds the vm_id and drops the pid in one run for an imp that has a pid and no vm_id', async () => {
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

test('it keeps the pid of each running imp with no vm_id for the startup adoption, and no other', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '049_add_imp_vm_id');

  await sql`
    INSERT INTO images (id, name, ref, digest, size_bytes, created_at)
    VALUES ('img-old', 'old', 'ubuntu:24.04', 'sha256:aaaa', 1024, 1)
  `.execute(db);

  await sql`
    INSERT INTO imps (id, name, image_id, image_digest, state, vcpus, memory_mib, slot, ip, created_at, last_active_at, pid, vm_id)
    VALUES
      ('imp-legacy', 'legacy', 'img-old', 'sha256:aaaa', 'running', 1, 256, 1, '10.66.0.2', 1, 1, 4242, NULL),
      ('imp-named', 'named', 'img-old', 'sha256:aaaa', 'running', 1, 256, 2, '10.66.0.3', 1, 1, 5252, 'v_0123'),
      ('imp-asleep', 'asleep', 'img-old', 'sha256:aaaa', 'sleeping', 1, 256, 3, '10.66.0.4', 1, 1, 6262, NULL)
  `.execute(db);

  await runMigrations(db);

  const legacyPids = await readLegacyVmPids(db);

  expect(legacyPids).toStrictEqual(new Map([['imp-legacy', 4242]]));
});
