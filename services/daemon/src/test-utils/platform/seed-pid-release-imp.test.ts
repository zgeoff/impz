import { expect, test } from 'bun:test';
import { sql } from 'kysely';
import { readImpById } from '../../platform/db/list-imps';
import { runMigrations, runMigrationsTo } from '../../platform/db/run-migrations';
import { createUnmigratedDatabase } from './create-unmigrated-database';
import { seedPidReleaseImp } from './seed-pid-release-imp';

test('it leaves a running imp with a pid and no VM ID, and the next migration run drops the pid', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '048_add_image_arch');

  await sql`
    INSERT INTO images (id, name, ref, digest, size_bytes, created_at)
    VALUES ('img-old', 'old', 'ubuntu:24.04', 'sha256:aaaa', 1024, 1)
  `.execute(db);

  await sql`
    INSERT INTO imps (id, name, image_id, image_digest, state, vcpus, memory_mib, slot, ip, created_at, last_active_at)
    VALUES ('imp-old', 'old', 'img-old', 'sha256:aaaa', 'running', 1, 256, 1, '10.66.0.2', 1, 1)
  `.execute(db);

  await runMigrations(db);

  await sql`UPDATE imps SET vm_id = 'v_0123' WHERE id = 'imp-old'`.execute(db);

  await seedPidReleaseImp(db, { id: 'imp-old', pid: 4242 });

  const seeded = await sql`SELECT pid, vm_id FROM imps WHERE id = 'imp-old'`.execute(db);

  await runMigrations(db);

  const columns = await sql`SELECT name FROM pragma_table_info('imps') WHERE name = 'pid'`.execute(
    db,
  );

  const read = await readImpById(db, 'imp-old');

  expect({
    seeded: seeded.rows,
    hasPidColumn: columns.rows.length > 0,
    vmId: read?.vmId,
  }).toStrictEqual({ seeded: [{ pid: 4242, vm_id: null }], hasPidColumn: false, vmId: null });
});
